/**
 * Utilidad ligera sin dependencias para extraer y reinyectar el segmento APP1 (EXIF)
 * en archivos JPEG. Al recodificar por Canvas los metadatos EXIF/GPS se eliminan
 * automáticamente; cuando el usuario activa "Conservar EXIF", reinyectamos APP1
 * normalizando el tag Orientation a 1 para evitar doble rotación.
 */

const JPEG_SOI = 0xffd8;
const JPEG_SOS = 0xffda;
const JPEG_APP1 = 0xffe1;

function matchesExifHeader(bytes: Uint8Array, offset: number): boolean {
  return (
    offset + 6 <= bytes.length &&
    bytes[offset] === 0x45 && // E
    bytes[offset + 1] === 0x78 && // x
    bytes[offset + 2] === 0x69 && // i
    bytes[offset + 3] === 0x66 && // f
    bytes[offset + 4] === 0x00 &&
    bytes[offset + 5] === 0x00
  );
}

function resetExifOrientationToNormal(segment: Uint8Array): Uint8Array {
  // Copia para no mutar el buffer original
  const copy = new Uint8Array(segment);
  // Estructura APP1: [0xFF, 0xE1, lenHi, lenLo, 'E','x','i','f',0,0, TIFF...]
  const tiffStart = 10;
  if (copy.length < tiffStart + 8) return copy;

  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const byteOrder = view.getUint16(tiffStart, false);
  const littleEndian = byteOrder === 0x4949;
  if (!littleEndian && byteOrder !== 0x4d4d) return copy;

  const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
  const dirStart = tiffStart + ifd0Offset;
  if (dirStart + 2 > copy.length) return copy;

  const entryCount = view.getUint16(dirStart, littleEndian);
  for (let i = 0; i < entryCount; i += 1) {
    const entryOffset = dirStart + 2 + i * 12;
    if (entryOffset + 12 > copy.length) break;
    const tag = view.getUint16(entryOffset, littleEndian);
    if (tag === 0x0112) {
      // Orientation = 1 (Normal)
      view.setUint16(entryOffset + 8, 1, littleEndian);
      break;
    }
  }
  return copy;
}

export function extractJpegExifSegment(buffer: ArrayBuffer): Uint8Array | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0, false) !== JPEG_SOI) return null;

  let offset = 2;
  while (offset + 4 <= bytes.length) {
    const marker = view.getUint16(offset, false);
    if (marker === JPEG_SOS) break;
    if ((marker & 0xff00) !== 0xff00) break;

    // Marcadores sin longitud
    if (marker === 0xffd8 || marker === 0xffd9 || (marker >= 0xffd0 && marker <= 0xffd7)) {
      offset += 2;
      continue;
    }

    const segmentLen = view.getUint16(offset + 2, false);
    if (segmentLen < 2 || offset + 2 + segmentLen > bytes.length) break;

    if (marker === JPEG_APP1 && matchesExifHeader(bytes, offset + 4)) {
      const rawSegment = bytes.subarray(offset, offset + 2 + segmentLen);
      return resetExifOrientationToNormal(rawSegment);
    }

    offset += 2 + segmentLen;
  }

  return null;
}

export async function injectJpegExifSegment(
  jpegBlob: Blob,
  exifSegment: Uint8Array,
): Promise<Blob> {
  const buffer = await jpegBlob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4) return jpegBlob;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0, false) !== JPEG_SOI) return jpegBlob;

  // Insertar APP1 justo después de SOI (o tras APP0/JFIF si existe)
  let insertOffset = 2;
  if (
    bytes.length >= 6 &&
    view.getUint16(2, false) === 0xffe0
  ) {
    const app0Len = view.getUint16(4, false);
    if (app0Len >= 2 && 4 + app0Len < bytes.length) {
      insertOffset = 4 + app0Len;
    }
  }

  const out = new Uint8Array(bytes.length + exifSegment.length);
  out.set(bytes.subarray(0, insertOffset), 0);
  out.set(exifSegment, insertOffset);
  out.set(bytes.subarray(insertOffset), insertOffset + exifSegment.length);

  return new Blob([out], { type: 'image/jpeg' });
}
