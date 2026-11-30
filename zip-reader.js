/**
 * zip-reader.js
 * Lector ZIP_STORED (y fallback deflate-raw) sin dependencias externas.
 * Hace slicing directo sobre File/Blob para evitar picos de RAM en móvil al importar MP4s.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.StarkyZipReader = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LFH_SIG = 0x04034b50;

  async function sliceToArrayBuffer(blobLike, start, end) {
    const sliced = blobLike.slice(start, end);
    if (typeof sliced.arrayBuffer === "function") {
      return await sliced.arrayBuffer();
    }
    // Compatibilidad Node Buffer / Uint8Array
    if (sliced instanceof Uint8Array) {
      return sliced.buffer.slice(sliced.byteOffset, sliced.byteOffset + sliced.byteLength);
    }
    throw new Error("Objeto ZIP no compatible con slice/arrayBuffer");
  }

  function decodeUtf8(bytes) {
    return new TextDecoder("utf-8").decode(bytes);
  }

  async function decompressRawDeflate(uint8) {
    if (typeof DecompressionStream !== "function") {
      throw new Error("Este paquete ZIP está comprimido con Deflate y el navegador no soporta DecompressionStream. Genera el paquete con ZIP_STORED.");
    }
    const ds = new DecompressionStream("deflate-raw");
    const stream = new Blob([uint8]).stream().pipeThrough(ds);
    return await new Response(stream).blob();
  }

  /**
   * Lee el Central Directory de un archivo ZIP (File, Blob o Uint8Array) y devuelve entradas lazy.
   * @param {File|Blob|Uint8Array} source
   * @returns {Promise<Array<{name:string, size:number, method:number, getBlob:()=>Promise<Blob|Uint8Array>, getText:()=>Promise<string>}>>}
   */
  async function readZipEntries(source) {
    const totalSize = typeof source.size === "number" ? source.size : source.byteLength;
    if (!totalSize || totalSize < 22) {
      throw new Error("El archivo está vacío o no es un ZIP válido.");
    }

    const tailSize = Math.min(totalSize, 65557);
    const tailStart = totalSize - tailSize;
    const tailBuf = await sliceToArrayBuffer(source, tailStart, totalSize);
    const tailView = new DataView(tailBuf);

    let eocdPos = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tailView.getUint32(i, true) === EOCD_SIG) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) {
      throw new Error("No se encontró la cabecera de fin de archivo ZIP (EOCD).");
    }

    const entryCount = tailView.getUint16(eocdPos + 10, true);
    const cdSize = tailView.getUint32(eocdPos + 12, true);
    const cdOffset = tailView.getUint32(eocdPos + 16, true);

    if (cdOffset + cdSize > totalSize) {
      throw new Error("El directorio central del ZIP está dañado o truncado.");
    }

    const cdBuf = await sliceToArrayBuffer(source, cdOffset, cdOffset + cdSize);
    const cdView = new DataView(cdBuf);
    const cdBytes = new Uint8Array(cdBuf);

    const entries = [];
    let offset = 0;

    for (let i = 0; i < entryCount; i++) {
      if (offset + 46 > cdSize || cdView.getUint32(offset, true) !== CD_SIG) {
        throw new Error("Entrada corrupta en el Central Directory del ZIP.");
      }
      const method = cdView.getUint16(offset + 10, true);
      const compSize = cdView.getUint32(offset + 20, true);
      const uncompSize = cdView.getUint32(offset + 24, true);
      const nameLen = cdView.getUint16(offset + 28, true);
      const extraLen = cdView.getUint16(offset + 30, true);
      const commentLen = cdView.getUint16(offset + 32, true);
      const localHeaderOffset = cdView.getUint32(offset + 42, true);

      const name = decodeUtf8(cdBytes.subarray(offset + 46, offset + 46 + nameLen));
      offset += 46 + nameLen + extraLen + commentLen;

      if (name.endsWith("/")) continue;

      entries.push({
        name,
        size: uncompSize,
        compressedSize: compSize,
        method,
        localHeaderOffset,
        async getBlob(mimeType = "") {
          const lfhBuf = await sliceToArrayBuffer(source, localHeaderOffset, localHeaderOffset + 30);
          const lfhView = new DataView(lfhBuf);
          if (lfhView.getUint32(0, true) !== LFH_SIG) {
            throw new Error(`Cabecera local inválida para ${name}`);
          }
          const lNameLen = lfhView.getUint16(26, true);
          const lExtraLen = lfhView.getUint16(28, true);
          const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
          const dataEnd = dataStart + compSize;

          if (method === 0) {
            if (typeof source.slice === "function" && typeof Blob !== "undefined" && source instanceof Blob) {
              return source.slice(dataStart, dataEnd, mimeType);
            }
            const rawBuf = await sliceToArrayBuffer(source, dataStart, dataEnd);
            return typeof Blob !== "undefined"
              ? new Blob([rawBuf], { type: mimeType })
              : new Uint8Array(rawBuf);
          }

          if (method === 8) {
            const rawBuf = await sliceToArrayBuffer(source, dataStart, dataEnd);
            const blob = await decompressRawDeflate(new Uint8Array(rawBuf));
            return mimeType ? blob.slice(0, blob.size, mimeType) : blob;
          }

          throw new Error(`Método ZIP no soportado (${method}) en ${name}`);
        },
        async getText() {
          const blob = await this.getBlob("application/json");
          if (typeof blob.text === "function") {
            return await blob.text();
          }
          return decodeUtf8(blob);
        },
      });
    }

    return entries;
  }

  return { readZipEntries };
});
