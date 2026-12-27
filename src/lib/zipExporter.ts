import { zip, type AsyncZippable } from 'fflate';
import type { ImageJob, OutputVariant } from './types';

function deduplicatePath(relativePath: string, used: Set<string>): string {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!used.has(normalized.toLowerCase())) {
    used.add(normalized.toLowerCase());
    return normalized;
  }

  const lastSlash = normalized.lastIndexOf('/');
  const folder = lastSlash >= 0 ? normalized.slice(0, lastSlash + 1) : '';
  const filename = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const lastDot = filename.lastIndexOf('.');
  const base = lastDot > 0 ? filename.slice(0, lastDot) : filename;
  const ext = lastDot > 0 ? filename.slice(lastDot) : '';

  let counter = 2;
  let candidate = `${folder}${base}-${counter}${ext}`;
  while (used.has(candidate.toLowerCase())) {
    counter += 1;
    candidate = `${folder}${base}-${counter}${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function collectAllVariants(jobs: ImageJob[]): OutputVariant[] {
  const items: OutputVariant[] = [];
  for (const job of jobs) {
    if (job.status !== 'done' || !job.result) continue;
    if (job.result.variants.length > 0) {
      items.push(...job.result.variants);
    } else {
      items.push({
        blob: job.result.blob,
        outputName: job.result.outputName,
        relativePath: job.result.relativePath,
        mimeType: job.result.mimeType,
        width: job.result.outputDimensions.width,
        height: job.result.outputDimensions.height,
        outputSize: job.result.outputSize,
        savingsPercent: job.result.savingsPercent,
        qualityUsed: job.result.qualityUsed,
      });
    }
  }
  return items;
}

export async function buildZipBlob(
  jobs: ImageJob[],
  onProgress?: (percent: number) => void,
): Promise<Blob> {
  const variants = collectAllVariants(jobs);
  if (variants.length === 0) {
    throw new Error('No hay imágenes procesadas para incluir en el ZIP.');
  }

  const files: AsyncZippable = {};
  const usedPaths = new Set<string>();

  for (let i = 0; i < variants.length; i += 1) {
    const variant = variants[i];
    const uniquePath = deduplicatePath(variant.relativePath, usedPaths);
    const buffer = await variant.blob.arrayBuffer();
    files[uniquePath] = [new Uint8Array(buffer), { level: 0 }];
    onProgress?.(Math.round(((i + 1) / variants.length) * 85));
  }

  return await new Promise<Blob>((resolve, reject) => {
    zip(files, { level: 0 }, (err, data) => {
      if (err) {
        reject(new Error('No se pudo generar el archivo ZIP.'));
        return;
      }
      onProgress?.(100);
      resolve(new Blob([new Uint8Array(data)], { type: 'application/zip' }));
    });
  });
}

export function supportsDirectorySave(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

interface DirectoryPickerHandle {
  getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<DirectoryPickerHandle>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
}

export async function saveJobsToDirectory(
  jobs: ImageJob[],
  onProgress?: (saved: number, total: number) => void,
): Promise<number> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: 'readwrite' }) => Promise<DirectoryPickerHandle>;
    }
  ).showDirectoryPicker;

  if (!picker) {
    throw new Error('Tu navegador no admite guardar directamente en una carpeta.');
  }

  const variants = collectAllVariants(jobs);
  if (variants.length === 0) {
    throw new Error('No hay imágenes procesadas para guardar.');
  }

  const rootDir = await picker({ mode: 'readwrite' });
  const usedPaths = new Set<string>();
  let savedCount = 0;

  for (const variant of variants) {
    const uniquePath = deduplicatePath(variant.relativePath, usedPaths);
    const segments = uniquePath.split('/').filter(Boolean);
    const filename = segments.pop()!;

    let currentDir = rootDir;
    for (const folder of segments) {
      currentDir = await currentDir.getDirectoryHandle(folder, { create: true });
    }

    const fileHandle = await currentDir.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(variant.blob);
    await writable.close();

    savedCount += 1;
    onProgress?.(savedCount, variants.length);
  }

  return savedCount;
}
