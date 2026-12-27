import type { AVIFModule } from '@jsquash/avif/codec/enc/avif_enc.js';
import { defaultOptions as avifDefaultOptions } from '@jsquash/avif/meta.js';
import { initEmscriptenModule } from '@jsquash/avif/utils.js';
import type { CompressionMode } from '../types';

type WebpEncodeFn = typeof import('@jsquash/webp/encode.js').default;
type AvifDecodeFn = typeof import('@jsquash/avif/decode.js').default;
type OxipngModule = typeof import('@jsquash/oxipng/codec/pkg/squoosh_oxipng.js');

let avifModulePromise: Promise<AVIFModule> | null = null;
let avifDecoderPromise: Promise<AvifDecodeFn> | null = null;
let webpEncoderPromise: Promise<WebpEncodeFn> | null = null;
let oxipngModulePromise: Promise<OxipngModule> | null = null;

function toTightImageData(imageData: ImageData): ImageData {
  if (
    imageData.data.byteOffset === 0 &&
    imageData.data.byteLength === imageData.data.buffer.byteLength
  ) {
    return imageData;
  }
  const copy = new Uint8ClampedArray(imageData.data.length);
  copy.set(imageData.data);
  return new ImageData(copy, imageData.width, imageData.height);
}

/**
 * Carga el encoder AVIF monohilo para máxima estabilidad dentro de Web Workers
 * (evita workers anidados con SharedArrayBuffer en Safari/Firefox o iframes embebidos).
 */
async function getAvifModule(): Promise<AVIFModule> {
  if (!avifModulePromise) {
    avifModulePromise = import('@jsquash/avif/codec/enc/avif_enc.js').then((mod) =>
      initEmscriptenModule(mod.default),
    );
  }
  return avifModulePromise;
}

async function getAvifDecoder(): Promise<AvifDecodeFn> {
  if (!avifDecoderPromise) {
    avifDecoderPromise = import('@jsquash/avif/decode.js').then((mod) => mod.default);
  }
  return avifDecoderPromise;
}

async function getWebpEncoder(): Promise<WebpEncodeFn> {
  if (!webpEncoderPromise) {
    webpEncoderPromise = import('@jsquash/webp/encode.js').then((mod) => mod.default);
  }
  return webpEncoderPromise;
}

/**
 * Carga Oxipng en modo monohilo para optimización PNG real sin pérdida y
 * sin riesgo de fallos por workers anidados.
 */
async function getOxipngModule(): Promise<OxipngModule> {
  if (!oxipngModulePromise) {
    oxipngModulePromise = (async () => {
      const mod = await import('@jsquash/oxipng/codec/pkg/squoosh_oxipng.js');
      await mod.default();
      return mod;
    })();
  }
  return oxipngModulePromise;
}

export async function encodeAvifWasm(
  imageData: ImageData,
  qualityPercent: number,
  mode: CompressionMode,
): Promise<Blob> {
  const module = await getAvifModule();
  const safeData = toTightImageData(imageData);
  const quality = Math.min(100, Math.max(1, Math.round(qualityPercent)));
  const speed = mode === 'wasm-hq' ? 4 : 6;

  const output = module.encode(
    new Uint8Array(safeData.data.buffer, safeData.data.byteOffset, safeData.data.byteLength),
    safeData.width,
    safeData.height,
    {
      ...avifDefaultOptions,
      quality,
      qualityAlpha: quality,
      speed,
      subsample: 1,
      bitDepth: 8,
    },
  );

  if (!output) {
    throw new Error('Error al codificar la imagen AVIF con WebAssembly.');
  }

  return new Blob([new Uint8Array(output)], { type: 'image/avif' });
}

export async function decodeAvifWasm(buffer: ArrayBuffer): Promise<ImageData> {
  const decodeAvif = await getAvifDecoder();
  const imageData = await decodeAvif(buffer);
  if (!imageData) {
    throw new Error('No se pudo decodificar el archivo AVIF con WebAssembly.');
  }
  return imageData;
}

export async function encodeWebpWasm(
  imageData: ImageData,
  qualityPercent: number,
): Promise<Blob> {
  const encodeWebp = await getWebpEncoder();
  const safeData = toTightImageData(imageData);
  const quality = Math.min(100, Math.max(1, Math.round(qualityPercent)));

  const buffer = await encodeWebp(safeData, {
    quality,
    method: 5,
    pass: 1,
    lossless: quality === 100 ? 1 : 0,
  });

  return new Blob([new Uint8Array(buffer)], { type: 'image/webp' });
}

export async function optimizePngOxipng(
  pngBlob: Blob,
  level = 2,
): Promise<Blob> {
  const oxipng = await getOxipngModule();
  const inputBuffer = await pngBlob.arrayBuffer();
  const optimized = oxipng.optimise(new Uint8Array(inputBuffer), level, false, true);
  // Conservar el más pequeño por seguridad
  if (optimized.byteLength > 0 && optimized.byteLength < inputBuffer.byteLength) {
    return new Blob([new Uint8Array(optimized)], { type: 'image/png' });
  }
  return pngBlob;
}
