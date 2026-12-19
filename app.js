(() => {
  "use strict";

  const DB_NAME = "starky_gym_v1";
  const DB_VERSION = 1;
  const PREF_THEME = "starky_gym_theme";
  const PREF_AUTO_TIMER = "starky_gym_auto_timer";
  const PREF_EX_HISTORY = "starky_gym_ex_history_v1";

  function loadExHistory() {
    try {
      return JSON.parse(localStorage.getItem(PREF_EX_HISTORY) || "{}") || {};
    } catch (_) {
      return {};
    }
  }

  function saveExHistory(map) {
    try {
      localStorage.setItem(PREF_EX_HISTORY, JSON.stringify(map));
    } catch (_) {}
  }

  function persistSessionToExHistory(session, log) {
    const hist = loadExHistory();
    const hoy = todayIso();
    let changed = false;
    (session.bloques || []).forEach((blk, bi) => {
      (blk.ejercicios || []).forEach((ej, ei) => {
        const exKey = `${bi}-${ei}`;
        const hKey = ej.clave_ej || ej.nombre;
        const load = (log.loads[exKey] || "").trim();
        const rir = (log.rirs && log.rirs[exKey]) || "";
        const pain = log.pains[exKey];
        const series = ej.series || 1;
        let done = 0;
        for (let si = 0; si < series; si++) {
          if (log.sets[`${bi}-${ei}-${si}`]) done += 1;
        }
        if (done > 0 || load || rir) {
          const parts = [hoy];
          if (load) parts.push(load);
          parts.push(`${done}/${series} ser`);
          if (rir) parts.push(`RIR ${rir}`);
          if (pain !== "" && pain !== undefined) parts.push(`dolor ${pain}/10`);
          hist[hKey] = parts.join(" · ");
          changed = true;
        }
      });
    });
    if (changed) saveExHistory(hist);
  }

  function evaluateSemaforo(log, maxExPain) {
    const gPain = log.globalPain !== "" ? Number(log.globalPain) : maxExPain !== null ? maxExPain : 0;
    const sPain = log.stairsPain !== "" ? Number(log.stairsPain) : null;
    if (log.flagNocturno || log.flagDerrame || gPain >= 4 || (sPain !== null && sPain >= 4)) {
      return {
        color: "ROJO",
        cls: "semaforo-rojo",
        emoji: "🔴",
        texto: "ROJO — Parar impacto 5–7 días (mantener Sesión C / movilidad sin carga PFJ) y retroceder 1–2 escalones al volver.",
      };
    }
    if (gPain === 3 || sPain === 3 || log.flag24h) {
      return {
        color: "AMBAR",
        cls: "semaforo-ambar",
        emoji: "🟡",
        texto: "ÁMBAR — Congelar escalón (NO subir CaCo ni carga) y meter 1–2 días sin impacto hasta volver a Verde.",
      };
    }
    return {
      color: "VERDE",
      cls: "semaforo-verde",
      emoji: "🟢",
      texto: "VERDE — Seguimos plan. Techo de reps a RIR 1–2 en 2 sesiones seguidas → subir carga/puente.",
    };
  }

  const state = {
    db: null,
    pack: null,
    videoIndex: new Map(), // id -> size bytes
    selectedIndex: 0,
    lastAutoDay: "",
    activeTab: "rutina",
    logs: new Map(), // sessionKey -> log object
    wakeLock: null,
    currentVideoUrl: null,
    timer: {
      total: 75,
      remaining: 75,
      running: false,
      label: "Descanso",
      intervalId: null,
    },
  };

  const $ = (id) => document.getElementById(id);

  /* ===================== IndexedDB ===================== */

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains("packs")) {
          db.createObjectStore("packs", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("videos")) {
          db.createObjectStore("videos", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("logs")) {
          db.createObjectStore("logs", { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbGet(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  function idbPut(storeName, value) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbClear(storeName) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbListVideoMeta() {
    return new Promise((resolve, reject) => {
      const map = new Map();
      const tx = state.db.transaction("videos", "readonly");
      const cursorReq = tx.objectStore("videos").openCursor();
      cursorReq.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (cursor) {
          map.set(cursor.value.id, cursor.value.size || (cursor.value.blob ? cursor.value.blob.size : 0));
          cursor.continue();
        } else {
          resolve(map);
        }
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
  }

  function idbGetAllLogs() {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction("logs", "readonly");
      const req = tx.objectStore("logs").getAll();
      req.onsuccess = () => {
        const map = new Map();
        for (const item of req.result || []) {
          map.set(item.key, item);
        }
        resolve(map);
      };
      req.onerror = () => reject(req.error);
    });
  }

  /* ===================== Helpers ===================== */

  function showToast(msg, duration = 2600) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._tid);
    el._tid = setTimeout(() => el.classList.add("hidden"), duration);
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtMb(bytes) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function sessionKey(s) {
    return `${s.fecha}::${s.workout_id || s.titulo}`;
  }

  function getOrInitLog(session) {
    const key = sessionKey(session);
    if (!state.logs.has(key)) {
      state.logs.set(key, {
        key,
        fecha: session.fecha,
        titulo: session.titulo,
        sets: {}, // "bIdx-eIdx-sIdx": true
        loads: {}, // "bIdx-eIdx": "10/10 kg"
        rirs: {}, // "bIdx-eIdx": "2"
        pains: {}, // "bIdx-eIdx": 0..10
        notes: {}, // "bIdx-eIdx": "..."
        extraSets: {}, // "sIdx": true
        extraReps: "",
        extraNotes: "",
        globalPain: "",
        stairsPain: "",
        flagDerrame: false,
        flagNocturno: false,
        flag24h: false,
        progressScore: "2",
        generalNotes: "",
        updatedAt: new Date().toISOString(),
      });
    }
    const obj = state.logs.get(key);
    if (!obj.rirs) obj.rirs = {};
    return obj;
  }

  async function saveLog(session) {
    const log = getOrInitLog(session);
    log.updatedAt = new Date().toISOString();
    await idbPut("logs", log);
  }

  function todayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function formatDayPill(fechaIso) {
    const [y, m, d] = fechaIso.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const dows = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
    const months = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
    return { dow: dows[dt.getDay()], dom: String(d).padStart(2, "0"), mon: months[m - 1] || "" };
  }

  function isoWeekLabel(fechaIso) {
    const [y, m, d] = fechaIso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dayNum = dt.getUTCDay() || 7;
    dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
    return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
  }

  /* ===================== Audio Beep & Wake Lock ===================== */

  function playBeep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      [0, 0.22].forEach((delay, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = idx === 0 ? 880 : 1175;
        gain.gain.setValueAtTime(0.001, ctx.currentTime + delay);
        gain.gain.exponentialRampToValueAtTime(0.28, ctx.currentTime + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + delay + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + delay);
        osc.stop(ctx.currentTime + delay + 0.2);
      });
    } catch (_) {
      /* sin audio disponible */
    }
    if (navigator.vibrate) {
      navigator.vibrate([180, 90, 220]);
    }
  }

  async function toggleWakeLock() {
    const btn = $("btnWakeLock");
    if (state.wakeLock) {
      try {
        await state.wakeLock.release();
      } catch (_) {}
      state.wakeLock = null;
      btn.classList.remove("active");
      showToast("Bloqueo de pantalla desactivado");
      return;
    }
    if (!("wakeLock" in navigator)) {
      showToast("Este navegador no soporta Wake Lock");
      return;
    }
    try {
      state.wakeLock = await navigator.wakeLock.request("screen");
      btn.classList.add("active");
      state.wakeLock.addEventListener("release", () => {
        state.wakeLock = null;
        btn.classList.remove("active");
      });
      showToast("Pantalla activa durante el entreno");
    } catch (_) {
      showToast("No se pudo activar pantalla fija");
    }
  }

  /* ===================== Timer ===================== */

  function formatClock(sec) {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }

  function renderTimer() {
    const bar = $("timerBar");
    $("timerLabel").textContent = state.timer.label;
    $("timerClock").textContent = formatClock(state.timer.remaining);
    $("btnTimerToggle").textContent = state.timer.running ? "⏸" : "▶";
    bar.classList.toggle("finished", state.timer.remaining === 0 && !state.timer.running);
  }

  function startTimer(seconds, label = "Descanso") {
    clearInterval(state.timer.intervalId);
    state.timer.total = Math.max(5, seconds);
    state.timer.remaining = state.timer.total;
    state.timer.label = label;
    state.timer.running = true;
    $("timerBar").classList.remove("hidden");
    renderTimer();
    state.timer.intervalId = setInterval(() => {
      if (state.timer.remaining > 1) {
        state.timer.remaining -= 1;
        renderTimer();
      } else {
        state.timer.remaining = 0;
        state.timer.running = false;
        clearInterval(state.timer.intervalId);
        renderTimer();
        playBeep();
        showToast(`⏱ ${state.timer.label} completado`);
      }
    }, 1000);
  }

  function toggleTimer() {
    if (state.timer.running) {
      clearInterval(state.timer.intervalId);
      state.timer.running = false;
      renderTimer();
    } else {
      if (state.timer.remaining <= 0) {
        state.timer.remaining = state.timer.total;
      }
      startTimer(state.timer.remaining, state.timer.label);
    }
  }

  /* ===================== ZIP Import ===================== */

  function mergeManifests(existingManifest, incomingManifest) {
    // En modo "propio" (plantillas A/B/C sin fecha fija), sustituir limpiamente sin mezclar fechas viejas de TP
    if (
      incomingManifest.modo === "propio" ||
      incomingManifest.sistema === "propio" ||
      (existingManifest && (existingManifest.modo === "propio" || existingManifest.sistema === "propio"))
    ) {
      const nextList = Array.isArray(incomingManifest.sesiones) ? incomingManifest.sesiones : [];
      return {
        manifest: {
          ...incomingManifest,
          total_sesiones: nextList.length,
          sesiones: nextList,
        },
        added: nextList.length,
        updated: 0,
        preserved: 0,
      };
    }

    const prevList =
      existingManifest && Array.isArray(existingManifest.sesiones)
        ? existingManifest.sesiones
        : [];
    const nextList = Array.isArray(incomingManifest.sesiones)
      ? incomingManifest.sesiones
      : [];

    const byKey = new Map();
    for (const s of prevList) {
      byKey.set(sessionKey(s), s);
    }

    let added = 0;
    let updated = 0;
    for (const s of nextList) {
      const k = sessionKey(s);
      if (byKey.has(k)) {
        updated += 1;
      } else {
        added += 1;
      }
      byKey.set(k, s);
    }

    const prio = { fuerza: 0, marcha: 1, auxiliar: 2 };
    const mergedSesiones = Array.from(byKey.values()).sort((a, b) => {
      if (a.fecha !== b.fecha) return a.fecha < b.fecha ? -1 : 1;
      const pa = prio[a.clasificacion] ?? 9;
      const pb = prio[b.clasificacion] ?? 9;
      if (pa !== pb) return pa - pb;
      return String(a.workout_id || "").localeCompare(String(b.workout_id || ""));
    });

    const firstDate = mergedSesiones.length ? mergedSesiones[0].fecha : incomingManifest.rango?.inicio || "";
    const lastDate = mergedSesiones.length
      ? mergedSesiones[mergedSesiones.length - 1].fecha
      : incomingManifest.rango?.fin || "";

    let semanaIso = incomingManifest.semana_iso || "";
    if (firstDate && lastDate) {
      const wStart = isoWeekLabel(firstDate);
      const wEnd = isoWeekLabel(lastDate);
      semanaIso = wStart === wEnd ? wStart : `${wStart} a ${wEnd}`;
    }

    const mergedManifest = {
      ...incomingManifest,
      semana_iso: semanaIso,
      rango: { inicio: firstDate, fin: lastDate },
      total_sesiones: mergedSesiones.length,
      sesiones: mergedSesiones,
    };

    return {
      manifest: mergedManifest,
      added,
      updated,
      preserved: prevList.length - updated,
    };
  }

  async function importZipFile(file) {
    if (!file) return;
    openModal("packModal");
    const progWrap = $("importProgressWrap");
    const progText = $("importProgressText");
    const progPct = $("importProgressPct");
    const progBar = $("importProgressBar");

    progWrap.classList.remove("hidden");
    progText.textContent = "Leyendo estructura del paquete…";
    progPct.textContent = "5%";
    progBar.style.width = "5%";

    try {
      const entries = await window.StarkyZipReader.readZipEntries(file);
      const manifestEntry = entries.find((e) => e.name === "manifest.json");
      if (!manifestEntry) {
        throw new Error("El archivo .zip no contiene manifest.json válido de Starky Gym.");
      }

      const manifestText = await manifestEntry.getText();
      const incomingManifest = JSON.parse(manifestText);
      if (!Array.isArray(incomingManifest.sesiones)) {
        throw new Error("manifest.json no tiene el formato de sesiones esperado.");
      }

      const videoEntries = entries.filter((e) => e.name.startsWith("videos/") && e.name.endsWith(".mp4"));
      let importedVideos = 0;
      let totalVideoBytes = 0;

      for (let i = 0; i < videoEntries.length; i++) {
        const entry = videoEntries[i];
        const vid = entry.name.replace(/^videos\//, "").replace(/\.mp4$/, "");
        const blob = await entry.getBlob("video/mp4");
        await idbPut("videos", {
          id: vid,
          blob,
          size: blob.size,
          updatedAt: new Date().toISOString(),
        });
        importedVideos += 1;
        totalVideoBytes += blob.size;
        const pct = Math.min(98, Math.round(10 + ((i + 1) / Math.max(1, videoEntries.length)) * 88));
        progText.textContent = `Guardando vídeos offline (${i + 1}/${videoEntries.length})…`;
        progPct.textContent = `${pct}%`;
        progBar.style.width = `${pct}%`;
      }

      const existingManifest = state.pack ? state.pack.manifest : null;
      const merged = mergeManifests(existingManifest, incomingManifest);
      const videoIndex = await idbListVideoMeta();
      merged.manifest.total_videos = videoIndex.size;

      const packRecord = {
        key: "active",
        manifest: merged.manifest,
        fileName: file.name,
        importedAt: new Date().toISOString(),
        totalVideoBytes,
      };
      await idbPut("packs", packRecord);

      state.pack = packRecord;
      state.videoIndex = videoIndex;
      state.lastAutoDay = todayIso();
      selectBestDay();

      const mergeMsg =
        merged.preserved > 0
          ? `¡Listo! +${merged.added} nuevas (${merged.manifest.total_sesiones} totales) y ${importedVideos} vídeos.`
          : `¡Listo! ${merged.manifest.total_sesiones} sesiones y ${importedVideos} vídeos offline.`;
      progText.textContent = mergeMsg;
      progPct.textContent = "100%";
      progBar.style.width = "100%";

      renderAll({ scrollDay: true });
      showToast(
        merged.preserved > 0
          ? `Fusionado: +${merged.added} sesiones (${merged.preserved} previas conservadas)`
          : `Paquete importado (${importedVideos} vídeos offline)`
      );
      setTimeout(() => {
        closeModal("packModal");
        progWrap.classList.add("hidden");
      }, 950);
    } catch (err) {
      console.error(err);
      progText.textContent = `Error: ${err.message || err}`;
      showToast(`Error importando .zip: ${err.message || err}`, 4500);
    }
  }

  function findBestDayIndex() {
    if (!state.pack || !state.pack.manifest.sesiones.length) {
      return 0;
    }
    const list = state.pack.manifest.sesiones;
    if (list[0] && list[0].es_plantilla) {
      return Math.min(state.selectedIndex || 0, list.length - 1);
    }
    const today = todayIso();
    const exact = list.findIndex((s) => s.fecha === today);
    if (exact >= 0) {
      return exact;
    }
    const next = list.findIndex((s) => s.fecha >= today);
    return next >= 0 ? next : list.length - 1;
  }

  function selectBestDay() {
    state.selectedIndex = findBestDayIndex();
  }

  /* ===================== Video Modal ===================== */

  async function openVideoModal(vimeoId, title, notesText) {
    const rec = await idbGet("videos", vimeoId);
    if (!rec || !rec.blob) {
      showToast("Este vídeo no está descargado en el paquete offline.");
      return;
    }
    closeVideoUrl();
    state.currentVideoUrl = URL.createObjectURL(rec.blob);
    const player = $("videoPlayer");
    player.src = state.currentVideoUrl;
    player.playbackRate = 1;
    player.loop = false;
    $("btnVideoLoop").textContent = "🔁 Bucle: OFF";
    $("btnVideoLoop").setAttribute("aria-pressed", "false");
    document.querySelectorAll(".speed-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.speed === "1");
    });

    $("videoTitle").textContent = title || "Vídeo técnico";
    $("videoSub").textContent = `Offline · ${fmtMb(rec.size || rec.blob.size)} · ID ${vimeoId}`;
    const notesEl = $("videoNotes");
    if (notesText) {
      notesEl.textContent = notesText;
      notesEl.classList.remove("hidden");
    } else {
      notesEl.classList.add("hidden");
    }

    openModal("videoModal");
    player.play().catch(() => {});
  }

  function closeVideoUrl() {
    const player = $("videoPlayer");
    if (player) {
      player.pause();
      player.removeAttribute("src");
      player.load();
    }
    if (state.currentVideoUrl) {
      URL.revokeObjectURL(state.currentVideoUrl);
      state.currentVideoUrl = null;
    }
  }

  /* ===================== Rendering ===================== */

  function countSessionProgress(session, log) {
    let total = 0;
    let done = 0;
    (session.bloques || []).forEach((b, bi) => {
      (b.ejercicios || []).forEach((ej, ei) => {
        const series = ej.series || 1;
        total += series;
        for (let si = 0; si < series; si++) {
          if (log.sets[`${bi}-${ei}-${si}`]) done += 1;
        }
      });
    });
    return { done, total };
  }

  function scrollActiveDayIntoView(smooth = false) {
    const strip = $("dayStrip");
    if (!strip) return;
    const activeBtn = strip.querySelector(".day-pill.active");
    if (!activeBtn) return;
    requestAnimationFrame(() => {
      const targetLeft = Math.max(0, activeBtn.offsetLeft - 8);
      if (typeof strip.scrollTo === "function") {
        strip.scrollTo({ left: targetLeft, behavior: smooth ? "smooth" : "auto" });
      } else {
        strip.scrollLeft = targetLeft;
      }
    });
  }

  function renderDayStrip(options = {}) {
    const strip = $("dayStrip");
    const sesiones = state.pack.manifest.sesiones;
    const today = todayIso();
    const prevScrollLeft = strip.scrollLeft;

    strip.innerHTML = sesiones
      .map((s, idx) => {
        const log = getOrInitLog(s);
        const prog = countSessionProgress(s, log);
        const completeMark = prog.total > 0 && prog.done === prog.total ? "✓" : "";
        if (s.es_plantilla) {
          const code = s.codigo_sesion || String(idx + 1);
          const icon = code === "C" ? "💪" : "🏋️";
          return `
            <button class="day-pill ${idx === state.selectedIndex ? "active" : ""}" data-day-idx="${idx}">
              <span class="dow">${code === "C" ? "BONUS" : "NÚCLEO"}</span>
              <span class="dom">${esc(s.etiqueta_corta || s.titulo)}</span>
              <span class="kind">${icon} ${completeMark}</span>
            </button>
          `;
        }
        const { dow, dom, mon } = formatDayPill(s.fecha);
        const isCaCo = s.clasificacion === "auxiliar" || /caco/i.test(s.titulo || "");
        const icon = s.clasificacion === "fuerza" ? "🏋️" : isCaCo ? "🏃" : "🚶";
        const isToday = s.fecha === today;
        const isPast = s.fecha < today;
        return `
          <button class="day-pill ${idx === state.selectedIndex ? "active" : ""} ${isToday ? "is-today" : ""} ${isPast ? "is-past" : ""}" data-day-idx="${idx}">
            <span class="dow">${isToday ? "HOY" : dow}</span>
            <span class="dom">${dom} <small class="mon">${mon}</small></span>
            <span class="kind">${icon} ${completeMark}</span>
          </button>
        `;
      })
      .join("");

    strip.querySelectorAll("[data-day-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedIndex = Number(btn.dataset.dayIdx);
        renderCurrentSession({ scrollDay: false });
      });
    });

    if (options.scrollDay) {
      scrollActiveDayIntoView(Boolean(options.smooth));
    } else {
      strip.scrollLeft = prevScrollLeft;
    }
  }

  function renderSessionHeader(session, log) {
    const prog = countSessionProgress(session, log);
    const pct = prog.total ? Math.round((prog.done / prog.total) * 100) : 0;
    const durBadge = session.duracion_plan_min ? `<span class="badge badge-muted">⏱ ${session.duracion_plan_min} min</span>` : "";
    const isCaCo = session.clasificacion === "auxiliar" || /caco/i.test(session.titulo || "");
    const tipoBadge =
      session.clasificacion === "fuerza"
        ? `<span class="badge badge-ok">Fuerza</span>`
        : isCaCo
        ? `<span class="badge badge-purple">CaCo</span>`
        : `<span class="badge badge-warn">Marcha / Pie</span>`;
    const bestIdx = findBestDayIndex();
    const isPropio = session.sistema === "propio" || Boolean(session.es_plantilla);
    const isToday = !isPropio && session.fecha === todayIso();
    const showJumpToday = !isPropio && bestIdx !== state.selectedIndex;

    $("sessionHeader").innerHTML = `
      <div class="session-top">
        <div>
          <h2 class="session-title">${esc(session.titulo)}</h2>
          <div class="session-meta">
            <span class="badge ${isToday || isPropio ? "badge-ok" : "badge-muted"}">📅 ${esc(isPropio ? `${todayIso()} · Bolsa 4+1` : session.fecha)}${isToday ? " · Hoy" : ""}</span>
            ${tipoBadge}
            ${durBadge}
          </div>
        </div>
        ${
          isPropio
            ? `<button id="btnResetSession" class="chip" title="Guardar historial y limpiar marcas para empezar nueva sesión">↺ Nueva</button>`
            : showJumpToday
            ? `<button id="btnJumpToday" class="chip chip-today" title="Volver al día actual">📍 Hoy</button>`
            : ""
        }
      </div>
      ${session.objetivo ? `<div class="objetivo-box"><strong>Objetivo:</strong> ${esc(session.objetivo)}</div>` : ""}
      ${
        prog.total > 0
          ? `<div class="progress-mini">
              <div class="progress-mini-head">
                <span>Progreso de series</span>
                <strong>${prog.done}/${prog.total} (${pct}%)</strong>
              </div>
              <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
            </div>`
          : ""
      }
    `;

    const jumpBtn = $("btnJumpToday");
    if (jumpBtn) {
      jumpBtn.addEventListener("click", () => {
        selectBestDay();
        renderCurrentSession({ scrollDay: true, smooth: true });
      });
    }

    const resetBtn = $("btnResetSession");
    if (resetBtn) {
      resetBtn.addEventListener("click", async () => {
        if (!confirm("¿Guardar las cargas en «Última vez» y reiniciar las casillas para empezar esta sesión limpia?")) {
          return;
        }
        persistSessionToExHistory(session, log);
        log.sets = {};
        log.pains = {};
        log.rirs = {};
        log.notes = {};
        log.globalPain = "";
        log.stairsPain = "";
        log.flagDerrame = false;
        log.flagNocturno = false;
        log.flag24h = false;
        log.generalNotes = "";
        await saveLog(session);
        renderCurrentSession({ scrollDay: false });
        showToast("Historial guardado · Sesión limpia lista");
      });
    }

    const extra = session.extra_tren_superior || {};
    const tabExtrasBtn = $("tabExtrasBtn");
    if (isPropio) {
      tabExtrasBtn.classList.add("hidden");
      if (state.activeTab === "extras") state.activeTab = "rutina";
    } else {
      tabExtrasBtn.classList.remove("hidden");
      tabExtrasBtn.textContent = extra.toca ? `🔒 Extras (${extra.clave})` : "🔒 Extras";
    }
  }

  function renderRutinaView(session, log) {
    const container = $("viewRutina");
    const bloques = session.bloques || [];
    const notasGen = session.notas_generales || [];

    let html = "";

    if (!bloques.length && notasGen.length) {
      html += `
        <div class="ex-card">
          <h3 class="ex-name">Indicaciones de la sesión</h3>
          ${notasGen.map((n) => `<p>${esc(n)}</p>`).join("")}
        </div>
      `;
    }

    bloques.forEach((blk, bi) => {
      const restSec = blk.descanso_seg;
      html += `<section class="block-section">`;
      html += `
        <div class="block-header">
          <h3>${esc(blk.nombre)}</h3>
          ${
            restSec
              ? `<button class="rest-chip" data-start-rest="${restSec}" data-rest-label="Descanso ${esc(blk.nombre)}">⏱ ${restSec}"</button>`
              : ""
          }
        </div>
      `;

      (blk.ejercicios || []).forEach((ej, ei) => {
        const series = ej.series || 1;
        let doneSets = 0;
        for (let si = 0; si < series; si++) {
          if (log.sets[`${bi}-${ei}-${si}`]) doneSets += 1;
        }
        const allDone = doneSets === series;
        const exKey = `${bi}-${ei}`;
        const savedLoad = log.loads[exKey] ?? (ej.carga_sugerida || "");
        const savedRir = (log.rirs && log.rirs[exKey]) || "";
        const savedPain = log.pains[exKey] ?? "";
        const savedNote = log.notes[exKey] ?? "";
        const exHistory = loadExHistory();
        const lastRef = exHistory[ej.clave_ej || ej.nombre] || ej.ultima_ref || "";

        const vimeoId = ej.vimeo ? ej.vimeo.id : null;
        const hasOfflineVid = vimeoId && state.videoIndex.has(vimeoId);
        const vidSizeTxt = hasOfflineVid ? fmtMb(state.videoIndex.get(vimeoId)) : "";

        const painClass =
          Number(savedPain) >= 4 ? "pain-high" : Number(savedPain) === 3 ? "pain-warn" : "";

        let setsHtml = "";
        for (let si = 0; si < series; si++) {
          const checked = Boolean(log.sets[`${bi}-${ei}-${si}`]);
          setsHtml += `
            <button class="set-pill ${checked ? "checked" : ""}"
              data-set-toggle="${bi}-${ei}-${si}"
              data-block-rest="${restSec || 0}"
              data-block-name="${esc(blk.nombre)}">
              ${checked ? "✓" : ""} S${si + 1}
            </button>
          `;
        }

        const painOpts = ['<option value="">Dolor —</option>'];
        for (let p = 0; p <= 10; p++) {
          painOpts.push(`<option value="${p}" ${String(savedPain) === String(p) ? "selected" : ""}>Dolor ${p}/10</option>`);
        }

        const rirOpts = ['<option value="">RIR —</option>'];
        ["0", "1", "2", "3", "4+"].forEach((rv) => {
          rirOpts.push(`<option value="${rv}" ${String(savedRir) === rv ? "selected" : ""}>RIR ${rv}</option>`);
        });

        const metaBadges = [];
        if (ej.carga_sugerida) {
          metaBadges.push(`<span class="badge badge-load">🏋️ ${esc(ej.carga_sugerida)}</span>`);
        }
        if (ej.altura_sugerida) {
          metaBadges.push(`<span class="badge badge-muted">📏 ${esc(ej.altura_sugerida)}</span>`);
        }
        if (ej.tempo) {
          metaBadges.push(`<span class="badge badge-tempo">⏱ ${esc(ej.tempo)}</span>`);
        }
        if (ej.rir_objetivo) {
          metaBadges.push(`<span class="badge badge-rir">🎯 ${esc(ej.rir_objetivo)}</span>`);
        }
        if (ej.superserie) {
          metaBadges.push(`<span class="badge badge-ss">🔗 ${esc(ej.superserie)}</span>`);
        }

        const isPropio = session.sistema === "propio" || Boolean(session.es_plantilla);

        html += `
          <article class="ex-card ${allDone ? "done" : ""}">
            <div class="ex-head">
              <div class="ex-head-main">
                <h4 class="ex-name"><span class="ex-code">${esc(ej.codigo || "•")}</span>${esc(ej.nombre)}</h4>
                ${ej.prescripcion ? `<div class="ex-presc">${esc(ej.prescripcion)}</div>` : ""}
                ${metaBadges.length ? `<div class="ex-badges">${metaBadges.join("")}</div>` : ""}
                ${lastRef ? `<div class="ex-last-ref">🕒 Última vez: ${esc(lastRef)}</div>` : ""}
              </div>
            </div>

            ${ej.notas && ej.notas.length ? `<p class="ex-notes">💡 ${esc(ej.notas.join(" · "))}</p>` : ""}

            <div class="sets-row">${setsHtml}</div>

            <div class="ex-actions">
              ${
                hasOfflineVid
                  ? `<button class="chip chip-video" data-play-vid="${esc(vimeoId)}" data-vid-title="${esc(ej.nombre)}" data-vid-notes="${esc((ej.notas || []).join(" · "))}">▶ Ver vídeo (${vidSizeTxt})</button>`
                  : vimeoId
                  ? `<span class="badge badge-muted">Vídeo sin descargar</span>`
                  : ""
              }
              ${
                ej.isometrico_seg
                  ? `<button class="chip chip-iso" data-start-iso="${ej.isometrico_seg}" data-iso-label="${esc(ej.nombre)}">⏱ Crono ${ej.isometrico_seg}"</button>`
                  : ""
              }
            </div>

            <div class="${isPropio ? "ex-inputs-3" : "ex-inputs"}">
              <input class="field-input" type="text" data-load-key="${exKey}" value="${esc(savedLoad)}" placeholder="Peso / carga…" />
              ${
                isPropio
                  ? `<select class="field-select" data-rir-key="${exKey}" aria-label="RIR real">${rirOpts.join("")}</select>`
                  : ""
              }
              <select class="field-select pain-select ${painClass}" data-pain-key="${exKey}" aria-label="Dolor 0 a 10">
                ${painOpts.join("")}
              </select>
            </div>
            <div style="margin-top:6px;">
              <input class="field-input" type="text" data-note-key="${exKey}" value="${esc(savedNote)}" placeholder="Nota rápida (reps hechas, sensaciones…)" />
            </div>
          </article>
        `;
      });

      html += `</section>`;
    });

    if (bloques.length && notasGen.length) {
      html += `
        <div class="ex-card">
          <h4 class="ex-name">Notas adicionales de la sesión</h4>
          ${notasGen.map((n) => `<p class="muted">${esc(n)}</p>`).join("")}
        </div>
      `;
    }

    container.innerHTML = html;

    // Event bindings
    container.querySelectorAll("[data-start-rest]").forEach((btn) => {
      btn.addEventListener("click", () => {
        startTimer(Number(btn.dataset.startRest), btn.dataset.restLabel || "Descanso");
      });
    });

    container.querySelectorAll("[data-start-iso]").forEach((btn) => {
      btn.addEventListener("click", () => {
        startTimer(Number(btn.dataset.startIso), btn.dataset.isoLabel || "Isométrico");
      });
    });

    container.querySelectorAll("[data-play-vid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        openVideoModal(btn.dataset.playVid, btn.dataset.vidTitle, btn.dataset.vidNotes);
      });
    });

    container.querySelectorAll("[data-set-toggle]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const key = btn.dataset.setToggle;
        const wasChecked = Boolean(log.sets[key]);
        log.sets[key] = !wasChecked;
        await saveLog(session);
        if (navigator.vibrate) navigator.vibrate(25);

        const autoTimer = localStorage.getItem(PREF_AUTO_TIMER) !== "0";
        const rest = Number(btn.dataset.blockRest || 0);
        if (!wasChecked && autoTimer && rest > 0) {
          startTimer(rest, `Descanso (${btn.dataset.blockName || "Bloque"})`);
        }
        renderCurrentSession();
      });
    });

    container.querySelectorAll("[data-load-key]").forEach((inp) => {
      inp.addEventListener("input", async () => {
        log.loads[inp.dataset.loadKey] = inp.value.trim();
        await saveLog(session);
      });
    });

    container.querySelectorAll("[data-rir-key]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        log.rirs[sel.dataset.rirKey] = sel.value;
        await saveLog(session);
      });
    });

    container.querySelectorAll("[data-pain-key]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        log.pains[sel.dataset.painKey] = sel.value;
        await saveLog(session);
        sel.classList.toggle("pain-warn", Number(sel.value) === 3);
        sel.classList.toggle("pain-high", Number(sel.value) >= 4);
      });
    });

    container.querySelectorAll("[data-note-key]").forEach((inp) => {
      inp.addEventListener("input", async () => {
        log.notes[inp.dataset.noteKey] = inp.value.trim();
        await saveLog(session);
      });
    });
  }

  function renderExtrasView(session, log) {
    const container = $("viewExtras");
    const extra = session.extra_tren_superior || {};

    if (!extra.toca) {
      container.innerHTML = `
        <div class="conf-banner">
          <strong>🔒 Bloque Personal de Tren Superior (Confidencial)</strong><br />
          ${esc(extra.motivo || "Hoy no tocan extras de tren superior.")}
        </div>
      `;
      return;
    }

    const series = extra.series || 3;
    let setsHtml = "";
    for (let si = 0; si < series; si++) {
      const checked = Boolean(log.extraSets[String(si)]);
      setsHtml += `
        <button class="set-pill ${checked ? "checked" : ""}" data-extra-set="${si}">
          ${checked ? "✓" : ""} S${si + 1}
        </button>
      `;
    }

    container.innerHTML = `
      <div class="conf-banner">
        <strong>🔒 Uso 100% interno de Miguel</strong><br />
        No mencionar nunca en TrainingPeaks. Al copiar el reporte para Starky se envía separado para filtrarlo automáticamente.
      </div>
      <article class="ex-card">
        <div class="ex-head">
          <div>
            <span class="badge badge-purple">Opción B · ${extra.turno_semana}ª fuerza de la semana</span>
            <h3 class="ex-name" style="margin-top:6px;">${esc(extra.ejercicio)}</h3>
            <div class="ex-presc">${esc(extra.prescripcion)} · ${esc(extra.carga)}</div>
          </div>
        </div>
        <p class="muted small" style="margin-top:8px;">
          Última sesión: <strong>${esc(extra.ultima_sesion || "—")}</strong> · Próxima subida (+1 rep): <strong>${esc(extra.proxima_subida || "Techo")}</strong>
        </p>
        <div class="sets-row">${setsHtml}</div>
        <div style="margin-top:12px;">
          <label class="field-label" for="inpExtraReps">Ejecutado real (opcional si coincide)</label>
          <input id="inpExtraReps" class="field-input" type="text" value="${esc(log.extraReps || `${extra.clave} ${extra.prescripcion}`)}" />
        </div>
        <div style="margin-top:10px;">
          <label class="field-label" for="inpExtraNotes">Notas internas del extra</label>
          <input id="inpExtraNotes" class="field-input" type="text" value="${esc(log.extraNotes || "")}" placeholder="Ej. manos en suelo bien, sin molestia lumbar…" />
        </div>
      </article>
    `;

    container.querySelectorAll("[data-extra-set]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const k = btn.dataset.extraSet;
        log.extraSets[k] = !log.extraSets[k];
        await saveLog(session);
        if (navigator.vibrate) navigator.vibrate(25);
        renderExtrasView(session, log);
        renderReporteView(session, log);
      });
    });

    $("inpExtraReps").addEventListener("input", async (ev) => {
      log.extraReps = ev.target.value.trim();
      await saveLog(session);
    });
    $("inpExtraNotes").addEventListener("input", async (ev) => {
      log.extraNotes = ev.target.value.trim();
      await saveLog(session);
    });
  }

  function buildStarkyReport(session, log) {
    const prog = countSessionProgress(session, log);
    const painsLogged = Object.values(log.pains)
      .filter((v) => v !== "" && v !== null && v !== undefined)
      .map(Number);
    const maxExPain = painsLogged.length ? Math.max(...painsLogged) : null;
    const globalPain = log.globalPain !== "" ? log.globalPain : maxExPain !== null ? String(maxExPain) : "0";
    const isPropio = session.sistema === "propio" || Boolean(session.es_plantilla);

    if (isPropio) {
      const sem = evaluateSemaforo(log, maxExPain);
      const fechaHoy = todayIso();
      const lines = [
        `Anota el entreno de hoy (${fechaHoy}) — Sistema Propio ${session.etiqueta_corta || session.titulo}:`,
        `- Sesión: ${session.codigo_sesion || session.etiqueta_corta}`,
        `- Series completadas: ${prog.done}/${prog.total}`,
        `- Molestia global actividad: ${globalPain}/10`,
        `- Semáforo Starky Gym: ${sem.emoji} ${sem.color}`,
      ];
      if (log.stairsPain !== "") lines.push(`- Molestia escaleras: ${log.stairsPain}/10`);
      if (log.flagDerrame) lines.push(`- ALERTA: Derrame articular detectado`);
      if (log.flagNocturno) lines.push(`- ALERTA: Dolor nocturno / en reposo`);
      if (log.flag24h) lines.push(`- Reacción / rigidez >24 h`);

      const detalleEj = [];
      (session.bloques || []).forEach((blk, bi) => {
        (blk.ejercicios || []).forEach((ej, ei) => {
          const exKey = `${bi}-${ei}`;
          const load = (log.loads[exKey] || "").trim();
          const rir = (log.rirs && log.rirs[exKey]) || "";
          const pain = log.pains[exKey];
          const note = (log.notes[exKey] || "").trim();
          if (load || rir || (pain !== "" && pain !== undefined && Number(pain) > 0) || note) {
            const parts = [`[${ej.codigo}] ${ej.nombre}`];
            if (load) parts.push(`carga: ${load}`);
            if (rir) parts.push(`RIR ${rir}`);
            if (pain !== "" && pain !== undefined) parts.push(`molestia ${pain}/10`);
            if (note) parts.push(note);
            detalleEj.push(`  · ${parts.join(" | ")}`);
          }
        });
      });
      if (detalleEj.length) {
        lines.push("- Cargas, RIR y sensaciones:");
        lines.push(...detalleEj);
      }
      if (log.generalNotes) lines.push(`- Comentarios: ${log.generalNotes}`);
      return lines.join("\n");
    }

    const lines = [
      `Anota el entreno de hoy (${session.fecha}) — ${session.titulo} (ID TP: ${session.workout_id || "—"}):`,
      `- Series completadas: ${prog.done}/${prog.total}`,
      `- Molestia global actividad: ${globalPain}/10`,
    ];
    if (log.stairsPain !== "") {
      lines.push(`- Molestia escaleras: ${log.stairsPain}/10`);
    }
    if (log.progressScore) {
      lines.push(`- Valoración avance (1-3): ${log.progressScore}`);
    }

    const detalleEj = [];
    (session.bloques || []).forEach((blk, bi) => {
      (blk.ejercicios || []).forEach((ej, ei) => {
        const exKey = `${bi}-${ei}`;
        const load = (log.loads[exKey] || "").trim();
        const pain = log.pains[exKey];
        const note = (log.notes[exKey] || "").trim();
        if (load || (pain !== "" && pain !== undefined && Number(pain) > 0) || note) {
          const parts = [ej.nombre];
          if (load) parts.push(`carga: ${load}`);
          if (pain !== "" && pain !== undefined) parts.push(`molestia ${pain}/10`);
          if (note) parts.push(note);
          detalleEj.push(`  · ${parts.join(" | ")}`);
        }
      });
    });

    if (detalleEj.length) {
      lines.push("- Cargas y sensaciones por ejercicio:");
      lines.push(...detalleEj);
    }
    if (log.generalNotes) {
      lines.push(`- Sensaciones generales: ${log.generalNotes}`);
    }

    // Extras en bloque separado confidencial
    const extra = session.extra_tren_superior || {};
    const extraDone = Object.values(log.extraSets || {}).filter(Boolean).length;
    if (extra.toca && (extraDone > 0 || log.extraNotes)) {
      const txtExtra = log.extraReps || `${extra.clave} ${extra.prescripcion}`;
      lines.push("");
      lines.push(`[EXTRAS INTERNOS - NO INCLUIR EN TRAININGPEAKS]`);
      lines.push(`- ${txtExtra} (${extraDone}/${extra.series || 3} series)${log.extraNotes ? ` · ${log.extraNotes}` : ""}`);
    }

    return lines.join("\n");
  }

  function renderReporteView(session, log) {
    const container = $("viewReporte");
    const painOpts = (cur) => {
      let o = `<option value="">Auto</option>`;
      for (let i = 0; i <= 10; i++) {
        o += `<option value="${i}" ${String(cur) === String(i) ? "selected" : ""}>${i}/10</option>`;
      }
      return o;
    };

    const preview = buildStarkyReport(session, log);
    const isPropio = session.sistema === "propio" || Boolean(session.es_plantilla);
    const painsLogged = Object.values(log.pains)
      .filter((v) => v !== "" && v !== null && v !== undefined)
      .map(Number);
    const maxExPain = painsLogged.length ? Math.max(...painsLogged) : null;
    const sem = evaluateSemaforo(log, maxExPain);

    container.innerHTML = `
      <div class="form-card">
        ${
          isPropio
            ? `<div id="semaforoBanner" class="semaforo-banner ${sem.cls}"><strong>${sem.emoji} Semáforo Híbrido:</strong> ${esc(sem.texto)}</div>`
            : ""
        }
        <div class="form-grid-2">
          <div>
            <label class="field-label" for="selGlobalPain">Molestia global (0-10)</label>
            <select id="selGlobalPain" class="field-select">${painOpts(log.globalPain)}</select>
          </div>
          <div>
            <label class="field-label" for="selStairsPain">Escaleras (opcional)</label>
            <select id="selStairsPain" class="field-select">${painOpts(log.stairsPain)}</select>
          </div>
        </div>
        ${
          isPropio
            ? `<div>
                <span class="field-label">Banderas clínicas 24 h (Biblia Científica)</span>
                <div class="flags-row">
                  <label class="flag-check"><input type="checkbox" id="chkFlag24h" ${log.flag24h ? "checked" : ""} /> Reacción >24 h</label>
                  <label class="flag-check"><input type="checkbox" id="chkFlagDerrame" ${log.flagDerrame ? "checked" : ""} /> Derrame</label>
                  <label class="flag-check"><input type="checkbox" id="chkFlagNocturno" ${log.flagNocturno ? "checked" : ""} /> Dolor nocturno</label>
                </div>
              </div>`
            : `<div>
                <label class="field-label" for="selScore">¿Te hace avanzar hacia tus objetivos? (MJ #4)</label>
                <select id="selScore" class="field-select">
                  <option value="1" ${log.progressScore === "1" ? "selected" : ""}>1 — Poco</option>
                  <option value="2" ${log.progressScore === "2" ? "selected" : ""}>2 — Bastante</option>
                  <option value="3" ${log.progressScore === "3" ? "selected" : ""}>3 — Mucho</option>
                </select>
              </div>`
        }
        <div>
          <label class="field-label" for="txtGeneralNotes">Comentarios de la sesión</label>
          <textarea id="txtGeneralNotes" class="field-textarea" placeholder="${isPropio ? "Sensaciones generales, si tocaste techo de reps para subir carga…" : "Sensaciones generales, dudas técnicas para MJ…"}">${esc(log.generalNotes || "")}</textarea>
        </div>
        <div>
          <span class="field-label">Vista previa para pegar en Starky</span>
          <div id="reportPreview" class="report-preview">${esc(preview)}</div>
        </div>
        <button id="btnCopyReport" class="btn btn-ok btn-lg">${isPropio ? "📋 Guardar historial y copiar parte para Starky" : "📋 Copiar reporte para Starky"}</button>
      </div>
    `;

    const refreshPreview = async () => {
      await saveLog(session);
      $("reportPreview").textContent = buildStarkyReport(session, log);
      const sb = $("semaforoBanner");
      if (sb) {
        const s2 = evaluateSemaforo(log, maxExPain);
        sb.className = `semaforo-banner ${s2.cls}`;
        sb.innerHTML = `<strong>${s2.emoji} Semáforo Híbrido:</strong> ${esc(s2.texto)}`;
      }
    };

    $("selGlobalPain").addEventListener("change", (e) => {
      log.globalPain = e.target.value;
      refreshPreview();
    });
    $("selStairsPain").addEventListener("change", (e) => {
      log.stairsPain = e.target.value;
      refreshPreview();
    });
    if ($("selScore")) {
      $("selScore").addEventListener("change", (e) => {
        log.progressScore = e.target.value;
        refreshPreview();
      });
    }
    if ($("chkFlag24h")) {
      $("chkFlag24h").addEventListener("change", (e) => {
        log.flag24h = e.target.checked;
        refreshPreview();
      });
      $("chkFlagDerrame").addEventListener("change", (e) => {
        log.flagDerrame = e.target.checked;
        refreshPreview();
      });
      $("chkFlagNocturno").addEventListener("change", (e) => {
        log.flagNocturno = e.target.checked;
        refreshPreview();
      });
    }
    $("txtGeneralNotes").addEventListener("input", (e) => {
      log.generalNotes = e.target.value;
      refreshPreview();
    });

    $("btnCopyReport").addEventListener("click", async () => {
      if (isPropio) persistSessionToExHistory(session, log);
      const text = buildStarkyReport(session, log);
      try {
        await navigator.clipboard.writeText(text);
        showToast("📋 Reporte copiado. Pégalo en Starky al volver.");
      } catch (_) {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
        showToast("📋 Reporte copiado.");
      }
    });
  }

  function renderCurrentSession(options = {}) {
    if (!state.pack || !state.pack.manifest.sesiones.length) return;
    renderDayStrip(options);
    const session = state.pack.manifest.sesiones[state.selectedIndex] || state.pack.manifest.sesiones[0];
    const log = getOrInitLog(session);
    renderSessionHeader(session, log);
    renderRutinaView(session, log);
    renderExtrasView(session, log);
    renderReporteView(session, log);
    switchTab(state.activeTab);
  }

  function renderPackStatus() {
    const box = $("packStatusBox");
    let totalBytes = 0;
    for (const sz of state.videoIndex.values()) totalBytes += sz;
    if (!state.pack) {
      box.innerHTML = `<strong>Sin paquete cargado.</strong><br /><span class="muted">Importa un archivo .zip generado por Starky para entrenar offline.</span>`;
    } else {
      const m = state.pack.manifest;
      const rangoTxt =
        m.rango && m.rango.inicio && m.rango.fin ? `${m.rango.inicio} → ${m.rango.fin}` : m.semana_iso || "";
      box.innerHTML = `
        <strong>Calendario activo:</strong> ${esc(rangoTxt)}<br />
        <span class="muted">${m.total_sesiones} sesiones (${esc(m.semana_iso)}) · ${state.videoIndex.size} vídeos guardados (${fmtMb(totalBytes)})</span><br />
        <span class="muted small">Último .zip: ${esc(state.pack.fileName || m.pack_id)} · ${esc((state.pack.importedAt || "").replace("T", " ").slice(0, 16))}</span>
      `;
    }
  }

  function renderAll(options = {}) {
    const hasPack = Boolean(state.pack && state.pack.manifest && state.pack.manifest.sesiones.length);
    $("emptyState").classList.toggle("hidden", hasPack);
    $("workoutApp").classList.toggle("hidden", !hasPack);
    renderPackStatus();
    if (hasPack) {
      renderCurrentSession(options);
    }
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      const active = b.dataset.tab === tab;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", String(active));
    });
    $("viewRutina").classList.toggle("hidden", tab !== "rutina");
    $("viewExtras").classList.toggle("hidden", tab !== "extras");
    $("viewReporte").classList.toggle("hidden", tab !== "reporte");
    if (tab === "reporte" && state.pack && state.pack.manifest.sesiones.length) {
      const session = state.pack.manifest.sesiones[state.selectedIndex] || state.pack.manifest.sesiones[0];
      renderReporteView(session, getOrInitLog(session));
    }
  }

  /* ===================== Modals & Theme ===================== */

  function openModal(id) {
    $(id).classList.remove("hidden");
    if (id === "packModal") renderPackStatus();
  }

  function closeModal(id) {
    $(id).classList.add("hidden");
    if (id === "videoModal") closeVideoUrl();
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    $("btnTheme").textContent = theme === "dark" ? "☀️" : "🌙";
    localStorage.setItem(PREF_THEME, theme);
  }

  /* ===================== Init & Service Worker ===================== */

  async function registerSw() {
    const badge = $("offlineBadge");
    if (!("serviceWorker" in navigator)) {
      badge.textContent = "Sin SW";
      return;
    }
    try {
      let refreshing = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (refreshing) return;
        refreshing = true;
        window.location.reload();
      });
      const reg = await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
      reg.update().catch(() => {});
      await navigator.serviceWorker.ready;
      badge.textContent = "● Offline listo";
      badge.className = "badge badge-ok";
      if (reg.waiting) reg.waiting.postMessage("SKIP_WAITING");
    } catch (_) {
      badge.textContent = "Modo local";
      badge.className = "badge badge-muted";
    }
  }

  function wireEvents() {
    $("btnTheme").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme") || "dark";
      applyTheme(cur === "dark" ? "light" : "dark");
    });

    $("btnWakeLock").addEventListener("click", toggleWakeLock);
    $("btnOpenPacks").addEventListener("click", () => openModal("packModal"));

    ["fileInputEmpty", "fileInputModal"].forEach((id) => {
      $(id).addEventListener("change", (ev) => {
        const file = ev.target.files && ev.target.files[0];
        if (file) importZipFile(file);
        ev.target.value = "";
      });
    });

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    document.querySelectorAll("[data-close]").forEach((el) => {
      el.addEventListener("click", () => closeModal(el.dataset.close));
    });

    // Video speed & loop
    document.querySelectorAll(".speed-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const spd = Number(btn.dataset.speed);
        $("videoPlayer").playbackRate = spd;
        document.querySelectorAll(".speed-btn").forEach((b) => b.classList.toggle("active", b === btn));
      });
    });

    $("btnVideoLoop").addEventListener("click", () => {
      const p = $("videoPlayer");
      p.loop = !p.loop;
      $("btnVideoLoop").textContent = `🔁 Bucle: ${p.loop ? "ON" : "OFF"}`;
      $("btnVideoLoop").setAttribute("aria-pressed", String(p.loop));
    });

    // Timer controls
    $("btnTimerToggle").addEventListener("click", toggleTimer);
    $("btnTimerMinus").addEventListener("click", () => {
      state.timer.remaining = Math.max(5, state.timer.remaining - 15);
      renderTimer();
    });
    $("btnTimerPlus").addEventListener("click", () => {
      state.timer.remaining += 15;
      state.timer.total = Math.max(state.timer.total, state.timer.remaining);
      renderTimer();
    });
    $("btnTimerReset").addEventListener("click", () => {
      clearInterval(state.timer.intervalId);
      state.timer.running = false;
      state.timer.remaining = state.timer.total;
      renderTimer();
    });
    $("btnTimerClose").addEventListener("click", () => {
      clearInterval(state.timer.intervalId);
      state.timer.running = false;
      $("timerBar").classList.add("hidden");
    });

    // Auto timer pref
    const chk = $("chkAutoTimer");
    chk.checked = localStorage.getItem(PREF_AUTO_TIMER) !== "0";
    chk.addEventListener("change", () => {
      localStorage.setItem(PREF_AUTO_TIMER, chk.checked ? "1" : "0");
    });

    // Clear videos
    $("btnClearVideos").addEventListener("click", async () => {
      if (!confirm("¿Borrar todos los vídeos guardados en este móvil? Podrás volver a importarlos cuando quieras.")) {
        return;
      }
      await idbClear("videos");
      state.videoIndex = new Map();
      renderAll();
      showToast("Vídeos borrados de la caché local");
    });
    // Auto-saltar al día actual si se vuelve a abrir la app al día siguiente
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      const nowDay = todayIso();
      if (nowDay !== state.lastAutoDay && state.pack && state.pack.manifest.sesiones.length) {
        state.lastAutoDay = nowDay;
        selectBestDay();
        renderCurrentSession({ scrollDay: true });
      }
    });
  }

  async function init() {
    applyTheme(localStorage.getItem(PREF_THEME) || "dark");
    wireEvents();
    state.db = await openDb();
    state.pack = await idbGet("packs", "active");
    state.videoIndex = await idbListVideoMeta();
    state.logs = await idbGetAllLogs();
    state.lastAutoDay = todayIso();
    selectBestDay();
    renderAll({ scrollDay: true });
    registerSw();
  }

  init().catch((err) => {
    console.error("Error inicializando Starky Gym:", err);
    showToast("Error iniciando almacenamiento offline");
  });
})();
