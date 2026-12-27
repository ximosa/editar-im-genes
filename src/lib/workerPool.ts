import { processImageBuffer } from './imageProcessor';
import type {
  JobExecutionMeta,
  OutputVariant,
  ProcessingConfig,
  ProcessingResult,
  ProgressUpdate,
  WorkerOutgoingMessage,
} from './types';

interface QueuedTask {
  jobId: string;
  file: File;
  fileType: string;
  config: ProcessingConfig;
  meta: JobExecutionMeta;
  onProgress: (update: ProgressUpdate) => void;
  resolve: (result: ProcessingResult) => void;
  reject: (err: Error & { cancelled?: boolean }) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentJobId: string | null;
}

export class ImageWorkerPool {
  private slots: WorkerSlot[] = [];
  private queue: QueuedTask[] = [];
  private maxConcurrency = 1;
  private workerSupported: boolean | null = null;
  private activeTasks = new Map<string, QueuedTask>();
  private cancelled = false;
  private fallbackActiveCount = 0;

  constructor(concurrency = 1) {
    this.maxConcurrency = Math.min(4, Math.max(1, concurrency));
  }

  public setConcurrency(concurrency: number): void {
    this.maxConcurrency = Math.min(4, Math.max(1, Math.round(concurrency)));
  }

  public isUsingMainThreadFallback(): boolean {
    return this.workerSupported === false;
  }

  private async ensureCapability(): Promise<boolean> {
    if (this.workerSupported !== null) return this.workerSupported;

    if (typeof Worker === 'undefined') {
      this.workerSupported = false;
      return false;
    }

    try {
      const testWorker = new Worker(new URL('../workers/image.worker.ts', import.meta.url), {
        type: 'module',
      });

      const supportsOffscreen = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        const onMsg = (event: MessageEvent<WorkerOutgoingMessage>) => {
          if (event.data.type === 'capabilities') {
            clearTimeout(timer);
            testWorker.removeEventListener('message', onMsg);
            resolve(event.data.offscreenCanvas);
          }
        };
        testWorker.addEventListener('message', onMsg);
        testWorker.addEventListener('error', () => {
          clearTimeout(timer);
          resolve(false);
        });
        testWorker.postMessage({ type: 'probe' });
      });

      if (supportsOffscreen) {
        this.workerSupported = true;
        this.attachWorkerListeners(testWorker);
        this.slots.push({ worker: testWorker, busy: false, currentJobId: null });
      } else {
        testWorker.terminate();
        this.workerSupported = false;
      }
      return this.workerSupported;
    } catch {
      this.workerSupported = false;
      return false;
    }
  }

  private createWorkerSlot(): WorkerSlot {
    const worker = new Worker(new URL('../workers/image.worker.ts', import.meta.url), {
      type: 'module',
    });
    const slot: WorkerSlot = { worker, busy: false, currentJobId: null };
    this.attachWorkerListeners(worker);
    this.slots.push(slot);
    return slot;
  }

  private attachWorkerListeners(worker: Worker): void {
    worker.addEventListener('message', (event: MessageEvent<WorkerOutgoingMessage>) => {
      const msg = event.data;
      if (msg.type === 'capabilities') return;

      const task = this.activeTasks.get(msg.jobId);
      if (!task) return;

      if (msg.type === 'progress') {
        task.onProgress({ progress: msg.progress, stageLabel: msg.stageLabel });
        return;
      }

      this.activeTasks.delete(msg.jobId);
      const slot = this.slots.find((s) => s.worker === worker);
      if (slot) {
        slot.busy = false;
        slot.currentJobId = null;
      }

      if (msg.type === 'done') {
        const blob = new Blob([new Uint8Array(msg.resultBuffer)], { type: msg.mimeType });
        const variants: OutputVariant[] = msg.variants.map((v) => ({
          blob: new Blob([new Uint8Array(v.buffer)], { type: v.mimeType }),
          outputName: v.outputName,
          relativePath: v.relativePath,
          mimeType: v.mimeType,
          width: v.width,
          height: v.height,
          outputSize: v.outputSize,
          savingsPercent: v.savingsPercent,
          qualityUsed: v.qualityUsed,
        }));

        task.resolve({
          blob,
          outputName: msg.outputName,
          relativePath: msg.relativePath,
          mimeType: msg.mimeType,
          originalSize: msg.originalSize,
          outputSize: msg.outputSize,
          originalDimensions: msg.originalDimensions,
          outputDimensions: msg.outputDimensions,
          savingsPercent: msg.savingsPercent,
          engineUsed: msg.engineUsed,
          durationMs: msg.durationMs,
          qualityUsed: msg.qualityUsed,
          exifPreserved: msg.exifPreserved,
          usedMainThreadFallback: false,
          variants,
        });
      } else if (msg.type === 'error') {
        const error = new Error(msg.error) as Error & { cancelled?: boolean };
        error.cancelled = msg.cancelled;
        task.reject(error);
      }

      void this.pump();
    });

    worker.addEventListener('error', (event) => {
      const slot = this.slots.find((s) => s.worker === worker);
      if (!slot || !slot.currentJobId) return;
      const task = this.activeTasks.get(slot.currentJobId);
      this.activeTasks.delete(slot.currentJobId);
      slot.busy = false;
      slot.currentJobId = null;

      if (task) {
        const err = new Error(
          event.message || 'Fallo interno del Web Worker al procesar la imagen.',
        ) as Error & { cancelled?: boolean };
        task.reject(err);
      }
      void this.pump();
    });
  }

  public enqueue(
    jobId: string,
    file: File,
    fileType: string,
    config: ProcessingConfig,
    meta: JobExecutionMeta,
    onProgress: (update: ProgressUpdate) => void,
  ): Promise<ProcessingResult> {
    this.cancelled = false;

    return new Promise((resolve, reject) => {
      this.queue.push({ jobId, file, fileType, config, meta, onProgress, resolve, reject });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.cancelled || this.queue.length === 0) return;

    const canUseWorker = await this.ensureCapability();
    if (this.cancelled) {
      this.flushCancelledQueue();
      return;
    }

    if (!canUseWorker) {
      this.pumpMainThreadFallback();
      return;
    }

    while (this.queue.length > 0) {
      let slot = this.slots.find((s) => !s.busy);
      if (!slot && this.slots.length < this.maxConcurrency) {
        slot = this.createWorkerSlot();
      }
      if (!slot) break;

      const task = this.queue.shift()!;
      slot.busy = true;
      slot.currentJobId = task.jobId;
      this.activeTasks.set(task.jobId, task);

      void this.dispatchToSlot(slot, task);
    }
  }

  private async dispatchToSlot(slot: WorkerSlot, task: QueuedTask): Promise<void> {
    try {
      const fileBuffer = await task.file.arrayBuffer();
      if (this.cancelled || !this.activeTasks.has(task.jobId)) {
        slot.busy = false;
        slot.currentJobId = null;
        return;
      }
      slot.worker.postMessage(
        {
          type: 'process',
          jobId: task.jobId,
          fileName: task.file.name,
          fileBuffer,
          fileType: task.fileType,
          config: task.config,
          meta: task.meta,
        },
        [fileBuffer],
      );
    } catch (err) {
      this.activeTasks.delete(task.jobId);
      slot.busy = false;
      slot.currentJobId = null;
      const error = new Error(
        err instanceof Error ? err.message : 'No se pudo leer el archivo desde el disco.',
      ) as Error & { cancelled?: boolean };
      task.reject(error);
      void this.pump();
    }
  }

  private pumpMainThreadFallback(): void {
    while (this.queue.length > 0 && this.fallbackActiveCount < 1) {
      const task = this.queue.shift()!;
      this.fallbackActiveCount += 1;
      this.activeTasks.set(task.jobId, task);

      void (async () => {
        try {
          const fileBuffer = await task.file.arrayBuffer();
          // Fallback Canvas puro: no importa wasmEngine para evitar duplicar .wasm en dist/
          const result = await processImageBuffer({
            fileName: task.file.name,
            fileBuffer,
            fileType: task.fileType,
            config: task.config,
            meta: task.meta,
            preferOffscreen: false,
            usedMainThreadFallback: true,
            isCancelled: () => this.cancelled,
            onProgress: task.onProgress,
          });
          this.activeTasks.delete(task.jobId);
          task.resolve(result);
        } catch (err) {
          this.activeTasks.delete(task.jobId);
          const error = (err instanceof Error
            ? err
            : new Error('Error al procesar la imagen en el navegador.')) as Error & {
            cancelled?: boolean;
          };
          error.cancelled = this.cancelled || error.name === 'AbortError';
          task.reject(error);
        } finally {
          this.fallbackActiveCount -= 1;
          if (!this.cancelled && this.queue.length > 0) {
            this.pumpMainThreadFallback();
          }
        }
      })();
    }
  }

  private flushCancelledQueue(): void {
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      const err = new Error('Cancelado por el usuario.') as Error & { cancelled?: boolean };
      err.cancelled = true;
      task.reject(err);
    }
  }

  public cancelAll(): void {
    this.cancelled = true;
    this.flushCancelledQueue();

    for (const slot of this.slots) {
      if (slot.busy && slot.currentJobId) {
        const task = this.activeTasks.get(slot.currentJobId);
        this.activeTasks.delete(slot.currentJobId);
        if (task) {
          const err = new Error('Cancelado por el usuario.') as Error & { cancelled?: boolean };
          err.cancelled = true;
          task.reject(err);
        }
      }
      slot.worker.terminate();
    }
    this.slots = [];
  }

  public dispose(): void {
    this.cancelAll();
  }
}
