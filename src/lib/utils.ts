import {
  ACCEPTED_INPUT_TYPES,
  DEFAULT_FOCAL_POINT,
  type AspectRatioOption,
  type EngineUsed,
  type FocalPoint,
  type ImageDimensions,
  type ImageJob,
  type OutputFormat,
  type OutputVariant,
  type ProcessingConfig,
} from './types';

export interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface GeometryPlan {
  crop: CropRect;
  output: ImageDimensions;
}

const FORMAT_EXTENSIONS: Record<OutputFormat, string> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/avif': 'avif',
};

const FORMAT_LABELS: Record<OutputFormat, string> = {
  'image/webp': 'WebP',
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
  'image/avif': 'AVIF',
};

const ENGINE_LABELS: Record<EngineUsed, string> = {
  canvas: 'Canvas nativo',
  'wasm-avif': 'Wasm AVIF',
  'wasm-webp': 'Wasm WebP',
  'wasm-oxipng': 'Wasm Oxipng',
};

const RATIO_VALUES: Record<Exclude<AspectRatioOption, 'original'>, number> = {
  '1:1': 1,
  '4:3': 4 / 3,
  '16:9': 16 / 9,
  '9:16': 9 / 16,
};

export function isSupportedImageFile(file: File): boolean {
  if ((ACCEPTED_INPUT_TYPES as readonly string[]).includes(file.type)) {
    return true;
  }
  const lower = file.name.toLowerCase();
  return (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.avif')
  );
}

export function inferInputMimeType(file: File): string {
  if (file.type) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.avif')) return 'image/avif';
  return 'image/jpeg';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toLocaleString('es-ES', { maximumFractionDigits: kb < 10 ? 1 : 0 })} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toLocaleString('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 2 })} MB`;
}

export function formatSavingsPercent(originalSize: number, outputSize: number): number {
  if (originalSize <= 0) return 0;
  return Math.round(((originalSize - outputSize) / originalSize) * 100);
}

export function formatSavingsLabel(savingsPercent: number): string {
  if (savingsPercent > 0) return `-${savingsPercent} %`;
  if (savingsPercent < 0) return `+${Math.abs(savingsPercent)} %`;
  return '0 %';
}

export function getFormatExtension(format: OutputFormat): string {
  return FORMAT_EXTENSIONS[format];
}

export function getFormatLabel(format: OutputFormat): string {
  return FORMAT_LABELS[format];
}

export function getEngineLabel(engine: EngineUsed): string {
  return ENGINE_LABELS[engine];
}

export function sanitizeFilenameSegment(value: string): string {
  return value
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  return lastDot > 0 ? filename.slice(0, lastDot) : filename;
}

export function buildOutputFilename(
  originalName: string,
  options: {
    template?: string;
    suffix?: string;
    format: OutputFormat;
    width?: number;
    height?: number;
    orderIndex?: number;
    customBaseName?: string;
  },
): string {
  const ext = getFormatExtension(options.format);
  const rawBase = options.customBaseName?.trim() || stripExtension(originalName);
  const baseName = sanitizeFilenameSegment(rawBase) || 'imagen';
  const cleanSuffix = sanitizeFilenameSegment(options.suffix ?? '');
  const seq = String(Math.max(1, options.orderIndex ?? 1)).padStart(3, '0');
  const template = (options.template ?? '{nombre}{sufijo}').trim() || '{nombre}{sufijo}';

  const rendered = template
    .replace(/\{nombre\}/gi, baseName)
    .replace(/\{sufijo\}/gi, cleanSuffix)
    .replace(/\{ancho\}/gi, options.width ? String(options.width) : '')
    .replace(/\{alto\}/gi, options.height ? String(options.height) : '')
    .replace(/\{n\}/gi, seq)
    .replace(/\{formato\}/gi, ext);

  const safe = sanitizeFilenameSegment(rendered).replace(/^\.+/, '') || `${baseName}${cleanSuffix}`;
  return `${safe}.${ext}`;
}

export function mergeRelativePath(originalRelativePath: string, outputName: string): string {
  const normalized = originalRelativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash === -1) return outputName;
  const folder = normalized.slice(0, lastSlash);
  return `${folder}/${outputName}`;
}

export function parseResponsiveWidths(input: string): number[] {
  if (!input.trim()) return [];
  const parts = input.split(/[\s,;]+/);
  const unique = new Set<number>();
  for (const part of parts) {
    const num = Number.parseInt(part, 10);
    if (Number.isFinite(num) && num >= 32 && num <= 8000) {
      unique.add(num);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

export function resolveEffectiveConfig(
  globalConfig: ProcessingConfig,
  job: Pick<ImageJob, 'overrides'>,
): ProcessingConfig {
  if (!job.overrides) {
    return { ...globalConfig, watermark: { ...globalConfig.watermark } };
  }
  return {
    ...globalConfig,
    watermark: { ...globalConfig.watermark },
    format: job.overrides.format ?? globalConfig.format,
    quality: job.overrides.quality ?? globalConfig.quality,
    aspectRatio: job.overrides.aspectRatio ?? globalConfig.aspectRatio,
    maxWidth:
      job.overrides.maxWidth !== undefined ? job.overrides.maxWidth : globalConfig.maxWidth,
    maxHeight:
      job.overrides.maxHeight !== undefined ? job.overrides.maxHeight : globalConfig.maxHeight,
    targetSizeKB:
      job.overrides.targetSizeKB !== undefined
        ? job.overrides.targetSizeKB
        : globalConfig.targetSizeKB,
  };
}

export function clampFocalPoint(point: FocalPoint): FocalPoint {
  return {
    x: Math.min(1, Math.max(0, Number.isFinite(point.x) ? point.x : 0.5)),
    y: Math.min(1, Math.max(0, Number.isFinite(point.y) ? point.y : 0.5)),
  };
}

export function computeGeometryPlan(
  sourceWidth: number,
  sourceHeight: number,
  aspectRatio: AspectRatioOption,
  maxWidth: number | null,
  maxHeight: number | null,
  noUpscale: boolean,
  focalPoint: FocalPoint = DEFAULT_FOCAL_POINT,
): GeometryPlan {
  // 1. Recorte tipo "cover" respetando el punto focal manual (0..1)
  const fp = clampFocalPoint(focalPoint);
  let sx = 0;
  let sy = 0;
  let sw = sourceWidth;
  let sh = sourceHeight;

  if (aspectRatio !== 'original') {
    const targetRatio = RATIO_VALUES[aspectRatio];
    const sourceRatio = sourceWidth / sourceHeight;

    if (sourceRatio > targetRatio) {
      sw = Math.max(1, Math.round(sourceHeight * targetRatio));
      const maxSx = Math.max(0, sourceWidth - sw);
      sx = Math.round(maxSx * fp.x);
    } else if (sourceRatio < targetRatio) {
      sh = Math.max(1, Math.round(sourceWidth / targetRatio));
      const maxSy = Math.max(0, sourceHeight - sh);
      sy = Math.round(maxSy * fp.y);
    }
  }

  // 2. Redimensionado proporcional respetando límites máximos
  let targetW = sw;
  let targetH = sh;

  const limitW = maxWidth && maxWidth > 0 ? maxWidth : null;
  const limitH = maxHeight && maxHeight > 0 ? maxHeight : null;

  if (limitW || limitH) {
    const scaleW = limitW ? limitW / sw : Number.POSITIVE_INFINITY;
    const scaleH = limitH ? limitH / sh : Number.POSITIVE_INFINITY;
    let scale = Math.min(scaleW, scaleH);

    if (noUpscale && scale > 1) {
      scale = 1;
    }

    targetW = Math.max(1, Math.round(sw * scale));
    targetH = Math.max(1, Math.round(sh * scale));
  }

  return {
    crop: { sx, sy, sw, sh },
    output: { width: targetW, height: targetH },
  };
}

export function buildSrcsetSnippet(variants: OutputVariant[], altText: string): string {
  if (variants.length === 0) return '';
  const sorted = [...variants].sort((a, b) => a.width - b.width);
  const largest = sorted[sorted.length - 1];
  const srcset = sorted.map((v) => `${v.relativePath} ${v.width}w`).join(',\n    ');
  const safeAlt = altText.replace(/"/g, '&quot;');

  return `<picture>
  <source
    type="${largest.mimeType}"
    srcset="
    ${srcset}"
    sizes="(max-width: ${largest.width}px) 100vw, ${largest.width}px"
  />
  <img
    src="${largest.relativePath}"
    alt="${safeAlt}"
    width="${largest.width}"
    height="${largest.height}"
    loading="lazy"
    decoding="async"
  />
</picture>`;
}

export function generateJobId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `img-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
