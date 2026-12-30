import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';

export type Stage = 'loading' | 'reading' | 'stretching' | 'packaging' | 'done';

export interface ProgressUpdate {
  stage: Stage;
  percent: number;
  detail?: string;
}

export interface StretchResult {
  blob: Blob;
  filename: string;
  width: number;
  height: number;
}

export type TargetHeight = 1080 | 720;

export interface StretchOptions {
  keepAudio: boolean;
  /** Output height: 1920 (1080x1920) or 1280 (720x1280). Always 9:16. */
  height?: TargetHeight;
}

export interface StretchSize {
  width: number;
  height: number;
}

export const SIZES: Record<TargetHeight, StretchSize> = {
  1080: { width: 1080, height: 1920 },
  720: { width: 720, height: 1280 },
};

export const OUTPUT_WIDTH = 1080;
export const OUTPUT_HEIGHT = 1920;

const MOUNT_POINT = '/source';
const OUTPUT_FILE = 'stretched.mp4';
const CORE_PATH = 'ffmpeg/st/ffmpeg-core';

interface CoreManifest {
  wasmParts: string[];
  totalBytes: number;
}

function coreUrl(): string {
  return new URL(`${import.meta.env.BASE_URL}${CORE_PATH}`, window.location.href).href;
}

let ffmpegInstance: FFmpeg | null = null;
let coreCache: { coreURL: string; wasmURL: string } | null = null;

/**
 * Hosts with a 25 MiB per-file cap (Cloudflare Pages) cannot ship the 32 MB
 * core in one piece, so the build can slice it into chunks listed in
 * `parts.json`. The chunks are stitched back into a WASM blob here.
 */
async function fetchSplitWasm(
  base: string,
  onProgress: (p: ProgressUpdate) => void,
): Promise<string | null> {
  const manifestUrl = `${base.replace(/\/ffmpeg-core$/, '')}/parts.json`;
  let manifest: CoreManifest | null = null;
  try {
    const res = await fetch(manifestUrl, { cache: 'force-cache' });
    // SPA fallbacks happily answer 200 with index.html, so check the type.
    if (res.ok && (res.headers.get('content-type') ?? '').includes('json')) {
      manifest = (await res.json()) as CoreManifest;
    }
  } catch {
    /* not a split build */
  }
  if (!manifest?.wasmParts?.length || !manifest.totalBytes) return null;

  const dir = manifestUrl.replace(/\/parts\.json$/, '');
  const buffers: BlobPart[] = [];
  let received = 0;

  for (const part of manifest.wasmParts) {
    const res = await fetch(`${dir}/${part}`);
    if (!res.ok || !res.body) throw new Error(`Missing engine chunk ${part} (${res.status})`);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let partBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      partBytes += value.length;
      received += value.length;
      const ratio = Math.min(1, received / manifest.totalBytes);
      onProgress({
        stage: 'loading',
        percent: 5 + Math.round(ratio * 9),
        detail: `Fetching video engine · ${Math.round(ratio * 100)}%`,
      });
    }
    buffers.push(new Blob(chunks as unknown as BlobPart[]));
  }

  return URL.createObjectURL(new Blob(buffers, { type: 'application/wasm' }));
}

async function loadCoreBlobs(onProgress: (p: ProgressUpdate) => void) {
  if (coreCache) return coreCache;

  const base = coreUrl();

  onProgress({ stage: 'loading', percent: 2, detail: 'Fetching video engine' });
  const coreURL = await toBlobURL(`${base}.js`, 'text/javascript', true, (e) => {
    if (e.total > 0) {
      onProgress({ stage: 'loading', percent: 2 + Math.round((e.received / e.total) * 3) });
    }
  });

  let wasmURL = await fetchSplitWasm(base, onProgress).catch((err) => {
    console.warn('[stretchstudio] Chunked engine fetch failed, trying the single file:', err);
    return null;
  });

  if (!wasmURL) {
    onProgress({ stage: 'loading', percent: 5, detail: 'Fetching video engine · 0%' });
    wasmURL = await toBlobURL(`${base}.wasm`, 'application/wasm', true, (e) => {
      if (e.total > 0) {
        const pct = Math.round((e.received / e.total) * 100);
        onProgress({
          stage: 'loading',
          percent: 5 + Math.round((e.received / e.total) * 9),
          detail: `Fetching video engine · ${pct}%`,
        });
      }
    });
  }

  coreCache = { coreURL, wasmURL };
  return coreCache;
}

function createFFmpeg(onProgress: (p: ProgressUpdate) => void, logSink: string[]): FFmpeg {
  const ffmpeg = new FFmpeg();
  const dev = Boolean(import.meta.env.DEV);
  let lastPercent = -1;

  // FFmpeg is chatty: this fires for every stderr line. Keep a short ring
  // buffer for error reporting, but stay off the console in production —
  // on phones that allocation churn is real work during a transcode.
  ffmpeg.on('log', ({ message }) => {
    const line = message.trim();
    if (!line) return;
    logSink.push(line);
    if (logSink.length > 40) logSink.shift();
    if (dev) console.debug('[ffmpeg]', line);
  });

  // The core emits progress far more often than 1%. Re-rendering the whole UI
  // for every event is wasted main-thread time on mobile, so only report
  // (rounded) changes.
  ffmpeg.on('progress', ({ progress }) => {
    if (!Number.isFinite(progress)) return;
    const clamped = Math.min(1, Math.max(0, progress));
    const percent = 22 + Math.round(clamped * 70);
    if (percent === lastPercent) return;
    lastPercent = percent;
    onProgress({ stage: 'stretching', percent });
  });

  return ffmpeg;
}

/**
 * One engine instance at a time. The engine is deliberately torn down after
 * every job: a finished 9:16 export can leave hundreds of megabytes of
 * WebAssembly heap behind, and browsers kill (or silently reload) tabs that
 * sit on that much memory. Reloading a cached core costs well under a second.
 */
async function getFFmpeg(
  onProgress: (p: ProgressUpdate) => void,
  logSink: string[],
  signal?: AbortSignal,
): Promise<FFmpeg> {
  if (ffmpegInstance?.loaded) return ffmpegInstance;

  const { coreURL, wasmURL } = await loadCoreBlobs(onProgress);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  onProgress({ stage: 'loading', percent: 16, detail: 'Starting video engine' });

  const ffmpeg = createFFmpeg(onProgress, logSink);
  await ffmpeg.load({ coreURL, wasmURL }, signal ? { signal } : undefined);

  if (signal?.aborted) {
    ffmpeg.terminate();
    throw new DOMException('Aborted', 'AbortError');
  }

  ffmpegInstance = ffmpeg;
  return ffmpeg;
}

export function releaseEngine(): void {
  try {
    ffmpegInstance?.terminate();
  } catch {
    /* already gone */
  }
  ffmpegInstance = null;
}

function safeExtension(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? '';
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : 'mp4';
}

function outputName(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'video';
  return `${base}-stretchtok-9x16.mp4`;
}

/**
 * Hands the file to the engine without copying it into the WASM heap.
 * WORKERFS gives FFmpeg a seekable view straight onto the user's File, which
 * keeps memory flat for multi-hundred-megabyte uploads; MEMFS is the fallback.
 */
async function attachInput(
  ffmpeg: FFmpeg,
  file: File,
  forceMemfs = false,
): Promise<{ path: string; mounted: boolean; cleanup: () => Promise<void> }> {
  if (!forceMemfs) {
    try {
      await ffmpeg.createDir(MOUNT_POINT).catch(() => undefined);
      const mounted = await ffmpeg.mount(
        'WORKERFS' as Parameters<FFmpeg['mount']>[0],
        { files: [file] } as unknown as Parameters<FFmpeg['mount']>[1],
        MOUNT_POINT,
      );
      if (mounted) {
        const entries = await ffmpeg.listDir(MOUNT_POINT).catch(() => []);
        if (entries.some((entry) => entry.name === file.name && !entry.isDir)) {
          return {
            path: `${MOUNT_POINT}/${file.name}`,
            mounted: true,
            cleanup: async () => {
              await ffmpeg.unmount(MOUNT_POINT).catch(() => undefined);
            },
          };
        }
        await ffmpeg.unmount(MOUNT_POINT).catch(() => undefined);
      }
    } catch (err) {
      console.warn('[stretchstudio] WORKERFS mount unavailable, falling back to MEMFS:', err);
    }
  }

  const name = `source.${safeExtension(file.name)}`;
  await ffmpeg.writeFile(name, new Uint8Array(await file.arrayBuffer()), { transfer: true });
  return {
    path: name,
    mounted: false,
    cleanup: async () => {
      await ffmpeg.deleteFile(name).catch(() => undefined);
    },
  };
}

/** Reads the export in chunks so the page never holds two full copies of it. */
async function readOutput(ffmpeg: FFmpeg, path: string): Promise<Blob> {
  const CHUNK = 8 * 1024 * 1024;
  const parts: BlobPart[] = [];
  const fd = await ffmpeg.open(path, 'r');
  try {
    let position = 0;
    for (;;) {
      const chunk = await ffmpeg.read(fd, CHUNK, position);
      if (!chunk || chunk.length === 0) break;
      parts.push(chunk as unknown as BlobPart);
      position += chunk.length;
    }
  } finally {
    await ffmpeg.close(fd).catch(() => undefined);
  }
  return new Blob(parts, { type: 'video/mp4' });
}

function looksLikeMemoryCrash(err: unknown, log: string[]): boolean {
  const text = `${err instanceof Error ? err.message : String(err)} ${log.join(' ')}`;
  return /out of memory|memory access out of bounds|cannot allocate|allocat(e|ion) failed|bad_alloc|abort\(/i.test(text);
}

interface AttemptContext {
  file: File;
  keepAudio: boolean;
  size: StretchSize;
  onProgress: (p: ProgressUpdate) => void;
  signal?: AbortSignal;
}

function buildArgs(inputPath: string, size: StretchSize, keepAudio: boolean): string[] {
  return [
    '-i', inputPath,
    // first real video stream, ignoring cover art
    '-map', '0:V:0',
    ...(keepAudio ? ['-map', '0:a?'] : ['-an']),
    // scale X and Y independently: no crop, no bars, no rotation
    '-vf', `scale=${size.width}:${size.height}:flags=bicubic,setsar=1`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '21',
    '-pix_fmt', 'yuv420p',
    // keep the encoder's frame buffers small; these are the heaviest allocation
    '-x264-params', 'bframes=0:ref=2:rc-lookahead=0:sync-lookahead=0',
    ...(keepAudio ? ['-c:a', 'aac', '-b:a', '160k', '-ac', '2'] : []),
    '-max_muxing_queue_size', '128',
    '-movflags', '+faststart',
    OUTPUT_FILE,
  ];
}

async function transcode(
  ffmpeg: FFmpeg,
  inputPath: string,
  size: StretchSize,
  keepAudio: boolean,
  onProgress: (p: ProgressUpdate) => void,
  signal: AbortSignal | undefined,
  log: string[],
) {
  const code = await ffmpeg.exec(
    buildArgs(inputPath, size, keepAudio),
    -1,
    signal ? { signal } : undefined,
  );
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (code !== 0) {
    const detail = log.slice(-6).join(' · ');
    throw new Error(detail || 'FFmpeg could not process this video.');
  }

  onProgress({ stage: 'packaging', percent: 94, detail: 'Packing your MP4' });
  const blob = await readOutput(ffmpeg, OUTPUT_FILE);
  await ffmpeg.deleteFile(OUTPUT_FILE).catch(() => undefined);
  if (!blob.size) throw new Error('The export came back empty. Try another file.');
  return blob;
}

async function runAttempt(ctx: AttemptContext) {
  const { file, keepAudio, size, onProgress, signal } = ctx;
  const log: string[] = [];
  const ffmpeg = await getFFmpeg(onProgress, log, signal);

  onProgress({ stage: 'reading', percent: 18, detail: 'Opening your video' });
  let input = await attachInput(ffmpeg, file);

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  onProgress({ stage: 'stretching', percent: 22, detail: 'Stretching upwards to 9:16' });

  try {
    let blob: Blob;
    try {
      blob = await transcode(ffmpeg, input.path, size, keepAudio, onProgress, signal, log);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const inputUnreadable = input.mounted && /no such file|error opening input|could not open/i.test(message);
      if (!inputUnreadable) throw err;
      // Some browsers refuse to read through WORKERFS — copy the file in instead.
      await input.cleanup().catch(() => undefined);
      input = await attachInput(ffmpeg, file, true);
      log.length = 0;
      blob = await transcode(ffmpeg, input.path, size, keepAudio, onProgress, signal, log);
    }

    onProgress({ stage: 'done', percent: 100 });
    return { blob, width: size.width, height: size.height };
  } catch (err) {
    (err as Error & { ffmpegLog?: string[] }).ffmpegLog = log;
    throw err;
  } finally {
    await input.cleanup().catch(() => undefined);
  }
}

/**
 * Stretches the entire source frame upwards into a 9:16 MP4.
 *
 * `scale=W:H` without `force_original_aspect_ratio` scales X and Y
 * independently: no cropping, no letterboxing, no rotation. `setsar=1`
 * forces square pixels so players show the exact distortion.
 */
export async function stretchVideo(
  file: File,
  options: StretchOptions,
  onProgress: (p: ProgressUpdate) => void,
  signal?: AbortSignal,
): Promise<StretchResult> {
  const preferred: TargetHeight = options.height ?? 1080;
  // Only ever step *down* in resolution, and only once.
  const ladder: TargetHeight[] = preferred === 1080 ? [1080, 720] : [720];
  let lastError: unknown;

  for (let i = 0; i < ladder.length; i += 1) {
    const size = SIZES[ladder[i]];
    try {
      const out = await runAttempt({ file, keepAudio: options.keepAudio, size, onProgress, signal });
      return { ...out, filename: outputName(file.name) };
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
      lastError = err;
      const log = (err as Error & { ffmpegLog?: string[] }).ffmpegLog ?? [];
      const retry = i < ladder.length - 1 && looksLikeMemoryCrash(err, log);
      if (!retry) throw normaliseError(err);
      console.warn('[stretchstudio] Ran out of memory, retrying at a lighter resolution.', err);
      onProgress({
        stage: 'loading',
        percent: 4,
        detail: 'Ran low on memory — retrying at 720×1280',
      });
    } finally {
      releaseEngine();
    }
  }

  throw normaliseError(lastError);
}

function normaliseError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (/out of memory|memory access out of bounds|cannot allocate|bad_alloc/i.test(raw)) {
    return new Error(
      'This video needs more memory than the browser can give it. Try the 720×1280 option, a shorter clip, or a desktop browser.',
    );
  }
  if (/no such file|Invalid data|moov atom not found/i.test(raw)) {
    return new Error('This file could not be decoded. Try an MP4 (H.264) or WebM file.');
  }
  return new Error(raw || 'Something went wrong while stretching this video.');
}

export function cancelStretch(): void {
  releaseEngine();
}
