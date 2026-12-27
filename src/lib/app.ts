import { drawWatermark } from './engines/canvasEngine';
import {
  DEFAULT_FOCAL_POINT,
  PRESETS,
  type AspectRatioOption,
  type CompressionMode,
  type ImageDimensions,
  type ImageJob,
  type JobOverrides,
  type OutputFormat,
  type PresetDefinition,
  type ProcessingConfig,
  type WatermarkPosition,
} from './types';
import {
  cloneConfig,
  loadCustomPresets,
  loadSavedConfig,
  saveConfig,
  saveCustomPresets,
} from './storage';
import {
  buildOutputFilename,
  buildSrcsetSnippet,
  clampFocalPoint,
  computeGeometryPlan,
  escapeHtml,
  formatBytes,
  formatSavingsLabel,
  generateJobId,
  getEngineLabel,
  getFormatLabel,
  inferInputMimeType,
  isSupportedImageFile,
  parseResponsiveWidths,
  resolveEffectiveConfig,
  triggerBlobDownload,
} from './utils';
import { ImageWorkerPool } from './workerPool';
import {
  buildZipBlob,
  saveJobsToDirectory,
  supportsDirectorySave,
} from './zipExporter';

interface DroppedFileEntry {
  file: File;
  relativePath: string;
}

interface WebkitEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: WebkitEntry[]) => void, err?: (e: unknown) => void) => void;
  };
}

function readImageDimensions(url: string): Promise<ImageDimensions | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      resolve({
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
      });
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function readDirectoryEntriesRecursive(
  entry: WebkitEntry,
  prefix = '',
): Promise<DroppedFileEntry[]> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File | null>((resolve) => {
      entry.file!(
        (f) => resolve(f),
        () => resolve(null),
      );
    });
    if (!file) return [];
    const relativePath = prefix ? `${prefix}/${file.name}` : file.name;
    return [{ file, relativePath }];
  }

  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    const collected: WebkitEntry[] = [];

    // readEntries puede devolver lotes parciales de hasta 100 entradas
    while (true) {
      const batch = await new Promise<WebkitEntry[]>((resolve) => {
        reader.readEntries(
          (entries) => resolve(entries),
          () => resolve([]),
        );
      });
      if (batch.length === 0) break;
      collected.push(...batch);
    }

    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const nested: DroppedFileEntry[] = [];
    for (const child of collected) {
      const items = await readDirectoryEntriesRecursive(child, nextPrefix);
      nested.push(...items);
    }
    return nested;
  }

  return [];
}

async function extractDroppedFiles(dataTransfer: DataTransfer): Promise<DroppedFileEntry[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries = items
    .map((item) => {
      if (typeof item.webkitGetAsEntry === 'function') {
        return item.webkitGetAsEntry() as unknown as WebkitEntry | null;
      }
      return null;
    })
    .filter((entry): entry is WebkitEntry => entry !== null);

  if (entries.length > 0 && entries.some((e) => e.isDirectory)) {
    const results: DroppedFileEntry[] = [];
    for (const entry of entries) {
      const found = await readDirectoryEntriesRecursive(entry);
      results.push(...found);
    }
    return results;
  }

  return Array.from(dataTransfer.files).map((file) => ({
    file,
    relativePath: file.name,
  }));
}

export function initApp(): void {
  let config: ProcessingConfig = loadSavedConfig();
  let customPresets: PresetDefinition[] = loadCustomPresets();
  let jobs: ImageJob[] = [];
  let nextOrderIndex = 1;
  let isProcessing = false;
  let activePresetId: string | null = null;
  let activePreviewJobId: string | null = null;
  let activeOverrideJobId: string | null = null;
  let previewMode: 'split' | 'original' | 'processed' = 'split';
  let previewViewType: 'compare' | 'live' = 'compare';
  let splitPercent = 50;
  let isDraggingDivider = false;
  let isDraggingFocal = false;
  let livePreviewImage: HTMLImageElement | null = null;
  let validationMessages: string[] = [];

  const pool = new ImageWorkerPool(config.concurrency);

  // Elementos principales
  const fileInput = document.getElementById('file-input') as HTMLInputElement | null;
  const folderInput = document.getElementById('folder-input') as HTMLInputElement | null;
  const headerAddBtn = document.getElementById('header-add-btn');
  const dropZone = document.getElementById('drop-zone');
  const dropZoneBrowseBtn = document.getElementById('drop-zone-browse-btn');
  const dropZoneFolderBtn = document.getElementById('drop-zone-folder-btn');
  const emptyBrowseBtn = document.getElementById('empty-browse-btn');
  const validationBanner = document.getElementById('validation-banner');
  const validationList = document.getElementById('validation-list');
  const validationDismissBtn = document.getElementById('validation-dismiss-btn');
  const fallbackNotice = document.getElementById('fallback-notice');

  const queueSummary = document.getElementById('queue-summary');
  const processBtn = document.getElementById('process-btn') as HTMLButtonElement | null;
  const cancelBtn = document.getElementById('cancel-btn') as HTMLButtonElement | null;
  const saveDirBtn = document.getElementById('save-dir-btn') as HTMLButtonElement | null;
  const downloadZipBtn = document.getElementById('download-zip-btn') as HTMLButtonElement | null;
  const clearBtn = document.getElementById('clear-btn') as HTMLButtonElement | null;

  const globalProgressWrap = document.getElementById('global-progress-wrap');
  const globalProgressLabel = document.getElementById('global-progress-label');
  const globalProgressCount = document.getElementById('global-progress-count');
  const globalProgressBar = document.getElementById('global-progress-bar');

  const emptyState = document.getElementById('empty-state');
  const queueContainer = document.getElementById('queue-container');
  const queueBody = document.getElementById('queue-body');

  // Controles de la barra lateral
  const btnToggleSavePreset = document.getElementById('btn-toggle-save-preset');
  const savePresetForm = document.getElementById('save-preset-form');
  const inputPresetName = document.getElementById('input-preset-name') as HTMLInputElement | null;
  const btnSavePresetConfirm = document.getElementById('btn-save-preset-confirm');
  const customPresetsList = document.getElementById('custom-presets-list');

  const qualityGroup = document.getElementById('quality-control-group');
  const qualityInput = document.getElementById('input-quality') as HTMLInputElement | null;
  const qualityValue = document.getElementById('quality-value');
  const targetKbInput = document.getElementById('input-target-kb') as HTMLInputElement | null;
  const pngOptionsGroup = document.getElementById('png-options-group');
  const oxipngInput = document.getElementById('input-oxipng') as HTMLInputElement | null;
  const engineHint = document.getElementById('engine-hint');
  const maxWidthInput = document.getElementById('input-max-width') as HTMLInputElement | null;
  const maxHeightInput = document.getElementById('input-max-height') as HTMLInputElement | null;
  const noUpscaleInput = document.getElementById('input-no-upscale') as HTMLInputElement | null;
  const responsiveInput = document.getElementById('input-responsive-widths') as HTMLInputElement | null;
  const wmEnabledInput = document.getElementById('input-wm-enabled') as HTMLInputElement | null;
  const wmFields = document.getElementById('watermark-fields');
  const wmTextInput = document.getElementById('input-wm-text') as HTMLInputElement | null;
  const wmSizeInput = document.getElementById('input-wm-size') as HTMLInputElement | null;
  const wmSizeValue = document.getElementById('wm-size-value');
  const wmOpacityInput = document.getElementById('input-wm-opacity') as HTMLInputElement | null;
  const wmOpacityValue = document.getElementById('wm-opacity-value');
  const preserveExifInput = document.getElementById('input-preserve-exif') as HTMLInputElement | null;
  const templateInput = document.getElementById('input-filename-template') as HTMLInputElement | null;
  const templatePreview = document.getElementById('template-preview');
  const suffixInput = document.getElementById('input-suffix') as HTMLInputElement | null;
  const concurrencySelect = document.getElementById('input-concurrency') as HTMLSelectElement | null;

  // Modal de vista previa
  const previewModal = document.getElementById('preview-modal') as HTMLDialogElement | null;
  const previewTitle = document.getElementById('preview-modal-title');
  const previewSubtitle = document.getElementById('preview-modal-subtitle');
  const previewCompareTabs = document.getElementById('preview-compare-tabs');
  const btnResetFocal = document.getElementById('btn-reset-focal');
  const previewCloseBtn = document.getElementById('preview-modal-close');
  const compareStage = document.getElementById('compare-stage');
  const livePreviewStage = document.getElementById('live-preview-stage');
  const liveCanvasWrap = document.getElementById('live-canvas-wrap');
  const liveCanvas = document.getElementById('live-preview-canvas') as HTMLCanvasElement | null;
  const liveFocalHint = document.getElementById('live-focal-hint');
  const previewImgOriginal = document.getElementById('preview-img-original') as HTMLImageElement | null;
  const previewImgProcessed = document.getElementById('preview-img-processed') as HTMLImageElement | null;
  const compareOriginalLayer = document.getElementById('compare-original-layer');
  const compareDivider = document.getElementById('compare-divider');
  const labelOriginal = document.getElementById('label-original');
  const labelProcessed = document.getElementById('label-processed');
  const srcsetPanel = document.getElementById('srcset-snippet-panel');
  const srcsetCodeBlock = document.getElementById('srcset-code-block');
  const btnCopySrcset = document.getElementById('btn-copy-srcset');
  const previewStats = document.getElementById('preview-modal-stats');
  const previewProcessOneBtn = document.getElementById('preview-modal-process-one');
  const previewDownloadBtn = document.getElementById('preview-modal-download');

  // Modal de ajustes individuales por imagen
  const overrideModal = document.getElementById('override-modal') as HTMLDialogElement | null;
  const overrideModalFile = document.getElementById('override-modal-file');
  const overrideModalClose = document.getElementById('override-modal-close');
  const overrideForm = document.getElementById('override-form') as HTMLFormElement | null;
  const ovFormat = document.getElementById('ov-format') as HTMLSelectElement | null;
  const ovRatio = document.getElementById('ov-ratio') as HTMLSelectElement | null;
  const ovQuality = document.getElementById('ov-quality') as HTMLInputElement | null;
  const ovTargetKb = document.getElementById('ov-target-kb') as HTMLInputElement | null;
  const ovMaxWidth = document.getElementById('ov-max-width') as HTMLInputElement | null;
  const ovMaxHeight = document.getElementById('ov-max-height') as HTMLInputElement | null;
  const ovCustomName = document.getElementById('ov-custom-name') as HTMLInputElement | null;
  const overrideResetBtn = document.getElementById('override-reset-btn');
  const overrideCancelBtn = document.getElementById('override-cancel-btn');

  // Mostrar botón de guardar en carpeta solo si el navegador soporta File System Access API
  const canSaveDirectory = supportsDirectorySave();
  if (saveDirBtn) {
    saveDirBtn.classList.toggle('hidden', !canSaveDirectory);
  }

  // --- Gestión segura de memoria ---
  function revokeJobUrls(job: ImageJob): void {
    if (job.previewUrl) {
      URL.revokeObjectURL(job.previewUrl);
      job.previewUrl = '';
    }
    if (job.outputUrl) {
      URL.revokeObjectURL(job.outputUrl);
      job.outputUrl = null;
    }
  }

  function revokeOutputUrl(job: ImageJob): void {
    if (job.outputUrl) {
      URL.revokeObjectURL(job.outputUrl);
      job.outputUrl = null;
    }
  }

  window.addEventListener('beforeunload', () => {
    pool.dispose();
    for (const job of jobs) {
      revokeJobUrls(job);
    }
  });

  // --- Preajustes propios ---
  function renderCustomPresets(): void {
    if (!customPresetsList) return;
    if (customPresets.length === 0) {
      customPresetsList.innerHTML = '';
      return;
    }
    customPresetsList.innerHTML = customPresets
      .map((preset) => {
        const active = preset.id === activePresetId;
        const borderClass = active ? 'border-accent bg-accent-soft' : 'border-line bg-surface';
        return `
          <div class="flex items-stretch gap-1">
            <button
              type="button"
              data-custom-preset-id="${escapeHtml(preset.id)}"
              class="custom-preset-btn flex-1 min-w-0 text-left px-3 py-2 rounded-lg border ${borderClass} hover:border-line-strong transition-colors cursor-pointer"
            >
              <span class="block text-[12px] font-semibold text-ink truncate">${escapeHtml(preset.label)}</span>
              <span class="block text-[11px] text-ink-subtle tabular-nums truncate mt-0.5">${escapeHtml(preset.description)}</span>
            </button>
            <button
              type="button"
              data-delete-preset-id="${escapeHtml(preset.id)}"
              aria-label="Eliminar preajuste ${escapeHtml(preset.label)}"
              class="px-2 rounded-lg border border-line text-ink-subtle hover:text-danger hover:bg-red-50 transition-colors cursor-pointer shrink-0"
            >
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        `;
      })
      .join('');
  }

  function buildPresetDescription(cfg: ProcessingConfig): string {
    const parts: string[] = [getFormatLabel(cfg.format)];
    if (cfg.maxWidth) parts.push(`${cfg.maxWidth} px`);
    if (cfg.aspectRatio !== 'original') parts.push(cfg.aspectRatio);
    if (cfg.targetSizeKB) parts.push(`≤${cfg.targetSizeKB} KB`);
    else if (cfg.format !== 'image/png') parts.push(`${cfg.quality} %`);
    return parts.join(' · ');
  }

  // --- Sincronización de controles + guardado en localStorage ---
  function updateEngineHint(): void {
    if (!engineHint) return;
    if (config.format === 'image/avif') {
      engineHint.textContent =
        'Motor activo: WebAssembly AVIF monohilo (@jsquash/avif, carga bajo demanda).';
    } else if (config.format === 'image/webp' && config.mode === 'wasm-hq') {
      engineHint.textContent =
        'Motor activo: WebAssembly WebP (@jsquash/webp, carga bajo demanda).';
    } else if (config.format === 'image/png' && config.oxipngEnabled) {
      engineHint.textContent =
        'Motor activo: Canvas + Oxipng WebAssembly sin pérdida (carga bajo demanda).';
    } else {
      engineHint.textContent = 'Motor activo: Canvas nativo en segundo plano (sRGB).';
    }
  }

  function updateTemplatePreview(): void {
    if (!templatePreview) return;
    const sample = buildOutputFilename('foto.jpg', {
      template: config.filenameTemplate,
      suffix: config.filenameSuffix,
      format: config.format,
      width: config.maxWidth ?? 1200,
      height: 800,
      orderIndex: 1,
    });
    templatePreview.textContent = `Ejemplo: ${sample}`;
  }

  function persistConfig(): void {
    saveConfig(config);
    updateTemplatePreview();
    if (previewViewType === 'live' && previewModal?.open && activePreviewJobId) {
      renderLivePreviewCanvas();
    }
  }

  function syncControlsUI(): void {
    document.querySelectorAll<HTMLButtonElement>('.preset-btn').forEach((btn) => {
      const active = btn.dataset.presetId === activePresetId;
      btn.classList.toggle('border-accent', active);
      btn.classList.toggle('bg-accent-soft', active);
      btn.classList.toggle('border-line', !active);
      btn.classList.toggle('bg-surface', !active);
    });
    renderCustomPresets();

    document.querySelectorAll<HTMLButtonElement>('.format-btn').forEach((btn) => {
      const active = btn.dataset.format === config.format;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('bg-surface', active);
      btn.classList.toggle('text-ink', active);
      btn.classList.toggle('shadow-xs', active);
      btn.classList.toggle('text-ink-muted', !active);
    });

    const isPng = config.format === 'image/png';
    qualityGroup?.classList.toggle('hidden', isPng);
    pngOptionsGroup?.classList.toggle('hidden', !isPng);

    if (qualityInput) qualityInput.value = String(config.quality);
    if (qualityValue) qualityValue.textContent = `${config.quality} %`;
    if (targetKbInput) {
      targetKbInput.value = config.targetSizeKB ? String(config.targetSizeKB) : '';
    }
    if (oxipngInput) oxipngInput.checked = config.oxipngEnabled;

    document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
      const active = btn.dataset.mode === config.mode;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('bg-surface', active);
      btn.classList.toggle('text-ink', active);
      btn.classList.toggle('shadow-xs', active);
      btn.classList.toggle('text-ink-muted', !active);
    });

    if (maxWidthInput) maxWidthInput.value = config.maxWidth ? String(config.maxWidth) : '';
    if (maxHeightInput) maxHeightInput.value = config.maxHeight ? String(config.maxHeight) : '';
    if (noUpscaleInput) noUpscaleInput.checked = config.noUpscale;
    if (responsiveInput) {
      responsiveInput.value = config.responsiveWidths.join(', ');
    }

    document.querySelectorAll<HTMLButtonElement>('.ratio-btn').forEach((btn) => {
      const active = btn.dataset.ratio === config.aspectRatio;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('bg-surface', active);
      btn.classList.toggle('text-ink', active);
      btn.classList.toggle('shadow-xs', active);
      btn.classList.toggle('text-ink-muted', !active);
    });

    if (wmEnabledInput) wmEnabledInput.checked = config.watermark.enabled;
    wmFields?.classList.toggle('hidden', !config.watermark.enabled);
    if (wmTextInput) wmTextInput.value = config.watermark.text;
    if (wmSizeInput) wmSizeInput.value = String(config.watermark.relativeSize);
    if (wmSizeValue) wmSizeValue.textContent = `${config.watermark.relativeSize} %`;
    if (wmOpacityInput) wmOpacityInput.value = String(config.watermark.opacity);
    if (wmOpacityValue) wmOpacityValue.textContent = `${config.watermark.opacity} %`;

    document.querySelectorAll<HTMLButtonElement>('.wm-pos-btn').forEach((btn) => {
      const active = btn.dataset.wmPos === config.watermark.position;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('border-accent', active);
      btn.classList.toggle('bg-accent-soft', active);
      btn.classList.toggle('text-accent', active);
      btn.classList.toggle('border-line', !active);
      btn.classList.toggle('text-ink-muted', !active);
    });

    if (preserveExifInput) preserveExifInput.checked = config.preserveExif;
    if (templateInput) templateInput.value = config.filenameTemplate;
    if (suffixInput) suffixInput.value = config.filenameSuffix;
    if (concurrencySelect) concurrencySelect.value = String(config.concurrency);

    updateEngineHint();
    updateTemplatePreview();
  }

  function markConfigChanged(): void {
    activePresetId = null;
    persistConfig();
    syncControlsUI();
  }

  // --- Validación y carga por lotes / carpetas / portapapeles ---
  function renderValidationBanner(): void {
    if (!validationBanner || !validationList) return;
    if (validationMessages.length === 0) {
      validationBanner.classList.add('hidden');
      validationList.innerHTML = '';
      return;
    }
    validationBanner.classList.remove('hidden');
    validationList.innerHTML = validationMessages
      .map((msg) => `<li>${escapeHtml(msg)}</li>`)
      .join('');
  }

  function addEntries(entries: DroppedFileEntry[]): void {
    if (entries.length === 0) return;

    const newErrors: string[] = [];
    const addedJobs: ImageJob[] = [];

    for (const { file, relativePath } of entries) {
      if (!isSupportedImageFile(file)) {
        newErrors.push(
          `«${file.name}» no es un formato compatible. Usa PNG, JPEG, WebP o AVIF.`,
        );
        continue;
      }

      if (file.size === 0) {
        newErrors.push(`«${file.name}» está vacío (0 bytes).`);
        continue;
      }

      const previewUrl = URL.createObjectURL(file);
      const job: ImageJob = {
        id: generateJobId(),
        file,
        name: file.name,
        relativePath: relativePath || file.name,
        type: inferInputMimeType(file),
        orderIndex: nextOrderIndex,
        originalSize: file.size,
        originalDimensions: null,
        focalPoint: { ...DEFAULT_FOCAL_POINT },
        overrides: null,
        previewUrl,
        outputUrl: null,
        status: 'pending',
        progress: 0,
        stageLabel: 'Pendiente',
        result: null,
        error: null,
      };
      nextOrderIndex += 1;
      addedJobs.push(job);
    }

    if (newErrors.length > 0) {
      validationMessages = newErrors.slice(0, 8);
      if (newErrors.length > 8) {
        validationMessages.push(`Y ${newErrors.length - 8} archivo(s) más con formato no válido.`);
      }
      renderValidationBanner();
    } else if (validationMessages.length > 0) {
      validationMessages = [];
      renderValidationBanner();
    }

    if (addedJobs.length === 0) return;

    jobs = [...jobs, ...addedJobs];
    renderQueue();

    for (const job of addedJobs) {
      void readImageDimensions(job.previewUrl).then((dims) => {
        const current = jobs.find((item) => item.id === job.id);
        if (!current) return;
        current.originalDimensions = dims;
        renderJobRow(current);
      });
    }
  }

  function addFiles(fileList: FileList | File[]): void {
    const entries: DroppedFileEntry[] = Array.from(fileList).map((file) => {
      const withRel = file as File & { webkitRelativePath?: string };
      return {
        file,
        relativePath: withRel.webkitRelativePath || file.name,
      };
    });
    addEntries(entries);
  }

  // --- Renderizado de cola y resumen ---
  function updateToolbarAndProgress(): void {
    const total = jobs.length;
    const completedJobs = jobs.filter((j) => j.status === 'done' && j.result);
    const completedCount = completedJobs.length;
    const errorCount = jobs.filter((j) => j.status === 'error').length;
    const processingCount = jobs.filter((j) => j.status === 'processing').length;
    const pendingOrCancelled = jobs.filter(
      (j) => j.status === 'pending' || j.status === 'cancelled',
    ).length;

    const totalOriginalBytes = jobs.reduce((acc, j) => acc + j.originalSize, 0);

    if (queueSummary) {
      if (total === 0) {
        queueSummary.textContent = 'Sin archivos en la cola';
      } else if (completedCount > 0) {
        const origDone = completedJobs.reduce((acc, j) => acc + j.result!.originalSize, 0);
        const outDone = completedJobs.reduce((acc, j) => acc + j.result!.outputSize, 0);
        const pct = origDone > 0 ? Math.round(((origDone - outDone) / origDone) * 100) : 0;
        const suffix =
          completedCount < total ? ` · ${completedCount}/${total} procesadas` : '';
        queueSummary.textContent = `${total} ${total === 1 ? 'archivo' : 'archivos'} · ${formatBytes(origDone)} → ${formatBytes(outDone)} (${formatSavingsLabel(pct)})${suffix}`;
      } else {
        queueSummary.textContent = `${total} ${total === 1 ? 'archivo' : 'archivos'} · ${formatBytes(totalOriginalBytes)} originales`;
      }
    }

    if (processBtn) {
      processBtn.disabled = total === 0 || isProcessing;
      if (isProcessing) {
        processBtn.textContent = 'Procesando...';
      } else if (total > 0 && completedCount === total && pendingOrCancelled === 0 && errorCount === 0) {
        processBtn.textContent = 'Reprocesar todo';
      } else {
        processBtn.textContent = pendingOrCancelled > 0 ? 'Procesar lote' : 'Reprocesar lote';
      }
    }

    if (cancelBtn) cancelBtn.classList.toggle('hidden', !isProcessing);
    if (saveDirBtn) saveDirBtn.disabled = completedCount === 0;
    if (downloadZipBtn) {
      downloadZipBtn.disabled = completedCount === 0;
      const totalVariants = completedJobs.reduce(
        (acc, j) => acc + Math.max(1, j.result?.variants.length ?? 1),
        0,
      );
      downloadZipBtn.textContent =
        completedCount > 0
          ? totalVariants > completedCount
            ? `Descargar ZIP (${totalVariants} archivos)`
            : `Descargar ZIP (${completedCount})`
          : 'Descargar todo en ZIP';
    }
    if (clearBtn) clearBtn.disabled = total === 0 && !isProcessing;

    if (globalProgressWrap && globalProgressBar && globalProgressLabel && globalProgressCount) {
      const showProgress = isProcessing || (total > 0 && completedCount + errorCount > 0);
      globalProgressWrap.classList.toggle('hidden', !showProgress);

      if (showProgress) {
        const summedProgress = jobs.reduce((acc, job) => {
          if (job.status === 'done' || job.status === 'error') return acc + 100;
          if (job.status === 'processing') return acc + job.progress;
          return acc;
        }, 0);
        const pct = total > 0 ? Math.min(100, Math.round(summedProgress / total)) : 0;
        globalProgressBar.style.width = `${pct}%`;

        if (isProcessing) {
          globalProgressLabel.textContent =
            processingCount > 0
              ? `Procesando en segundo plano (${pct} %)`
              : `Preparando cola (${pct} %)`;
        } else if (errorCount > 0) {
          globalProgressLabel.textContent = `Lote finalizado con ${errorCount} error(es)`;
        } else if (completedCount === total) {
          globalProgressLabel.textContent = 'Lote completado';
        } else {
          globalProgressLabel.textContent = 'Progreso parcial del lote';
        }
        globalProgressCount.textContent = `${completedCount} de ${total} completadas`;
      }
    }

    emptyState?.classList.toggle('hidden', total > 0);
    queueContainer?.classList.toggle('hidden', total === 0);

    if (dropZone) {
      dropZone.classList.toggle('py-5', total > 0);
      dropZone.classList.toggle('py-9', total === 0);
    }

    if (fallbackNotice) {
      fallbackNotice.classList.toggle('hidden', !pool.isUsingMainThreadFallback());
    }
  }

  function hasCustomOverride(job: ImageJob): boolean {
    if (!job.overrides) return false;
    return Object.values(job.overrides).some((v) => v !== undefined && v !== null && v !== '');
  }

  function buildStatusHtml(job: ImageJob): string {
    if (job.status === 'pending') {
      return `<span class="text-ink-subtle">Pendiente</span>`;
    }
    if (job.status === 'processing') {
      return `
        <div class="space-y-1 min-w-[120px]">
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <span class="text-warn font-medium truncate">${escapeHtml(job.stageLabel)}</span>
            <span class="font-mono tabular-nums text-ink-muted">${job.progress} %</span>
          </div>
          <div class="h-1.5 w-full bg-surface-subtle rounded-full overflow-hidden">
            <div class="h-full bg-accent transition-[width] duration-150" style="width: ${job.progress}%;"></div>
          </div>
        </div>
      `;
    }
    if (job.status === 'done' && job.result) {
      const savingsClass =
        job.result.savingsPercent > 0
          ? 'text-ok font-semibold'
          : job.result.savingsPercent < 0
            ? 'text-warn font-semibold'
            : 'text-ink-muted font-medium';
      const variantNote =
        job.result.variants.length > 1 ? ` · ${job.result.variants.length} tamaños` : '';
      return `
        <div class="space-y-0.5">
          <div class="text-xs text-ok font-medium">Completado</div>
          <div class="text-[11px] text-ink-subtle tabular-nums">
            ${getEngineLabel(job.result.engineUsed)}${variantNote} · <span class="${savingsClass}">${formatSavingsLabel(job.result.savingsPercent)}</span>
          </div>
        </div>
      `;
    }
    if (job.status === 'cancelled') {
      return `<span class="text-warn font-medium">Cancelado</span>`;
    }
    return `
      <div class="space-y-0.5">
        <span class="text-xs text-danger font-medium">Error</span>
        <p class="text-[11px] text-danger/90 leading-snug max-w-[220px]">${escapeHtml(job.error ?? 'No se pudo procesar.')}</p>
      </div>
    `;
  }

  function buildRowHtml(job: ImageJob): string {
    const safeName = escapeHtml(job.name);
    const hasSubfolder = job.relativePath !== job.name;
    const origDims = job.originalDimensions
      ? `${job.originalDimensions.width} × ${job.originalDimensions.height} px`
      : 'Leyendo...';
    const origWeight = formatBytes(job.originalSize);
    const overrideNote = hasCustomOverride(job) ? ' · Ajuste propio' : '';
    const focalNote =
      job.focalPoint.x !== 0.5 || job.focalPoint.y !== 0.5 ? ' · Encuadre manual' : '';

    let comparisonHtml = `<span class="text-ink-subtle text-xs">—</span>`;
    if (job.status === 'done' && job.result) {
      const res = job.result;
      const savingsColor =
        res.savingsPercent > 0
          ? 'text-ok font-semibold'
          : res.savingsPercent < 0
            ? 'text-warn font-semibold'
            : 'text-ink-muted';
      const qNote = res.mimeType !== 'image/png' ? ` · q${res.qualityUsed}` : '';
      comparisonHtml = `
        <div class="text-xs font-mono tabular-nums text-ink whitespace-nowrap">
          ${formatBytes(res.originalSize)} → ${formatBytes(res.outputSize)}
          <span class="${savingsColor} ml-1">(${formatSavingsLabel(res.savingsPercent)})</span>
        </div>
        <div class="text-[11px] text-ink-subtle tabular-nums mt-0.5 whitespace-nowrap">
          ${res.outputDimensions.width} × ${res.outputDimensions.height} px · ${getFormatLabel(res.mimeType)}${qNote}${res.exifPreserved ? ' · EXIF' : ''}
        </div>
      `;
    }

    const actions: string[] = [];
    if (job.status === 'done' && job.result) {
      actions.push(`
        <button
          type="button"
          data-action="preview"
          data-job-id="${job.id}"
          class="px-2.5 py-1.5 text-xs font-medium text-ink bg-surface-subtle hover:bg-line rounded-md transition-colors whitespace-nowrap cursor-pointer"
        >
          Comparar
        </button>
      `);
      actions.push(`
        <button
          type="button"
          data-action="download"
          data-job-id="${job.id}"
          class="px-2.5 py-1.5 text-xs font-medium text-accent bg-accent-soft hover:bg-blue-100 rounded-md transition-colors whitespace-nowrap cursor-pointer"
        >
          Descargar
        </button>
      `);
    } else {
      actions.push(`
        <button
          type="button"
          data-action="preview-live"
          data-job-id="${job.id}"
          class="px-2.5 py-1.5 text-xs font-medium text-ink bg-surface-subtle hover:bg-line rounded-md transition-colors whitespace-nowrap cursor-pointer"
        >
          Vista previa
        </button>
      `);
      if (job.status === 'error' || job.status === 'cancelled') {
        actions.push(`
          <button
            type="button"
            data-action="retry"
            data-job-id="${job.id}"
            class="px-2.5 py-1.5 text-xs font-medium text-accent bg-accent-soft hover:bg-blue-100 rounded-md transition-colors whitespace-nowrap cursor-pointer"
          >
            Reintentar
          </button>
        `);
      }
    }

    actions.push(`
      <button
        type="button"
        data-action="override"
        data-job-id="${job.id}"
        aria-label="Ajustar ${safeName}"
        class="px-2 py-1.5 text-xs font-medium ${hasCustomOverride(job) ? 'text-accent bg-accent-soft' : 'text-ink-muted hover:text-ink hover:bg-surface-subtle'} rounded-md transition-colors whitespace-nowrap cursor-pointer"
      >
        Ajustar
      </button>
    `);

    actions.push(`
      <button
        type="button"
        data-action="remove"
        data-job-id="${job.id}"
        aria-label="Quitar ${safeName}"
        class="p-1.5 text-ink-subtle hover:text-danger hover:bg-red-50 rounded-md transition-colors cursor-pointer"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    `);

    const thumbSrc = job.outputUrl ?? job.previewUrl;

    return `
      <td class="py-3 pl-4 pr-3 w-[68px] align-middle">
        <button
          type="button"
          data-action="${job.status === 'done' ? 'preview' : 'preview-live'}"
          data-job-id="${job.id}"
          aria-label="Abrir vista previa de ${safeName}"
          class="block w-12 h-12 rounded-md overflow-hidden border border-line checkerboard shrink-0 cursor-pointer"
        >
          <img
            src="${thumbSrc}"
            alt="${safeName}"
            referrerpolicy="no-referrer"
            class="w-full h-full object-cover"
          />
        </button>
      </td>
      <td class="py-3 pr-4 align-middle min-w-[180px] max-w-[260px]">
        <div class="text-[13px] font-medium text-ink truncate" title="${escapeHtml(job.relativePath)}">
          ${safeName}
        </div>
        <div class="text-[11px] text-ink-subtle font-mono tabular-nums mt-0.5 truncate">
          ${origDims} · ${origWeight}${overrideNote}${focalNote}
        </div>
        ${hasSubfolder ? `<div class="text-[10px] text-ink-subtle truncate mt-0.5">${escapeHtml(job.relativePath)}</div>` : ''}
      </td>
      <td class="py-3 pr-4 align-middle hidden md:table-cell">
        ${comparisonHtml}
      </td>
      <td class="py-3 pr-4 align-middle text-xs">
        ${buildStatusHtml(job)}
        <div class="md:hidden mt-1">
          ${job.status === 'done' && job.result ? `<span class="text-[11px] font-mono tabular-nums text-ink-muted">${formatBytes(job.result.outputSize)} (${formatSavingsLabel(job.result.savingsPercent)})</span>` : ''}
        </div>
      </td>
      <td class="py-3 pr-4 pl-2 align-middle text-right">
        <div class="flex items-center justify-end gap-1 flex-wrap sm:flex-nowrap">
          ${actions.join('')}
        </div>
      </td>
    `;
  }

  function renderQueue(): void {
    if (!queueBody) return;
    queueBody.innerHTML = '';
    for (const job of jobs) {
      const tr = document.createElement('tr');
      tr.dataset.rowId = job.id;
      tr.className = 'border-b border-line last:border-b-0 hover:bg-canvas/60 transition-colors';
      tr.innerHTML = buildRowHtml(job);
      queueBody.appendChild(tr);
    }
    updateToolbarAndProgress();
  }

  function renderJobRow(job: ImageJob): void {
    if (!queueBody) return;
    const row = queueBody.querySelector<HTMLTableRowElement>(`tr[data-row-id="${job.id}"]`);
    if (row) {
      row.innerHTML = buildRowHtml(job);
    }
    updateToolbarAndProgress();
  }

  // --- Procesamiento en segundo plano ---
  async function runJobs(targetJobs: ImageJob[]): Promise<void> {
    if (targetJobs.length === 0 || isProcessing) return;

    isProcessing = true;
    pool.setConcurrency(config.concurrency);
    const snapshotGlobal = cloneConfig(config);

    for (const job of targetJobs) {
      revokeOutputUrl(job);
      job.result = null;
      job.error = null;
      job.status = 'pending';
      job.progress = 0;
      job.stageLabel = 'En cola';
      renderJobRow(job);
    }

    updateToolbarAndProgress();

    const tasks = targetJobs.map(async (job) => {
      job.status = 'processing';
      job.progress = 4;
      job.stageLabel = 'Preparando...';
      renderJobRow(job);

      const effectiveConfig = resolveEffectiveConfig(snapshotGlobal, job);

      try {
        const result = await pool.enqueue(
          job.id,
          job.file,
          job.type,
          effectiveConfig,
          {
            relativePath: job.relativePath,
            orderIndex: job.orderIndex,
            focalPoint: job.focalPoint,
            customBaseName: job.overrides?.customBaseName,
          },
          (update) => {
            const current = jobs.find((item) => item.id === job.id);
            if (!current || current.status !== 'processing') return;
            current.progress = update.progress;
            current.stageLabel = update.stageLabel;
            renderJobRow(current);
          },
        );

        const current = jobs.find((item) => item.id === job.id);
        if (!current) return;

        revokeOutputUrl(current);
        current.result = result;
        current.outputUrl = URL.createObjectURL(result.blob);
        current.originalDimensions = result.originalDimensions;
        current.status = 'done';
        current.progress = 100;
        current.stageLabel = 'Completado';
        renderJobRow(current);
      } catch (err) {
        const current = jobs.find((item) => item.id === job.id);
        if (!current) return;

        const cancelled = Boolean((err as { cancelled?: boolean })?.cancelled);
        current.status = cancelled ? 'cancelled' : 'error';
        current.progress = 0;
        current.stageLabel = cancelled ? 'Cancelado' : 'Error';
        current.error = cancelled
          ? null
          : err instanceof Error
            ? err.message
            : 'No se pudo procesar la imagen.';
        renderJobRow(current);
      }
    });

    await Promise.allSettled(tasks);
    isProcessing = false;
    updateToolbarAndProgress();
  }

  function handleProcessBatch(): void {
    if (jobs.length === 0 || isProcessing) return;
    const pending = jobs.filter((j) => j.status === 'pending' || j.status === 'cancelled');
    const targets = pending.length > 0 ? pending : jobs;
    void runJobs(targets);
  }

  function handleCancelBatch(): void {
    if (!isProcessing) return;
    pool.cancelAll();
    for (const job of jobs) {
      if (job.status === 'processing' || job.status === 'pending') {
        job.status = 'cancelled';
        job.progress = 0;
        job.stageLabel = 'Cancelado';
      }
    }
    isProcessing = false;
    renderQueue();
  }

  function handleRemoveJob(jobId: string): void {
    const index = jobs.findIndex((j) => j.id === jobId);
    if (index === -1) return;
    const [removed] = jobs.splice(index, 1);
    if (activePreviewJobId === removed.id) closePreviewModal();
    if (activeOverrideJobId === removed.id) overrideModal?.close();
    revokeJobUrls(removed);
    renderQueue();
  }

  function handleClearQueue(): void {
    if (isProcessing) handleCancelBatch();
    closePreviewModal();
    overrideModal?.close();
    for (const job of jobs) {
      revokeJobUrls(job);
    }
    jobs = [];
    nextOrderIndex = 1;
    validationMessages = [];
    renderValidationBanner();
    renderQueue();
  }

  async function handleDownloadZip(): Promise<void> {
    if (!downloadZipBtn) return;
    const completed = jobs.filter((j) => j.status === 'done' && j.result);
    if (completed.length === 0) return;

    const originalLabel = downloadZipBtn.textContent ?? 'Descargar ZIP';
    downloadZipBtn.disabled = true;
    downloadZipBtn.textContent = 'Creando ZIP...';

    try {
      const zipBlob = await buildZipBlob(completed, (pct) => {
        if (downloadZipBtn) downloadZipBtn.textContent = `Empaquetando (${pct} %)...`;
      });
      const timestamp = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(zipBlob, `webgae-img-${timestamp}.zip`);
    } catch (err) {
      validationMessages = [
        err instanceof Error ? err.message : 'No se pudo generar el archivo ZIP.',
      ];
      renderValidationBanner();
    } finally {
      downloadZipBtn.disabled = completed.length === 0;
      downloadZipBtn.textContent = originalLabel;
      updateToolbarAndProgress();
    }
  }

  async function handleSaveToDirectory(): Promise<void> {
    if (!saveDirBtn) return;
    const completed = jobs.filter((j) => j.status === 'done' && j.result);
    if (completed.length === 0) return;

    const originalLabel = saveDirBtn.textContent ?? 'Guardar en carpeta';
    saveDirBtn.disabled = true;
    saveDirBtn.textContent = 'Eligiendo carpeta...';

    try {
      const count = await saveJobsToDirectory(completed, (saved, total) => {
        if (saveDirBtn) saveDirBtn.textContent = `Guardando (${saved}/${total})...`;
      });
      saveDirBtn.textContent = `Guardados ${count}`;
      setTimeout(() => {
        if (saveDirBtn) saveDirBtn.textContent = originalLabel;
        updateToolbarAndProgress();
      }, 2200);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        saveDirBtn.textContent = originalLabel;
        updateToolbarAndProgress();
        return;
      }
      validationMessages = [
        err instanceof Error ? err.message : 'No se pudo guardar en la carpeta seleccionada.',
      ];
      renderValidationBanner();
      saveDirBtn.textContent = originalLabel;
      updateToolbarAndProgress();
    }
  }

  // --- Vista previa en vivo (recorte + punto focal + marca de agua) ---
  function renderLivePreviewCanvas(): void {
    if (!activePreviewJobId || !liveCanvas || !livePreviewImage) return;
    const job = jobs.find((item) => item.id === activePreviewJobId);
    if (!job) return;

    const effective = resolveEffectiveConfig(config, job);
    const srcW = livePreviewImage.naturalWidth || livePreviewImage.width;
    const srcH = livePreviewImage.naturalHeight || livePreviewImage.height;
    if (srcW <= 0 || srcH <= 0) return;

    const plan = computeGeometryPlan(
      srcW,
      srcH,
      effective.aspectRatio,
      effective.maxWidth,
      effective.maxHeight,
      effective.noUpscale,
      job.focalPoint,
    );

    // Escalar canvas de vista previa para fluidez (máx. 900px) manteniendo proporciones exactas
    const previewScale = Math.min(1, 900 / Math.max(plan.output.width, plan.output.height));
    const drawW = Math.max(1, Math.round(plan.output.width * previewScale));
    const drawH = Math.max(1, Math.round(plan.output.height * previewScale));

    liveCanvas.width = drawW;
    liveCanvas.height = drawH;

    const ctx = liveCanvas.getContext('2d');
    if (!ctx) return;

    if (effective.format === 'image/jpeg') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, drawW, drawH);
    } else {
      ctx.clearRect(0, 0, drawW, drawH);
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      livePreviewImage,
      plan.crop.sx,
      plan.crop.sy,
      plan.crop.sw,
      plan.crop.sh,
      0,
      0,
      drawW,
      drawH,
    );

    drawWatermark(ctx, drawW, drawH, effective.watermark);

    // Mostrar si hay recorte activo para ajustar punto focal
    const canPan =
      effective.aspectRatio !== 'original' &&
      (plan.crop.sw < srcW || plan.crop.sh < srcH);

    liveCanvasWrap?.classList.toggle('cursor-grab', canPan && !isDraggingFocal);
    liveCanvasWrap?.classList.toggle('cursor-grabbing', canPan && isDraggingFocal);
    btnResetFocal?.classList.toggle('hidden', !canPan);

    if (liveFocalHint) {
      liveFocalHint.textContent = canPan
        ? 'Arrastra sobre la imagen para mover el encuadre del recorte antes de procesar.'
        : 'Vista previa en tiempo real con redimensionado y marca de agua aplicados.';
    }

    if (previewStats) {
      const targetNote = effective.targetSizeKB ? ` · ≤${effective.targetSizeKB} KB` : '';
      previewStats.innerHTML = `
        <span class="font-mono text-ink">${srcW} × ${srcH} px → ${plan.output.width} × ${plan.output.height} px</span>
        <span aria-hidden="true">·</span>
        <span>${getFormatLabel(effective.format)}${targetNote}</span>
        <span aria-hidden="true">·</span>
        <span>Original: ${formatBytes(job.originalSize)}</span>
      `;
    }
  }

  function openLivePreviewModal(jobId: string): void {
    const job = jobs.find((item) => item.id === jobId);
    if (!job || !previewModal) return;

    activePreviewJobId = job.id;
    previewViewType = 'live';

    if (previewTitle) previewTitle.textContent = `Vista previa: ${job.name}`;
    if (previewSubtitle) {
      previewSubtitle.textContent = 'Ajuste de encuadre y marca de agua antes de procesar';
    }

    previewCompareTabs?.classList.add('hidden');
    compareStage?.classList.add('hidden');
    livePreviewStage?.classList.remove('hidden');
    livePreviewStage?.classList.add('flex');
    srcsetPanel?.classList.add('hidden');
    previewDownloadBtn?.classList.add('hidden');
    previewProcessOneBtn?.classList.toggle('hidden', isProcessing);

    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      if (activePreviewJobId !== job.id) return;
      livePreviewImage = img;
      renderLivePreviewCanvas();
    };
    img.src = job.previewUrl;

    if (!previewModal.open) previewModal.showModal();
  }

  // --- Modal comparativo antes / después ---
  function applyPreviewMode(): void {
    document.querySelectorAll<HTMLButtonElement>('.preview-mode-btn').forEach((btn) => {
      const active = btn.dataset.previewMode === previewMode;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('bg-surface', active);
      btn.classList.toggle('text-ink', active);
      btn.classList.toggle('shadow-xs', active);
      btn.classList.toggle('text-ink-muted', !active);
    });

    if (!compareOriginalLayer || !compareDivider || !labelOriginal || !labelProcessed) return;

    if (previewMode === 'original') {
      compareOriginalLayer.style.clipPath = 'inset(0 0% 0 0)';
      compareDivider.classList.add('hidden');
      labelOriginal.classList.remove('hidden');
      labelProcessed.classList.add('hidden');
    } else if (previewMode === 'processed') {
      compareOriginalLayer.style.clipPath = 'inset(0 100% 0 0)';
      compareDivider.classList.add('hidden');
      labelOriginal.classList.add('hidden');
      labelProcessed.classList.remove('hidden');
    } else {
      compareOriginalLayer.style.clipPath = `inset(0 ${100 - splitPercent}% 0 0)`;
      compareDivider.style.left = `${splitPercent}%`;
      compareDivider.setAttribute('aria-valuenow', String(Math.round(splitPercent)));
      compareDivider.classList.remove('hidden');
      labelOriginal.classList.remove('hidden');
      labelProcessed.classList.remove('hidden');
    }
  }

  function updateSplitFromClientX(clientX: number): void {
    if (!compareStage) return;
    const rect = compareStage.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = ((clientX - rect.left) / rect.width) * 100;
    splitPercent = Math.min(100, Math.max(0, ratio));
    previewMode = 'split';
    applyPreviewMode();
  }

  function openComparePreviewModal(jobId: string): void {
    const job = jobs.find((item) => item.id === jobId);
    if (!job || !job.result || !job.outputUrl || !previewModal) return;

    activePreviewJobId = job.id;
    previewViewType = 'compare';
    previewMode = 'split';
    splitPercent = 50;

    if (previewTitle) previewTitle.textContent = job.result.outputName;
    if (previewSubtitle) {
      previewSubtitle.textContent = `${job.name} · ${job.result.originalDimensions.width} × ${job.result.originalDimensions.height} px → ${job.result.outputDimensions.width} × ${job.result.outputDimensions.height} px`;
    }

    previewCompareTabs?.classList.remove('hidden');
    btnResetFocal?.classList.add('hidden');
    livePreviewStage?.classList.add('hidden');
    livePreviewStage?.classList.remove('flex');
    compareStage?.classList.remove('hidden');
    previewDownloadBtn?.classList.remove('hidden');
    previewProcessOneBtn?.classList.add('hidden');

    if (previewImgOriginal) previewImgOriginal.src = job.previewUrl;
    if (previewImgProcessed) previewImgProcessed.src = job.outputUrl;

    if (srcsetPanel && srcsetCodeBlock) {
      if (job.result.variants.length > 1) {
        srcsetPanel.classList.remove('hidden');
        srcsetCodeBlock.textContent = buildSrcsetSnippet(job.result.variants, job.name);
      } else {
        srcsetPanel.classList.add('hidden');
        srcsetCodeBlock.textContent = '';
      }
    }

    if (previewStats) {
      const res = job.result;
      const savingsClass =
        res.savingsPercent > 0
          ? 'text-ok font-semibold'
          : res.savingsPercent < 0
            ? 'text-warn font-semibold'
            : 'text-ink-muted font-medium';
      const qNote = res.mimeType !== 'image/png' ? ` · Calidad ${res.qualityUsed} %` : '';
      previewStats.innerHTML = `
        <span class="font-mono text-ink">${formatBytes(res.originalSize)} → ${formatBytes(res.outputSize)}</span>
        <span aria-hidden="true">·</span>
        <span class="font-mono ${savingsClass}">${formatSavingsLabel(res.savingsPercent)}</span>
        <span aria-hidden="true">·</span>
        <span>${getFormatLabel(res.mimeType)}${qNote}</span>
        <span aria-hidden="true">·</span>
        <span>${getEngineLabel(res.engineUsed)}</span>
      `;
    }

    applyPreviewMode();
    if (!previewModal.open) previewModal.showModal();
  }

  function closePreviewModal(): void {
    activePreviewJobId = null;
    livePreviewImage = null;
    if (previewModal?.open) previewModal.close();
  }

  // --- Modal de ajustes individuales por imagen ---
  function openOverrideModal(jobId: string): void {
    const job = jobs.find((j) => j.id === jobId);
    if (!job || !overrideModal) return;

    activeOverrideJobId = job.id;
    if (overrideModalFile) overrideModalFile.textContent = job.name;
    const ov = job.overrides ?? {};

    if (ovFormat) ovFormat.value = ov.format ?? '';
    if (ovRatio) ovRatio.value = ov.aspectRatio ?? '';
    if (ovQuality) ovQuality.value = ov.quality ? String(ov.quality) : '';
    if (ovTargetKb) ovTargetKb.value = ov.targetSizeKB ? String(ov.targetSizeKB) : '';
    if (ovMaxWidth) ovMaxWidth.value = ov.maxWidth ? String(ov.maxWidth) : '';
    if (ovMaxHeight) ovMaxHeight.value = ov.maxHeight ? String(ov.maxHeight) : '';
    if (ovCustomName) ovCustomName.value = ov.customBaseName ?? '';

    overrideModal.showModal();
  }

  overrideModalClose?.addEventListener('click', () => overrideModal?.close());
  overrideCancelBtn?.addEventListener('click', () => overrideModal?.close());
  overrideModal?.addEventListener('click', (evt) => {
    if (evt.target === overrideModal) overrideModal.close();
  });

  overrideResetBtn?.addEventListener('click', () => {
    if (!activeOverrideJobId) return;
    const job = jobs.find((j) => j.id === activeOverrideJobId);
    if (job) {
      job.overrides = null;
      renderJobRow(job);
    }
    overrideModal?.close();
  });

  overrideForm?.addEventListener('submit', (evt) => {
    evt.preventDefault();
    if (!activeOverrideJobId) return;
    const job = jobs.find((j) => j.id === activeOverrideJobId);
    if (!job) return;

    const overrides: JobOverrides = {};
    if (ovFormat?.value) overrides.format = ovFormat.value as OutputFormat;
    if (ovRatio?.value) overrides.aspectRatio = ovRatio.value as AspectRatioOption;

    const q = Number.parseInt(ovQuality?.value ?? '', 10);
    if (Number.isFinite(q) && q >= 1 && q <= 100) overrides.quality = q;

    const kb = Number.parseInt(ovTargetKb?.value ?? '', 10);
    if (Number.isFinite(kb) && kb > 0) overrides.targetSizeKB = kb;

    const mw = Number.parseInt(ovMaxWidth?.value ?? '', 10);
    if (Number.isFinite(mw) && mw > 0) overrides.maxWidth = mw;

    const mh = Number.parseInt(ovMaxHeight?.value ?? '', 10);
    if (Number.isFinite(mh) && mh > 0) overrides.maxHeight = mh;

    const customName = ovCustomName?.value.trim();
    if (customName) overrides.customBaseName = customName;

    job.overrides = Object.keys(overrides).length > 0 ? overrides : null;
    renderJobRow(job);
    overrideModal?.close();
  });

  // --- Eventos de entrada de archivos / carpetas / portapapeles ---
  const openFilePicker = () => fileInput?.click();
  headerAddBtn?.addEventListener('click', openFilePicker);
  dropZoneBrowseBtn?.addEventListener('click', openFilePicker);
  emptyBrowseBtn?.addEventListener('click', openFilePicker);
  dropZoneFolderBtn?.addEventListener('click', () => folderInput?.click());

  fileInput?.addEventListener('change', () => {
    if (fileInput.files) {
      addFiles(fileInput.files);
      fileInput.value = '';
    }
  });

  folderInput?.addEventListener('change', () => {
    if (folderInput.files) {
      addFiles(folderInput.files);
      folderInput.value = '';
    }
  });

  // Pegar imágenes desde el portapapeles (Ctrl+V / Cmd+V)
  window.addEventListener('paste', (evt) => {
    const target = evt.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    ) {
      return;
    }

    const items = Array.from(evt.clipboardData?.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          const ext = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
          const named =
            file.name && file.name !== 'image.png'
              ? file
              : new File([file], `captura-${Date.now()}.${ext}`, { type: file.type });
          imageFiles.push(named);
        }
      }
    }

    if (imageFiles.length > 0) {
      evt.preventDefault();
      addFiles(imageFiles);
    }
  });

  if (dropZone) {
    ['dragenter', 'dragover'].forEach((evtName) => {
      dropZone.addEventListener(evtName, (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        dropZone.classList.add('dropzone-active');
      });
    });

    ['dragleave', 'drop'].forEach((evtName) => {
      dropZone.addEventListener(evtName, (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        dropZone.classList.remove('dropzone-active');
      });
    });

    dropZone.addEventListener('drop', (evt) => {
      const dt = (evt as DragEvent).dataTransfer;
      if (!dt) return;
      void extractDroppedFiles(dt).then((entries) => addEntries(entries));
    });
  }

  validationDismissBtn?.addEventListener('click', () => {
    validationMessages = [];
    renderValidationBanner();
  });

  // --- Eventos de preajustes integrados y propios ---
  document.querySelectorAll<HTMLButtonElement>('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = PRESETS.find((p) => p.id === btn.dataset.presetId);
      if (!preset) return;
      config = {
        ...config,
        ...preset.config,
        watermark: { ...config.watermark },
        responsiveWidths: [...config.responsiveWidths],
      };
      activePresetId = preset.id;
      persistConfig();
      syncControlsUI();
    });
  });

  btnToggleSavePreset?.addEventListener('click', () => {
    savePresetForm?.classList.toggle('hidden');
    if (!savePresetForm?.classList.contains('hidden')) {
      inputPresetName?.focus();
    }
  });

  const handleSaveCustomPreset = () => {
    const label = inputPresetName?.value.trim() ?? '';
    if (!label) return;
    const id = `custom-${Date.now()}`;
    const newPreset: PresetDefinition = {
      id,
      label,
      description: buildPresetDescription(config),
      config: cloneConfig(config),
      isCustom: true,
    };
    customPresets = [...customPresets, newPreset];
    saveCustomPresets(customPresets);
    activePresetId = id;
    if (inputPresetName) inputPresetName.value = '';
    savePresetForm?.classList.add('hidden');
    syncControlsUI();
  };

  btnSavePresetConfirm?.addEventListener('click', handleSaveCustomPreset);
  inputPresetName?.addEventListener('keydown', (evt) => {
    if (evt.key === 'Enter') {
      evt.preventDefault();
      handleSaveCustomPreset();
    }
  });

  customPresetsList?.addEventListener('click', (evt) => {
    const target = evt.target as HTMLElement;
    const delBtn = target.closest<HTMLButtonElement>('button[data-delete-preset-id]');
    if (delBtn) {
      const id = delBtn.dataset.deletePresetId;
      customPresets = customPresets.filter((p) => p.id !== id);
      saveCustomPresets(customPresets);
      if (activePresetId === id) activePresetId = null;
      syncControlsUI();
      return;
    }

    const applyBtn = target.closest<HTMLButtonElement>('button[data-custom-preset-id]');
    if (applyBtn) {
      const preset = customPresets.find((p) => p.id === applyBtn.dataset.customPresetId);
      if (!preset) return;
      config = {
        ...cloneConfig(config),
        ...preset.config,
        watermark: { ...config.watermark, ...(preset.config.watermark ?? {}) },
        responsiveWidths: preset.config.responsiveWidths
          ? [...preset.config.responsiveWidths]
          : [],
      };
      activePresetId = preset.id;
      persistConfig();
      syncControlsUI();
    }
  });

  // --- Eventos de controles globales ---
  document.querySelectorAll<HTMLButtonElement>('.format-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const format = btn.dataset.format as OutputFormat | undefined;
      if (!format) return;
      config.format = format;
      if (format === 'image/avif' && config.mode === 'auto') {
        config.mode = 'wasm-hq';
      }
      markConfigChanged();
    });
  });

  qualityInput?.addEventListener('input', () => {
    const val = Number(qualityInput.value);
    if (!Number.isFinite(val)) return;
    config.quality = Math.min(100, Math.max(1, Math.round(val)));
    if (qualityValue) qualityValue.textContent = `${config.quality} %`;
    activePresetId = null;
    persistConfig();
  });

  targetKbInput?.addEventListener('input', () => {
    const val = Number.parseInt(targetKbInput.value, 10);
    config.targetSizeKB = Number.isFinite(val) && val > 0 ? val : null;
    activePresetId = null;
    persistConfig();
  });

  oxipngInput?.addEventListener('change', () => {
    config.oxipngEnabled = oxipngInput.checked;
    updateEngineHint();
    persistConfig();
  });

  document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as CompressionMode | undefined;
      if (!mode) return;
      config.mode = mode;
      markConfigChanged();
    });
  });

  maxWidthInput?.addEventListener('input', () => {
    const val = Number.parseInt(maxWidthInput.value, 10);
    config.maxWidth = Number.isFinite(val) && val > 0 ? val : null;
    activePresetId = null;
    persistConfig();
  });

  maxHeightInput?.addEventListener('input', () => {
    const val = Number.parseInt(maxHeightInput.value, 10);
    config.maxHeight = Number.isFinite(val) && val > 0 ? val : null;
    activePresetId = null;
    persistConfig();
  });

  noUpscaleInput?.addEventListener('change', () => {
    config.noUpscale = noUpscaleInput.checked;
    activePresetId = null;
    persistConfig();
  });

  responsiveInput?.addEventListener('input', () => {
    config.responsiveWidths = parseResponsiveWidths(responsiveInput.value);
    activePresetId = null;
    persistConfig();
  });

  document.querySelectorAll<HTMLButtonElement>('.ratio-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ratio = btn.dataset.ratio as AspectRatioOption | undefined;
      if (!ratio) return;
      config.aspectRatio = ratio;
      markConfigChanged();
    });
  });

  wmEnabledInput?.addEventListener('change', () => {
    config.watermark.enabled = wmEnabledInput.checked;
    wmFields?.classList.toggle('hidden', !config.watermark.enabled);
    persistConfig();
  });

  wmTextInput?.addEventListener('input', () => {
    config.watermark.text = wmTextInput.value;
    persistConfig();
  });

  document.querySelectorAll<HTMLButtonElement>('.wm-pos-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pos = btn.dataset.wmPos as WatermarkPosition | undefined;
      if (!pos) return;
      config.watermark.position = pos;
      persistConfig();
      syncControlsUI();
    });
  });

  wmSizeInput?.addEventListener('input', () => {
    const val = Number(wmSizeInput.value);
    if (!Number.isFinite(val)) return;
    config.watermark.relativeSize = val;
    if (wmSizeValue) wmSizeValue.textContent = `${val} %`;
    persistConfig();
  });

  wmOpacityInput?.addEventListener('input', () => {
    const val = Number(wmOpacityInput.value);
    if (!Number.isFinite(val)) return;
    config.watermark.opacity = val;
    if (wmOpacityValue) wmOpacityValue.textContent = `${val} %`;
    persistConfig();
  });

  preserveExifInput?.addEventListener('change', () => {
    config.preserveExif = preserveExifInput.checked;
    persistConfig();
  });

  templateInput?.addEventListener('input', () => {
    config.filenameTemplate = templateInput.value || '{nombre}{sufijo}';
    persistConfig();
  });

  suffixInput?.addEventListener('input', () => {
    config.filenameSuffix = suffixInput.value;
    persistConfig();
  });

  concurrencySelect?.addEventListener('change', () => {
    const val = Number.parseInt(concurrencySelect.value, 10);
    config.concurrency = Number.isFinite(val) ? Math.min(4, Math.max(1, val)) : 1;
    pool.setConcurrency(config.concurrency);
    persistConfig();
  });

  // --- Acciones de barra superior de cola ---
  processBtn?.addEventListener('click', handleProcessBatch);
  cancelBtn?.addEventListener('click', handleCancelBatch);
  saveDirBtn?.addEventListener('click', () => void handleSaveToDirectory());
  downloadZipBtn?.addEventListener('click', () => void handleDownloadZip());
  clearBtn?.addEventListener('click', handleClearQueue);

  queueBody?.addEventListener('click', (evt) => {
    const btn = (evt.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const jobId = btn.dataset.jobId;
    if (!jobId) return;

    if (action === 'remove') {
      handleRemoveJob(jobId);
    } else if (action === 'preview') {
      openComparePreviewModal(jobId);
    } else if (action === 'preview-live') {
      openLivePreviewModal(jobId);
    } else if (action === 'override') {
      openOverrideModal(jobId);
    } else if (action === 'download') {
      const job = jobs.find((j) => j.id === jobId);
      if (job?.result) triggerBlobDownload(job.result.blob, job.result.outputName);
    } else if (action === 'retry') {
      const job = jobs.find((j) => j.id === jobId);
      if (job && !isProcessing) void runJobs([job]);
    }
  });

  // --- Eventos del modal (comparador + punto focal en vivo + copiar srcset) ---
  previewCloseBtn?.addEventListener('click', closePreviewModal);
  previewModal?.addEventListener('click', (evt) => {
    if (evt.target === previewModal) closePreviewModal();
  });
  previewModal?.addEventListener('cancel', () => {
    activePreviewJobId = null;
    livePreviewImage = null;
  });

  previewDownloadBtn?.addEventListener('click', () => {
    if (!activePreviewJobId) return;
    const job = jobs.find((j) => j.id === activePreviewJobId);
    if (job?.result) triggerBlobDownload(job.result.blob, job.result.outputName);
  });

  previewProcessOneBtn?.addEventListener('click', () => {
    if (!activePreviewJobId || isProcessing) return;
    const job = jobs.find((j) => j.id === activePreviewJobId);
    closePreviewModal();
    if (job) void runJobs([job]);
  });

  btnCopySrcset?.addEventListener('click', async () => {
    const snippet = srcsetCodeBlock?.textContent ?? '';
    if (!snippet) return;
    try {
      await navigator.clipboard.writeText(snippet);
      const prev = btnCopySrcset.textContent;
      btnCopySrcset.textContent = 'Copiado';
      setTimeout(() => {
        if (btnCopySrcset) btnCopySrcset.textContent = prev;
      }, 1800);
    } catch {
      // Fallback si clipboard no está permitido
    }
  });

  btnResetFocal?.addEventListener('click', () => {
    if (!activePreviewJobId) return;
    const job = jobs.find((j) => j.id === activePreviewJobId);
    if (!job) return;
    job.focalPoint = { ...DEFAULT_FOCAL_POINT };
    renderLivePreviewCanvas();
    renderJobRow(job);
  });

  // Arrastrar para ajustar el punto focal en vista previa en vivo
  let focalStartX = 0;
  let focalStartY = 0;
  let focalOriginX = 0.5;
  let focalOriginY = 0.5;

  liveCanvasWrap?.addEventListener('pointerdown', (evt) => {
    if (previewViewType !== 'live' || !activePreviewJobId) return;
    const job = jobs.find((j) => j.id === activePreviewJobId);
    if (!job) return;
    isDraggingFocal = true;
    focalStartX = evt.clientX;
    focalStartY = evt.clientY;
    focalOriginX = job.focalPoint.x;
    focalOriginY = job.focalPoint.y;
    liveCanvasWrap.setPointerCapture(evt.pointerId);
    renderLivePreviewCanvas();
  });

  liveCanvasWrap?.addEventListener('pointermove', (evt) => {
    if (!isDraggingFocal || !activePreviewJobId || !liveCanvas) return;
    const job = jobs.find((j) => j.id === activePreviewJobId);
    if (!job) return;
    const rect = liveCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    // Arrastrar a la derecha desplaza la ventana de recorte hacia la izquierda (sensación natural)
    const dx = ((evt.clientX - focalStartX) / rect.width) * -1.4;
    const dy = ((evt.clientY - focalStartY) / rect.height) * -1.4;
    job.focalPoint = clampFocalPoint({
      x: focalOriginX + dx,
      y: focalOriginY + dy,
    });
    renderLivePreviewCanvas();
  });

  const endFocalDrag = () => {
    if (!isDraggingFocal) return;
    isDraggingFocal = false;
    if (activePreviewJobId) {
      const job = jobs.find((j) => j.id === activePreviewJobId);
      if (job) renderJobRow(job);
    }
    renderLivePreviewCanvas();
  };
  liveCanvasWrap?.addEventListener('pointerup', endFocalDrag);
  liveCanvasWrap?.addEventListener('pointercancel', endFocalDrag);

  document.querySelectorAll<HTMLButtonElement>('.preview-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.previewMode as 'split' | 'original' | 'processed' | undefined;
      if (!mode) return;
      previewMode = mode;
      applyPreviewMode();
    });
  });

  compareStage?.addEventListener('pointerdown', (evt) => {
    if (previewMode !== 'split' || previewViewType !== 'compare') return;
    isDraggingDivider = true;
    compareStage.setPointerCapture(evt.pointerId);
    updateSplitFromClientX(evt.clientX);
  });

  compareStage?.addEventListener('pointermove', (evt) => {
    if (!isDraggingDivider) return;
    updateSplitFromClientX(evt.clientX);
  });

  const endDrag = () => {
    isDraggingDivider = false;
  };
  compareStage?.addEventListener('pointerup', endDrag);
  compareStage?.addEventListener('pointercancel', endDrag);

  compareDivider?.addEventListener('keydown', (evt) => {
    if (evt.key === 'ArrowLeft') {
      evt.preventDefault();
      splitPercent = Math.max(0, splitPercent - 5);
      previewMode = 'split';
      applyPreviewMode();
    } else if (evt.key === 'ArrowRight') {
      evt.preventDefault();
      splitPercent = Math.min(100, splitPercent + 5);
      previewMode = 'split';
      applyPreviewMode();
    }
  });

  syncControlsUI();
  renderQueue();
}
