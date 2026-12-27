import {
  decodeImageBlob,
  encodeWithCanvas,
  extractImageData,
  frameFromImageData,
  renderImagePipeline,
  type DecodedSource,
  type RenderedFrame,
} from './engines/canvasEngine';
import {
  extractJpegExifSegment,
  injectJpegExifSegment,
} from './engines/exifHelper';
import type {
  CompressionMode,
  EngineUsed,
  JobExecutionMeta,
  OutputVariant,
  ProcessingConfig,
  ProcessingResult,
  ProgressUpdate,
} from './types';
import {
  buildOutputFilename,
  formatSavingsPercent,
  mergeRelativePath,
} from './utils';

export interface WasmAdapters {
  encodeAvifWasm: (
    imageData: ImageData,
    qualityPercent: number,
    mode: CompressionMode,
  ) => Promise<Blob>;
  decodeAvifWasm: (buffer: ArrayBuffer) => Promise<ImageData>;
  encodeWebpWasm: (imageData: ImageData, qualityPercent: number) => Promise<Blob>;
  optimizePngOxipng: (pngBlob: Blob, level?: number) => Promise<Blob>;
}

export interface ProcessImageOptions {
  fileName: string;
  fileBuffer: ArrayBuffer;
  fileType: string;
  config: ProcessingConfig;
  meta: JobExecutionMeta;
  preferOffscreen: boolean;
  usedMainThreadFallback?: boolean;
  wasmAdapters?: WasmAdapters;
  onProgress?: (update: ProgressUpdate) => void;
  isCancelled?: () => boolean;
}

function throwIfCancelled(isCancelled?: () => boolean): void {
  if (isCancelled?.()) {
    const err = new Error('Procesamiento cancelado por el usuario.');
    err.name = 'AbortError';
    throw err;
  }
}

async function decodeWithFallback(
  fileBuffer: ArrayBuffer,
  fileType: string,
  preferOffscreen: boolean,
  wasmAdapters?: WasmAdapters,
): Promise<DecodedSource> {
  const inputBlob = new Blob([new Uint8Array(fileBuffer)], { type: fileType || 'image/jpeg' });
  try {
    return await decodeImageBlob(inputBlob);
  } catch (nativeErr) {
    if (fileType === 'image/avif' && wasmAdapters) {
      const imageData = await wasmAdapters.decodeAvifWasm(fileBuffer.slice(0));
      const canvas = frameFromImageData(imageData, preferOffscreen);
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(canvas as ImageBitmapSource);
        return {
          drawable: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          close: () => bitmap.close(),
        };
      }
    }
    throw nativeErr instanceof Error
      ? nativeErr
      : new Error('No se pudo leer la imagen. Comprueba que el archivo no esté dañado.');
  }
}

export function selectEngineForConfig(
  config: ProcessingConfig,
  hasWasmAdapters = true,
): EngineUsed {
  if (config.format === 'image/avif' && hasWasmAdapters) {
    return 'wasm-avif';
  }
  if (config.format === 'image/webp' && config.mode === 'wasm-hq' && hasWasmAdapters) {
    return 'wasm-webp';
  }
  if (config.format === 'image/png' && config.oxipngEnabled && hasWasmAdapters) {
    return 'wasm-oxipng';
  }
  return 'canvas';
}

async function encodeSingleFrame(
  frame: RenderedFrame,
  config: ProcessingConfig,
  quality: number,
  engineUsed: EngineUsed,
  wasmAdapters?: WasmAdapters,
): Promise<Blob> {
  if (engineUsed === 'wasm-avif' && wasmAdapters) {
    const imageData = extractImageData(frame);
    return await wasmAdapters.encodeAvifWasm(imageData, quality, config.mode);
  }
  if (engineUsed === 'wasm-webp' && wasmAdapters) {
    const imageData = extractImageData(frame);
    return await wasmAdapters.encodeWebpWasm(imageData, quality);
  }
  if (engineUsed === 'wasm-oxipng' && wasmAdapters) {
    const rawPng = await encodeWithCanvas(frame.canvas, 'image/png', 100);
    const level = config.mode === 'wasm-hq' ? 3 : 2;
    return await wasmAdapters.optimizePngOxipng(rawPng, level);
  }

  const canvasFormat = config.format === 'image/avif' ? 'image/webp' : config.format;
  return await encodeWithCanvas(frame.canvas, canvasFormat, quality);
}

async function encodeWithTargetSize(
  frame: RenderedFrame,
  config: ProcessingConfig,
  engineUsed: EngineUsed,
  exifSegment: Uint8Array | null,
  wasmAdapters?: WasmAdapters,
  isCancelled?: () => boolean,
): Promise<{ blob: Blob; qualityUsed: number }> {
  const applyExif = async (blob: Blob): Promise<Blob> => {
    if (exifSegment && config.format === 'image/jpeg') {
      return await injectJpegExifSegment(blob, exifSegment);
    }
    return blob;
  };

  const targetBytes =
    config.targetSizeKB && config.targetSizeKB > 0 && config.format !== 'image/png'
      ? Math.round(config.targetSizeKB * 1024)
      : null;

  if (!targetBytes) {
    const rawBlob = await encodeSingleFrame(
      frame,
      config,
      config.quality,
      engineUsed,
      wasmAdapters,
    );
    return {
      blob: await applyExif(rawBlob),
      qualityUsed: config.format === 'image/png' ? 100 : config.quality,
    };
  }

  // Búsqueda binaria de calidad (máx. 6 intentos) para acercarse al peso objetivo
  let low = 10;
  let high = Math.max(15, config.quality);
  let bestUnder: { blob: Blob; qualityUsed: number } | null = null;
  let smallestSeen: { blob: Blob; qualityUsed: number } | null = null;

  // Primer intento en el máximo permitido por el slider actual
  const initialBlob = await applyExif(
    await encodeSingleFrame(frame, config, high, engineUsed, wasmAdapters),
  );
  if (initialBlob.size <= targetBytes) {
    return { blob: initialBlob, qualityUsed: high };
  }
  smallestSeen = { blob: initialBlob, qualityUsed: high };

  for (let i = 0; i < 6; i += 1) {
    throwIfCancelled(isCancelled);
    const mid = Math.round((low + high) / 2);
    if (mid <= low || mid >= high) break;

    const candidate = await applyExif(
      await encodeSingleFrame(frame, config, mid, engineUsed, wasmAdapters),
    );

    if (!smallestSeen || candidate.size < smallestSeen.blob.size) {
      smallestSeen = { blob: candidate, qualityUsed: mid };
    }

    if (candidate.size <= targetBytes) {
      bestUnder = { blob: candidate, qualityUsed: mid };
      low = mid;
    } else {
      high = mid;
    }
  }

  if (bestUnder) return bestUnder;
  return smallestSeen!;
}

export async function processImageBuffer(
  options: ProcessImageOptions,
): Promise<ProcessingResult> {
  const startedAt = performance.now();
  const {
    fileName,
    fileBuffer,
    fileType,
    config,
    meta,
    preferOffscreen,
    usedMainThreadFallback = false,
    wasmAdapters,
    onProgress,
    isCancelled,
  } = options;

  const originalSize = fileBuffer.byteLength;
  const effectiveFormat =
    config.format === 'image/avif' && !wasmAdapters ? 'image/webp' : config.format;
  const effectiveConfig: ProcessingConfig =
    effectiveFormat === config.format ? config : { ...config, format: effectiveFormat };
  const engineUsed = selectEngineForConfig(effectiveConfig, Boolean(wasmAdapters));

  // Extraer EXIF solo si el usuario pide conservarlo y origen/destino son JPEG
  const shouldKeepExif =
    effectiveConfig.preserveExif &&
    fileType === 'image/jpeg' &&
    effectiveConfig.format === 'image/jpeg';
  const exifSegment = shouldKeepExif ? extractJpegExifSegment(fileBuffer) : null;

  onProgress?.({ progress: 10, stageLabel: 'Decodificando imagen...' });
  throwIfCancelled(isCancelled);

  const decoded = await decodeWithFallback(fileBuffer, fileType, preferOffscreen, wasmAdapters);

  try {
    // Determinar si se exportan variantes responsive (srcset)
    const widthList =
      effectiveConfig.responsiveWidths.length > 0
        ? Array.from(new Set(effectiveConfig.responsiveWidths)).sort((a, b) => a - b)
        : [];

    const variants: OutputVariant[] = [];

    if (widthList.length > 0) {
      for (let i = 0; i < widthList.length; i += 1) {
        const w = widthList[i];
        throwIfCancelled(isCancelled);
        const stepPct = Math.round(18 + (i / widthList.length) * 76);
        onProgress?.({
          progress: stepPct,
          stageLabel: `Generando variante ${w} px (${i + 1}/${widthList.length})...`,
        });

        const frame = renderImagePipeline(
          decoded,
          effectiveConfig,
          preferOffscreen,
          meta.focalPoint,
          w,
        );

        const encoded = await encodeWithTargetSize(
          frame,
          effectiveConfig,
          engineUsed,
          exifSegment,
          wasmAdapters,
          isCancelled,
        );

        const hasWidthToken = /\{ancho\}/i.test(effectiveConfig.filenameTemplate);
        const variantTemplate = hasWidthToken
          ? effectiveConfig.filenameTemplate
          : `${effectiveConfig.filenameTemplate}-{ancho}w`;

        const outName = buildOutputFilename(fileName, {
          template: variantTemplate,
          suffix: effectiveConfig.filenameSuffix,
          format: effectiveConfig.format,
          width: frame.outputDimensions.width,
          height: frame.outputDimensions.height,
          orderIndex: meta.orderIndex,
          customBaseName: meta.customBaseName,
        });

        variants.push({
          blob: encoded.blob,
          outputName: outName,
          relativePath: mergeRelativePath(meta.relativePath, outName),
          mimeType: effectiveConfig.format,
          width: frame.outputDimensions.width,
          height: frame.outputDimensions.height,
          outputSize: encoded.blob.size,
          savingsPercent: formatSavingsPercent(originalSize, encoded.blob.size),
          qualityUsed: encoded.qualityUsed,
        });
      }

      onProgress?.({ progress: 100, stageLabel: 'Completado' });

      const primary = variants[variants.length - 1];
      return {
        blob: primary.blob,
        outputName: primary.outputName,
        relativePath: primary.relativePath,
        mimeType: primary.mimeType,
        originalSize,
        outputSize: primary.outputSize,
        originalDimensions: { width: decoded.width, height: decoded.height },
        outputDimensions: { width: primary.width, height: primary.height },
        savingsPercent: primary.savingsPercent,
        engineUsed,
        durationMs: Math.round(performance.now() - startedAt),
        qualityUsed: primary.qualityUsed,
        exifPreserved: Boolean(exifSegment),
        usedMainThreadFallback,
        variants,
      };
    }

    // Exportación estándar (1 salida)
    onProgress?.({ progress: 35, stageLabel: 'Recortando y redimensionando...' });
    throwIfCancelled(isCancelled);

    const frame = renderImagePipeline(
      decoded,
      effectiveConfig,
      preferOffscreen,
      meta.focalPoint,
    );

    const stageLabel = effectiveConfig.targetSizeKB
      ? `Ajustando a máx. ${effectiveConfig.targetSizeKB} KB...`
      : engineUsed === 'wasm-avif'
        ? 'Codificando AVIF (WebAssembly)...'
        : engineUsed === 'wasm-webp'
          ? 'Codificando WebP alta calidad (Wasm)...'
          : engineUsed === 'wasm-oxipng'
            ? 'Optimizando PNG (Oxipng Wasm)...'
            : 'Codificando con Canvas...';

    onProgress?.({ progress: 65, stageLabel });
    throwIfCancelled(isCancelled);

    const encoded = await encodeWithTargetSize(
      frame,
      effectiveConfig,
      engineUsed,
      exifSegment,
      wasmAdapters,
      isCancelled,
    );

    throwIfCancelled(isCancelled);
    onProgress?.({ progress: 100, stageLabel: 'Completado' });

    const outputName = buildOutputFilename(fileName, {
      template: effectiveConfig.filenameTemplate,
      suffix: effectiveConfig.filenameSuffix,
      format: effectiveConfig.format,
      width: frame.outputDimensions.width,
      height: frame.outputDimensions.height,
      orderIndex: meta.orderIndex,
      customBaseName: meta.customBaseName,
    });

    const relativePath = mergeRelativePath(meta.relativePath, outputName);
    const outputSize = encoded.blob.size;

    return {
      blob: encoded.blob,
      outputName,
      relativePath,
      mimeType: effectiveConfig.format,
      originalSize,
      outputSize,
      originalDimensions: frame.originalDimensions,
      outputDimensions: frame.outputDimensions,
      savingsPercent: formatSavingsPercent(originalSize, outputSize),
      engineUsed,
      durationMs: Math.round(performance.now() - startedAt),
      qualityUsed: encoded.qualityUsed,
      exifPreserved: Boolean(exifSegment),
      usedMainThreadFallback,
      variants: [
        {
          blob: encoded.blob,
          outputName,
          relativePath,
          mimeType: effectiveConfig.format,
          width: frame.outputDimensions.width,
          height: frame.outputDimensions.height,
          outputSize,
          savingsPercent: formatSavingsPercent(originalSize, outputSize),
          qualityUsed: encoded.qualityUsed,
        },
      ],
    };
  } finally {
    decoded.close();
  }
}
