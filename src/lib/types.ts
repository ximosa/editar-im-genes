export type OutputFormat = 'image/webp' | 'image/jpeg' | 'image/png' | 'image/avif';

export type CompressionMode = 'auto' | 'wasm-hq';

export type AspectRatioOption = 'original' | '1:1' | '4:3' | '16:9' | '9:16';

export type WatermarkPosition =
  | 'center'
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right';

export type JobStatus = 'pending' | 'processing' | 'done' | 'error' | 'cancelled';

export type EngineUsed = 'canvas' | 'wasm-avif' | 'wasm-webp' | 'wasm-oxipng';

export interface FocalPoint {
  /** Coordenada horizontal normalizada de 0 (izquierda) a 1 (derecha) */
  x: number;
  /** Coordenada vertical normalizada de 0 (arriba) a 1 (abajo) */
  y: number;
}

export interface WatermarkConfig {
  enabled: boolean;
  text: string;
  position: WatermarkPosition;
  /** Porcentaje relativo al lado menor de la imagen resultante (2 - 18) */
  relativeSize: number;
  /** Opacidad de 10 a 100 */
  opacity: number;
}

export interface ProcessingConfig {
  format: OutputFormat;
  /** Calidad entre 1 y 100 */
  quality: number;
  mode: CompressionMode;
  maxWidth: number | null;
  maxHeight: number | null;
  noUpscale: boolean;
  aspectRatio: AspectRatioOption;
  watermark: WatermarkConfig;
  filenameSuffix: string;
  /** Plantilla de nombre sin extensión: {nombre}, {ancho}, {alto}, {n}, {formato}, {sufijo} */
  filenameTemplate: string;
  /** Peso objetivo en KB (si > 0, ajusta calidad automáticamente por búsqueda binaria) */
  targetSizeKB: number | null;
  /** Conservar metadatos EXIF en JPEG (desactivado por defecto para mayor privacidad) */
  preserveExif: boolean;
  /** Optimizar PNG sin pérdida usando Oxipng WebAssembly */
  oxipngEnabled: boolean;
  /** Lista de anchos adicionales para generar variantes responsive / srcset */
  responsiveWidths: number[];
  concurrency: number;
}

export interface JobOverrides {
  format?: OutputFormat;
  quality?: number;
  aspectRatio?: AspectRatioOption;
  maxWidth?: number | null;
  maxHeight?: number | null;
  targetSizeKB?: number | null;
  customBaseName?: string;
}

export interface PresetDefinition {
  id: string;
  label: string;
  description: string;
  config: Partial<ProcessingConfig>;
  isCustom?: boolean;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface OutputVariant {
  blob: Blob;
  outputName: string;
  relativePath: string;
  mimeType: OutputFormat;
  width: number;
  height: number;
  outputSize: number;
  savingsPercent: number;
  qualityUsed: number;
}

export interface SerializedOutputVariant {
  buffer: ArrayBuffer;
  outputName: string;
  relativePath: string;
  mimeType: OutputFormat;
  width: number;
  height: number;
  outputSize: number;
  savingsPercent: number;
  qualityUsed: number;
}

export interface ProcessingResult {
  blob: Blob;
  outputName: string;
  relativePath: string;
  mimeType: OutputFormat;
  originalSize: number;
  outputSize: number;
  originalDimensions: ImageDimensions;
  outputDimensions: ImageDimensions;
  savingsPercent: number;
  engineUsed: EngineUsed;
  durationMs: number;
  qualityUsed: number;
  exifPreserved: boolean;
  usedMainThreadFallback: boolean;
  variants: OutputVariant[];
}

export interface ImageJob {
  id: string;
  file: File;
  name: string;
  /** Ruta relativa (conserva estructura de carpetas al arrastrar directorios) */
  relativePath: string;
  type: string;
  orderIndex: number;
  originalSize: number;
  originalDimensions: ImageDimensions | null;
  focalPoint: FocalPoint;
  overrides: JobOverrides | null;
  previewUrl: string;
  outputUrl: string | null;
  status: JobStatus;
  progress: number;
  stageLabel: string;
  result: ProcessingResult | null;
  error: string | null;
}

export interface ProgressUpdate {
  progress: number;
  stageLabel: string;
}

export interface JobExecutionMeta {
  relativePath: string;
  orderIndex: number;
  focalPoint: FocalPoint;
  customBaseName?: string;
}

export interface WorkerRequestMessage {
  type: 'process';
  jobId: string;
  fileName: string;
  fileBuffer: ArrayBuffer;
  fileType: string;
  config: ProcessingConfig;
  meta: JobExecutionMeta;
}

export interface WorkerCancelMessage {
  type: 'cancel';
  jobId?: string;
}

export interface WorkerProbeMessage {
  type: 'probe';
}

export type WorkerIncomingMessage =
  | WorkerRequestMessage
  | WorkerCancelMessage
  | WorkerProbeMessage;

export interface WorkerCapabilitiesMessage {
  type: 'capabilities';
  offscreenCanvas: boolean;
}

export interface WorkerProgressMessage {
  type: 'progress';
  jobId: string;
  progress: number;
  stageLabel: string;
}

export interface WorkerDoneMessage {
  type: 'done';
  jobId: string;
  resultBuffer: ArrayBuffer;
  mimeType: OutputFormat;
  outputName: string;
  relativePath: string;
  originalSize: number;
  outputSize: number;
  originalDimensions: ImageDimensions;
  outputDimensions: ImageDimensions;
  savingsPercent: number;
  engineUsed: EngineUsed;
  durationMs: number;
  qualityUsed: number;
  exifPreserved: boolean;
  variants: SerializedOutputVariant[];
}

export interface WorkerErrorMessage {
  type: 'error';
  jobId: string;
  error: string;
  cancelled?: boolean;
}

export type WorkerOutgoingMessage =
  | WorkerCapabilitiesMessage
  | WorkerProgressMessage
  | WorkerDoneMessage
  | WorkerErrorMessage;

export const ACCEPTED_INPUT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/avif',
] as const;

export const DEFAULT_FOCAL_POINT: FocalPoint = { x: 0.5, y: 0.5 };

export const DEFAULT_CONFIG: ProcessingConfig = {
  format: 'image/webp',
  quality: 80,
  mode: 'auto',
  maxWidth: 1600,
  maxHeight: null,
  noUpscale: true,
  aspectRatio: 'original',
  watermark: {
    enabled: false,
    text: '© Webgae-Img',
    position: 'bottom-right',
    relativeSize: 5,
    opacity: 65,
  },
  filenameSuffix: '-min',
  filenameTemplate: '{nombre}{sufijo}',
  targetSizeKB: null,
  preserveExif: false,
  oxipngEnabled: true,
  responsiveWidths: [],
  concurrency: 1,
};

export const PRESETS: PresetDefinition[] = [
  {
    id: 'web-blog',
    label: 'Web / Blog',
    description: 'WebP · máx. 1200 px · 80 %',
    config: {
      format: 'image/webp',
      quality: 80,
      mode: 'auto',
      maxWidth: 1200,
      maxHeight: null,
      noUpscale: true,
      aspectRatio: 'original',
      targetSizeKB: null,
      filenameSuffix: '-web',
      filenameTemplate: '{nombre}{sufijo}',
    },
  },
  {
    id: 'thumbnail',
    label: 'Miniatura',
    description: 'WebP · máx. 800 px · 78 %',
    config: {
      format: 'image/webp',
      quality: 78,
      mode: 'auto',
      maxWidth: 800,
      maxHeight: 800,
      noUpscale: true,
      aspectRatio: 'original',
      targetSizeKB: null,
      filenameSuffix: '-thumb',
      filenameTemplate: '{nombre}{sufijo}',
    },
  },
  {
    id: 'max-savings-avif',
    label: 'Máximo ahorro (AVIF)',
    description: 'AVIF Wasm · máx. 1600 px · 62 %',
    config: {
      format: 'image/avif',
      quality: 62,
      mode: 'wasm-hq',
      maxWidth: 1600,
      maxHeight: null,
      noUpscale: true,
      aspectRatio: 'original',
      targetSizeKB: null,
      filenameSuffix: '-avif',
      filenameTemplate: '{nombre}{sufijo}',
    },
  },
];
