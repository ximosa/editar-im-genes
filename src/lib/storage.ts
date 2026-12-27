import { DEFAULT_CONFIG, type PresetDefinition, type ProcessingConfig } from './types';

const CONFIG_STORAGE_KEY = 'webgae-img:config:v1';
const PRESETS_STORAGE_KEY = 'webgae-img:presets:v1';

function isValidObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadSavedConfig(): ProcessingConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return cloneConfig(DEFAULT_CONFIG);
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidObject(parsed)) return cloneConfig(DEFAULT_CONFIG);

    const wm = isValidObject(parsed.watermark) ? parsed.watermark : {};
    const responsive = Array.isArray(parsed.responsiveWidths)
      ? parsed.responsiveWidths.filter(
          (w): w is number => typeof w === 'number' && Number.isFinite(w) && w >= 32 && w <= 8000,
        )
      : [];

    return {
      format:
        parsed.format === 'image/webp' ||
        parsed.format === 'image/jpeg' ||
        parsed.format === 'image/png' ||
        parsed.format === 'image/avif'
          ? parsed.format
          : DEFAULT_CONFIG.format,
      quality:
        typeof parsed.quality === 'number' && Number.isFinite(parsed.quality)
          ? Math.min(100, Math.max(1, Math.round(parsed.quality)))
          : DEFAULT_CONFIG.quality,
      mode: parsed.mode === 'auto' || parsed.mode === 'wasm-hq' ? parsed.mode : DEFAULT_CONFIG.mode,
      maxWidth:
        typeof parsed.maxWidth === 'number' && parsed.maxWidth > 0 ? Math.round(parsed.maxWidth) : null,
      maxHeight:
        typeof parsed.maxHeight === 'number' && parsed.maxHeight > 0
          ? Math.round(parsed.maxHeight)
          : null,
      noUpscale: typeof parsed.noUpscale === 'boolean' ? parsed.noUpscale : DEFAULT_CONFIG.noUpscale,
      aspectRatio:
        parsed.aspectRatio === 'original' ||
        parsed.aspectRatio === '1:1' ||
        parsed.aspectRatio === '4:3' ||
        parsed.aspectRatio === '16:9' ||
        parsed.aspectRatio === '9:16'
          ? parsed.aspectRatio
          : DEFAULT_CONFIG.aspectRatio,
      watermark: {
        enabled:
          typeof wm.enabled === 'boolean' ? wm.enabled : DEFAULT_CONFIG.watermark.enabled,
        text: typeof wm.text === 'string' ? wm.text.slice(0, 80) : DEFAULT_CONFIG.watermark.text,
        position:
          wm.position === 'center' ||
          wm.position === 'top-left' ||
          wm.position === 'top-right' ||
          wm.position === 'bottom-left' ||
          wm.position === 'bottom-right'
            ? wm.position
            : DEFAULT_CONFIG.watermark.position,
        relativeSize:
          typeof wm.relativeSize === 'number'
            ? Math.min(18, Math.max(2, Math.round(wm.relativeSize)))
            : DEFAULT_CONFIG.watermark.relativeSize,
        opacity:
          typeof wm.opacity === 'number'
            ? Math.min(100, Math.max(10, Math.round(wm.opacity)))
            : DEFAULT_CONFIG.watermark.opacity,
      },
      filenameSuffix:
        typeof parsed.filenameSuffix === 'string'
          ? parsed.filenameSuffix.slice(0, 24)
          : DEFAULT_CONFIG.filenameSuffix,
      filenameTemplate:
        typeof parsed.filenameTemplate === 'string' && parsed.filenameTemplate.trim()
          ? parsed.filenameTemplate.slice(0, 64)
          : DEFAULT_CONFIG.filenameTemplate,
      targetSizeKB:
        typeof parsed.targetSizeKB === 'number' && parsed.targetSizeKB > 0
          ? Math.round(parsed.targetSizeKB)
          : null,
      preserveExif:
        typeof parsed.preserveExif === 'boolean'
          ? parsed.preserveExif
          : DEFAULT_CONFIG.preserveExif,
      oxipngEnabled:
        typeof parsed.oxipngEnabled === 'boolean'
          ? parsed.oxipngEnabled
          : DEFAULT_CONFIG.oxipngEnabled,
      responsiveWidths: responsive,
      concurrency:
        typeof parsed.concurrency === 'number'
          ? Math.min(4, Math.max(1, Math.round(parsed.concurrency)))
          : DEFAULT_CONFIG.concurrency,
    };
  } catch {
    return cloneConfig(DEFAULT_CONFIG);
  }
}

export function saveConfig(config: ProcessingConfig): void {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Modo privado o cuota llena: ignorar sin interrumpir
  }
}

export function loadCustomPresets(): PresetDefinition[] {
  try {
    const raw = localStorage.getItem(PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is PresetDefinition =>
          isValidObject(item) &&
          typeof item.id === 'string' &&
          typeof item.label === 'string' &&
          typeof item.description === 'string' &&
          isValidObject(item.config),
      )
      .map((item) => ({ ...item, isCustom: true }));
  } catch {
    return [];
  }
}

export function saveCustomPresets(presets: PresetDefinition[]): void {
  try {
    localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(presets));
  } catch {
    // Ignorar errores de cuota
  }
}

export function cloneConfig(cfg: ProcessingConfig): ProcessingConfig {
  return {
    ...cfg,
    watermark: { ...cfg.watermark },
    responsiveWidths: [...cfg.responsiveWidths],
  };
}
