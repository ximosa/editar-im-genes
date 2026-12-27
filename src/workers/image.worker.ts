/// <reference lib="webworker" />

import { supportsOffscreenCanvas } from '../lib/engines/canvasEngine';
import {
  decodeAvifWasm,
  encodeAvifWasm,
  encodeWebpWasm,
  optimizePngOxipng,
} from '../lib/engines/wasmEngine';
import { processImageBuffer, type WasmAdapters } from '../lib/imageProcessor';
import type {
  SerializedOutputVariant,
  WorkerIncomingMessage,
  WorkerOutgoingMessage,
} from '../lib/types';

const ctx = self as DedicatedWorkerGlobalScope;
const cancelledJobs = new Set<string>();
let globalCancelEpoch = 0;

// Solo el worker importa wasmEngine para evitar duplicar binarios .wasm en el bundle principal
const wasmAdapters: WasmAdapters = {
  encodeAvifWasm,
  decodeAvifWasm,
  encodeWebpWasm,
  optimizePngOxipng,
};

function post(message: WorkerOutgoingMessage, transfer: Transferable[] = []): void {
  ctx.postMessage(message, transfer);
}

ctx.addEventListener('message', async (event: MessageEvent<WorkerIncomingMessage>) => {
  const message = event.data;

  if (message.type === 'probe') {
    post({
      type: 'capabilities',
      offscreenCanvas: supportsOffscreenCanvas(),
    });
    return;
  }

  if (message.type === 'cancel') {
    if (message.jobId) {
      cancelledJobs.add(message.jobId);
    } else {
      globalCancelEpoch += 1;
    }
    return;
  }

  if (message.type === 'process') {
    const startEpoch = globalCancelEpoch;
    cancelledJobs.delete(message.jobId);

    const isCancelled = () =>
      cancelledJobs.has(message.jobId) || startEpoch !== globalCancelEpoch;

    try {
      const result = await processImageBuffer({
        fileName: message.fileName,
        fileBuffer: message.fileBuffer,
        fileType: message.fileType,
        config: message.config,
        meta: message.meta,
        preferOffscreen: true,
        wasmAdapters,
        isCancelled,
        onProgress: (update) => {
          post({
            type: 'progress',
            jobId: message.jobId,
            progress: update.progress,
            stageLabel: update.stageLabel,
          });
        },
      });

      if (isCancelled()) {
        post({
          type: 'error',
          jobId: message.jobId,
          error: 'Cancelado por el usuario.',
          cancelled: true,
        });
        return;
      }

      const resultBuffer = await result.blob.arrayBuffer();
      const transfers: Transferable[] = [resultBuffer];
      const serializedVariants: SerializedOutputVariant[] = [];

      for (const variant of result.variants) {
        const buffer = await variant.blob.arrayBuffer();
        transfers.push(buffer);
        serializedVariants.push({
          buffer,
          outputName: variant.outputName,
          relativePath: variant.relativePath,
          mimeType: variant.mimeType,
          width: variant.width,
          height: variant.height,
          outputSize: variant.outputSize,
          savingsPercent: variant.savingsPercent,
          qualityUsed: variant.qualityUsed,
        });
      }

      post(
        {
          type: 'done',
          jobId: message.jobId,
          resultBuffer,
          mimeType: result.mimeType,
          outputName: result.outputName,
          relativePath: result.relativePath,
          originalSize: result.originalSize,
          outputSize: result.outputSize,
          originalDimensions: result.originalDimensions,
          outputDimensions: result.outputDimensions,
          savingsPercent: result.savingsPercent,
          engineUsed: result.engineUsed,
          durationMs: result.durationMs,
          qualityUsed: result.qualityUsed,
          exifPreserved: result.exifPreserved,
          variants: serializedVariants,
        },
        transfers,
      );
    } catch (err) {
      const cancelled =
        isCancelled() || (err instanceof Error && err.name === 'AbortError');
      post({
        type: 'error',
        jobId: message.jobId,
        error: cancelled
          ? 'Cancelado por el usuario.'
          : err instanceof Error
            ? err.message
            : 'Error inesperado al procesar la imagen.',
        cancelled,
      });
    } finally {
      cancelledJobs.delete(message.jobId);
    }
  }
});
