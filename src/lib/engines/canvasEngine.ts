import {
  DEFAULT_FOCAL_POINT,
  type FocalPoint,
  type ImageDimensions,
  type OutputFormat,
  type ProcessingConfig,
  type WatermarkConfig,
} from '../types';
import { computeGeometryPlan } from '../utils';

export type WorkingCanvas = OffscreenCanvas | HTMLCanvasElement;
export type WorkingContext2D =
  | OffscreenCanvasRenderingContext2D
  | CanvasRenderingContext2D;

export interface DecodedSource {
  drawable: ImageBitmap | HTMLImageElement;
  width: number;
  height: number;
  close: () => void;
}

export interface RenderedFrame {
  canvas: WorkingCanvas;
  ctx: WorkingContext2D;
  originalDimensions: ImageDimensions;
  outputDimensions: ImageDimensions;
}

export function supportsOffscreenCanvas(): boolean {
  return (
    typeof OffscreenCanvas !== 'undefined' &&
    typeof OffscreenCanvas.prototype.getContext === 'function' &&
    typeof OffscreenCanvas.prototype.convertToBlob === 'function'
  );
}

function createCanvas(width: number, height: number, preferOffscreen: boolean): WorkingCanvas {
  if (preferOffscreen && supportsOffscreenCanvas()) {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const el = document.createElement('canvas');
    el.width = width;
    el.height = height;
    return el;
  }
  throw new Error('Este navegador no dispone de Canvas compatible para procesar imágenes.');
}

function get2DContext(canvas: WorkingCanvas): WorkingContext2D {
  // Intentar forzar espacio de color sRGB para coherencia desde Display P3
  let ctx: WorkingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d', {
      alpha: true,
      willReadFrequently: false,
      colorSpace: 'srgb',
    } as CanvasRenderingContext2DSettings) as WorkingContext2D | null;
  } catch {
    ctx = canvas.getContext('2d', { alpha: true }) as WorkingContext2D | null;
  }

  if (!ctx) {
    throw new Error('No se pudo inicializar el contexto gráfico 2D.');
  }
  return ctx;
}

export async function decodeImageBlob(blob: Blob): Promise<DecodedSource> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, {
        imageOrientation: 'from-image',
      });
      return {
        drawable: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch {
      // Continuar con fallback HTMLImageElement en hilo principal
    }
  }

  if (typeof document !== 'undefined' && typeof Image !== 'undefined') {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.decoding = 'async';
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('No se pudo decodificar el archivo de imagen.'));
        el.src = url;
      });
      return {
        drawable: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        close: () => {
          img.src = '';
        },
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  throw new Error('El formato de entrada no es compatible con el decodificador nativo.');
}

export function drawWatermark(
  ctx: WorkingContext2D,
  width: number,
  height: number,
  watermark: WatermarkConfig,
): void {
  const text = watermark.text.trim();
  if (!watermark.enabled || !text) return;

  const minSide = Math.min(width, height);
  const fontSize = Math.max(12, Math.round((minSide * watermark.relativeSize) / 100));
  const padding = Math.max(12, Math.round(minSide * 0.04));
  const opacity = Math.min(1, Math.max(0.05, watermark.opacity / 100));

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.font = `600 ${fontSize}px "Plus Jakarta Sans", system-ui, -apple-system, sans-serif`;

  let x = width / 2;
  let y = height / 2;

  switch (watermark.position) {
    case 'top-left':
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      x = padding;
      y = padding;
      break;
    case 'top-right':
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      x = width - padding;
      y = padding;
      break;
    case 'bottom-left':
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      x = padding;
      y = height - padding;
      break;
    case 'bottom-right':
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      x = width - padding;
      y = height - padding;
      break;
    case 'center':
    default:
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      x = width / 2;
      y = height / 2;
      break;
  }

  ctx.shadowColor = 'rgba(15, 23, 42, 0.55)';
  ctx.shadowBlur = Math.max(3, Math.round(fontSize * 0.22));
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = Math.max(1, Math.round(fontSize * 0.06));
  ctx.lineWidth = Math.max(1, Math.round(fontSize * 0.06));
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.4)';
  ctx.fillStyle = '#FFFFFF';

  ctx.strokeText(text, x, y);
  ctx.fillText(text, x, y);
  ctx.restore();
}

export function renderImagePipeline(
  source: DecodedSource,
  config: ProcessingConfig,
  preferOffscreen = true,
  focalPoint: FocalPoint = DEFAULT_FOCAL_POINT,
  overrideMaxWidth?: number | null,
): RenderedFrame {
  const maxWidth = overrideMaxWidth !== undefined ? overrideMaxWidth : config.maxWidth;
  const maxHeight = overrideMaxWidth !== undefined ? null : config.maxHeight;

  const plan = computeGeometryPlan(
    source.width,
    source.height,
    config.aspectRatio,
    maxWidth,
    maxHeight,
    config.noUpscale,
    focalPoint,
  );

  const canvas = createCanvas(plan.output.width, plan.output.height, preferOffscreen);
  const ctx = get2DContext(canvas);

  if (config.format === 'image/jpeg') {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, plan.output.width, plan.output.height);
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  ctx.drawImage(
    source.drawable,
    plan.crop.sx,
    plan.crop.sy,
    plan.crop.sw,
    plan.crop.sh,
    0,
    0,
    plan.output.width,
    plan.output.height,
  );

  drawWatermark(ctx, plan.output.width, plan.output.height, config.watermark);

  return {
    canvas,
    ctx,
    originalDimensions: { width: source.width, height: source.height },
    outputDimensions: plan.output,
  };
}

export function extractImageData(frame: RenderedFrame): ImageData {
  return frame.ctx.getImageData(0, 0, frame.outputDimensions.width, frame.outputDimensions.height);
}

export async function encodeWithCanvas(
  canvas: WorkingCanvas,
  format: Exclude<OutputFormat, 'image/avif'>,
  qualityPercent: number,
): Promise<Blob> {
  const normalizedQuality = Math.min(1, Math.max(0.01, qualityPercent / 100));

  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    return await canvas.convertToBlob({
      type: format,
      quality: format === 'image/png' ? undefined : normalizedQuality,
    });
  }

  if (typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement) {
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Error al codificar la imagen con Canvas.'));
        },
        format,
        format === 'image/png' ? undefined : normalizedQuality,
      );
    });
  }

  throw new Error('Tipo de lienzo no compatible para exportación.');
}

export function frameFromImageData(
  imageData: ImageData,
  preferOffscreen = true,
): WorkingCanvas {
  const canvas = createCanvas(imageData.width, imageData.height, preferOffscreen);
  const ctx = get2DContext(canvas);
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}
