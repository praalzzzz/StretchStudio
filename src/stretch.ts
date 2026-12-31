import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import { canRecordAt, captureStretch, describeBlob, hardwareCaptureAvailable, isHandheld } from './hardware';
import { describeSpec, inspectMp4, isUploadReady, type Mp4Spec } from './mp4';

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
  /** Which pipeline produced the file. */
  mode: 'hardware' | 'cpu';
  /** True when sound was asked for but the browser would not let us tap it. */
  audioDropped?: boolean;
  /** Codecs and audio rate read back out of the finished file. */
  spec?: Mp4Spec;
  /** Human-readable summary, e.g. "H.264 · AAC 48 kHz". */
  specLabel?: string;
  /** False when the file is not the TikTok-friendly H.264 + AAC 48 kHz. */
  uploadReady?: boolean;
}

/** A running note of the job, so a tab that gets killed can explain itself. */
export interface RunNote {
  at: number;
  mode: 'hardware' | 'cpu';
  percent: number;
  detail: string;
  size: string;
}

const RUN_KEY = 'stretchstudio:last-run';

export function readLastRun(): RunNote | null {
  try {
    const raw = localStorage.getItem(RUN_KEY);
    if (!raw) return null;
    const note = JSON.parse(raw) as RunNote;
    if (!note || typeof note.at !== 'number' || Date.now() - note.at > 30 * 60 * 1000) return null;
    return note;
  } catch {
    return null;
  }
}

export function clearLastRun(): void {
  try {
    localStorage.removeItem(RUN_KEY);
  } catch {
    /* private mode */
  }
}

export type TargetHeight = 1080 | 720;

export interface StretchOptions {
  keepAudio: boolean;
  /** Output height: 1920 (1080x1920) or 1280 (720x1280). Always 9:16. */
  height?: TargetHeight;
  /** Source duration in seconds, used to slice long clips. */
  durationSeconds?: number;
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

/** Set per job so engine progress events can be mapped onto the current slice. */
let chunkProgress: ((fraction: number) => void) | null = null;

let lastNoteAt = 0;

/**
 * Mirrors the latest progress into localStorage at most once a second. If the
 * tab is killed mid-job the next page load can say exactly where it stopped
 * instead of guessing.
 */
function noteProgress(note: Omit<RunNote, 'at'>, force = false): void {
  const now = Date.now();
  if (!force && now - lastNoteAt < 1000) return;
  lastNoteAt = now;
  try {
    localStorage.setItem(RUN_KEY, JSON.stringify({ ...note, at: now }));
  } catch {
    /* private mode */
  }
}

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

function createFFmpeg(logSink: string[]): FFmpeg {
  const ffmpeg = new FFmpeg();
  const dev = Boolean(import.meta.env.DEV);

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

  // The core emits progress far more often than 1% and each job is sliced into
  // several encodes, so the fraction is forwarded to the current slice mapper.
  ffmpeg.on('progress', ({ progress }) => {
    if (!Number.isFinite(progress) || !chunkProgress) return;
    chunkProgress(Math.min(1, Math.max(0, progress)));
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

  const ffmpeg = createFFmpeg(logSink);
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
      // Wrap each slice in a Blob immediately: the browser can then spill it to
      // disk and the raw typed array (and its 8 MB) becomes collectable.
      parts.push(new Blob([chunk as unknown as BlobPart]));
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
  duration: number;
  onProgress: (p: ProgressUpdate) => void;
  signal?: AbortSignal;
}

/**
 * Long clips are encoded in slices. A three minute song produces well over a
 * hundred megabytes of MP4, and a phone cannot hold that inside the WebAssembly
 * heap while the encoder is also running — that is what got the tab killed.
 * Fifteen second slices keep the heap flat.
 */
const SEGMENT_SECONDS = 15;
const CONCAT_DIR = '/parts';

const BITRATE_CAP: Record<number, { maxrate: string; bufsize: string }> = {
  1920: { maxrate: '6M', bufsize: '12M' },
  1280: { maxrate: '2.5M', bufsize: '5M' },
};

function encodeArgs(
  inputPath: string,
  output: string,
  size: StretchSize,
  keepAudio: boolean,
  range?: { start: number; length: number },
  faststart = true,
): string[] {
  const cap = BITRATE_CAP[size.height] ?? BITRATE_CAP[1280];
  return [
    // -ss before -i seeks by keyframe, then decodes up to the exact frame.
    ...(range
      ? [
          '-ss', range.start.toFixed(3),
          // the final slice has no -t: it simply runs to the end of the file
          ...(Number.isFinite(range.length) ? ['-t', range.length.toFixed(3)] : []),
        ]
      : []),
    '-i', inputPath,
    // first real video stream, ignoring cover art
    '-map', '0:V:0',
    ...(keepAudio ? ['-map', '0:a?'] : ['-an']),
    // scale X and Y independently: no crop, no bars, no rotation
    '-vf', `scale=${size.width}:${size.height}:flags=bicubic,setsar=1`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '21',
    // a hard ceiling keeps the file (and therefore the WASM heap) bounded
    '-maxrate', cap.maxrate,
    '-bufsize', cap.bufsize,
    '-pix_fmt', 'yuv420p',
    // keep the encoder's frame buffers small; these are the heaviest allocation
    '-x264-params', 'bframes=0:ref=2:rc-lookahead=0:sync-lookahead=0',
    // TikTok's pipeline is built for 48 kHz; resample here rather than letting
    // the source's rate (44.1 kHz is common) reach the upload.
    ...(keepAudio ? ['-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2'] : []),
    '-max_muxing_queue_size', '128',
    ...(faststart ? ['-movflags', '+faststart'] : []),
    output,
  ];
}

function partName(index: number): string {
  return `part${String(index).padStart(3, '0')}.mp4`;
}

async function execChecked(
  ffmpeg: FFmpeg,
  args: string[],
  signal: AbortSignal | undefined,
  log: string[],
) {
  const code = await ffmpeg.exec(args, -1, signal ? { signal } : undefined);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (code !== 0) {
    const detail = log.slice(-6).join(' · ');
    throw new Error(detail || 'FFmpeg could not process this video.');
  }
}

function concatArgs(listPath: string, keepAudio: boolean): string[] {
  return [
    '-f', 'concat',
    '-safe', '0',
    '-i', listPath,
    '-map', '0:V:0',
    ...(keepAudio ? ['-map', '0:a?', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2'] : ['-an']),
    '-c:v', 'copy',
    '-movflags', '+faststart',
    '-max_muxing_queue_size', '128',
    OUTPUT_FILE,
  ];
}

/**
 * Joins the slices with `-c copy`.
 *
 * The slices are mounted read-only through WORKERFS so the concatenation reads
 * them straight out of the blob store instead of pulling another full copy of
 * the export into the WebAssembly heap. If mounting is not available, the
 * slices are copied into MEMFS and the job still finishes.
 */
async function concatParts(
  ffmpeg: FFmpeg,
  parts: Blob[],
  keepAudio: boolean,
  onProgress: (p: ProgressUpdate) => void,
  signal: AbortSignal | undefined,
  log: string[],
): Promise<Blob> {
  onProgress({ stage: 'packaging', percent: 93, detail: 'Joining the pieces' });

  const files = parts.map((blob, index) => new File([blob], partName(index), { type: 'video/mp4' }));

  try {
    await ffmpeg.createDir(CONCAT_DIR).catch(() => undefined);
    const mounted = await ffmpeg.mount(
      'WORKERFS' as Parameters<FFmpeg['mount']>[0],
      { files } as unknown as Parameters<FFmpeg['mount']>[1],
      CONCAT_DIR,
    );
    if (mounted) {
      try {
        await ffmpeg.writeFile(
          'parts.txt',
          `${files.map((file) => `file '${CONCAT_DIR}/${file.name}'`).join('\n')}\n`,
        );
        await execChecked(ffmpeg, concatArgs('parts.txt', keepAudio), signal, log);
        const blob = await readOutput(ffmpeg, OUTPUT_FILE);
        if (blob.size) return blob;
      } finally {
        await ffmpeg.unmount(CONCAT_DIR).catch(() => undefined);
        await ffmpeg.deleteFile('parts.txt').catch(() => undefined);
        await ffmpeg.deleteFile(OUTPUT_FILE).catch(() => undefined);
      }
    }
  } catch (err) {
    console.warn('[stretchstudio] Mounted join failed, copying the slices in instead:', err);
  }

  const copied: string[] = [];
  try {
    for (let index = 0; index < parts.length; index += 1) {
      const name = partName(index);
      await ffmpeg.writeFile(name, new Uint8Array(await parts[index].arrayBuffer()), { transfer: true });
      copied.push(name);
    }
    await ffmpeg.writeFile('parts.txt', `${copied.map((name) => `file '${name}'`).join('\n')}\n`);
    await execChecked(ffmpeg, concatArgs('parts.txt', keepAudio), signal, log);
    const blob = await readOutput(ffmpeg, OUTPUT_FILE);
    if (!blob.size) throw new Error('The joined export came back empty.');
    return blob;
  } finally {
    for (const path of [...copied, 'parts.txt', OUTPUT_FILE]) {
      await ffmpeg.deleteFile(path).catch(() => undefined);
    }
  }
}

/** Reads the real duration from the file itself, for containers the <video> tag cannot parse. */
async function probeDuration(ffmpeg: FFmpeg, path: string): Promise<number> {
  try {
    await ffmpeg.ffprobe([
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      path,
      '-o', 'duration.txt',
    ]);
    const raw = await ffmpeg.readFile('duration.txt', 'utf8');
    await ffmpeg.deleteFile('duration.txt').catch(() => undefined);
    const value = Number.parseFloat(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch (err) {
    console.warn('[stretchstudio] Could not probe the duration:', err);
    return 0;
  }
}

async function runAttempt(ctx: AttemptContext) {
  const { file, keepAudio, size, duration, onProgress, signal } = ctx;
  const log: string[] = [];
  const ffmpeg = await getFFmpeg(onProgress, log, signal);

  onProgress({ stage: 'reading', percent: 18, detail: 'Opening your video' });
  let input = await attachInput(ffmpeg, file);

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  let total = duration;
  if (!(total > 0)) {
    onProgress({ stage: 'reading', percent: 19, detail: 'Reading the clip length' });
    total = await probeDuration(ffmpeg, input.path);
  }

  const sliceCount = total > SEGMENT_SECONDS * 1.5
    ? Math.min(240, Math.ceil(total / SEGMENT_SECONDS))
    : 1;
  const emit = (percent: number, detail?: string) => {
    onProgress({ stage: 'stretching', percent, detail });
  };

  try {
    let blob: Blob;

    const encodeAll = async () => {
      if (sliceCount === 1) {
        chunkProgress = (fraction) => emit(22 + Math.round(fraction * 70));
        emit(22, 'Stretching upwards to 9:16');
        await execChecked(ffmpeg, encodeArgs(input.path, OUTPUT_FILE, size, keepAudio), signal, log);
        const single = await readOutput(ffmpeg, OUTPUT_FILE);
        await ffmpeg.deleteFile(OUTPUT_FILE).catch(() => undefined);
        return single;
      }

      const parts: Blob[] = [];
      for (let index = 0; index < sliceCount; index += 1) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const start = index * SEGMENT_SECONDS;
        const isLast = index === sliceCount - 1;
        const length = isLast
          ? Number.POSITIVE_INFINITY
          : Math.min(SEGMENT_SECONDS, Math.max(0.4, total - start));
        const name = partName(index);

        chunkProgress = (fraction) =>
          emit(22 + Math.round(((index + fraction) / sliceCount) * 66));
        emit(
          22 + Math.round((index / sliceCount) * 66),
          `Stretching piece ${index + 1} of ${sliceCount}`,
        );

        await execChecked(
          ffmpeg,
          encodeArgs(input.path, name, size, keepAudio, { start, length }, false),
          signal,
          log,
        );
        const part = await readOutput(ffmpeg, name);
        await ffmpeg.deleteFile(name).catch(() => undefined);
        // A slice past the real end of the file comes back empty; skip it.
        if (part.size) parts.push(part);
      }

      if (!parts.length) throw new Error('The export came back empty. Try another file.');
      if (parts.length === 1) return parts[0];

      return concatParts(ffmpeg, parts, keepAudio, onProgress, signal, log);
    };

    try {
      blob = await encodeAll();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const inputUnreadable = input.mounted && /no such file|error opening input|could not open/i.test(message);
      if (!inputUnreadable) throw err;
      // Some browsers refuse to read through WORKERFS — copy the file in instead.
      await input.cleanup().catch(() => undefined);
      input = await attachInput(ffmpeg, file, true);
      log.length = 0;
      blob = await encodeAll();
    }

    chunkProgress = null;
    onProgress({ stage: 'packaging', percent: 96, detail: 'Packing your MP4' });
    if (!blob.size) throw new Error('The export came back empty. Try another file.');

    onProgress({ stage: 'done', percent: 100 });
    return { blob, width: size.width, height: size.height };
  } catch (err) {
    (err as Error & { ffmpegLog?: string[] }).ffmpegLog = log;
    throw err;
  } finally {
    chunkProgress = null;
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
  const size = SIZES[preferred];

  // H.264 levels cap how big a frame may be. If this browser only offers a
  // level that cannot carry the requested size, record the next size down
  // rather than handing the phone back to the encoder that crashes.
  let hardwareSize = size;
  if (!canRecordAt(size.height) && size.height > SIZES[720].height) hardwareSize = SIZES[720];

  // Phones get the hardware pipeline: the CPU encoder needs ~330 MB of
  // WebAssembly heap for a single 1080p piece (measured — slicing does not
  // change it), which is exactly what iOS kills a tab over.
  if (hardwareCaptureAvailable() && canRecordAt(hardwareSize.height) && isHandheld()) {
    try {
      const note = {
        mode: 'hardware' as const,
        percent: 20,
        detail: 'Hardware encoder',
        size: label(hardwareSize),
      };
      noteProgress(note, true);
      onProgress({ stage: 'reading', percent: 18, detail: 'Handing this to your hardware encoder' });

      const capture = await captureStretch(
        file,
        {
          width: hardwareSize.width,
          height: hardwareSize.height,
          keepAudio: options.keepAudio,
          durationSeconds: options.durationSeconds,
          bitrate: hardwareSize.height >= 1920 ? 8_000_000 : 4_500_000,
        },
        (update) => {
          noteProgress({ ...note, percent: update.percent, detail: update.detail ?? note.detail });
          onProgress(update);
        },
        signal,
      );

      const meta = await describeBlob(capture.blob);
      const width = meta.width || hardwareSize.width;
      const height = meta.height || hardwareSize.height;
      const sourceDuration = options.durationSeconds ?? 0;
      const sizeOk =
        Math.abs(width - hardwareSize.width) <= hardwareSize.width * 0.2 &&
        Math.abs(height - hardwareSize.height) <= hardwareSize.height * 0.2;
      const lengthOk =
        !sourceDuration ||
        !meta.duration ||
        Math.abs(meta.duration - sourceDuration) <= Math.max(1.5, sourceDuration * 0.12);
      // A silent export still beats sending the phone back to the encoder that
      // was killing the tab, so missing audio is reported rather than retried.
      const audioDropped = options.keepAudio && !capture.audio;

      if (sizeOk && lengthOk && capture.blob.size > 0) {
        const spec = await inspectMp4(capture.blob);
        // The boxes are the truth; the recorder's declared type and the audio
        // context only fill gaps when a container is too unusual to parse.
        if (!spec.video && /avc1/i.test(capture.mimeType)) spec.video = 'avc1';
        if (!spec.audio && capture.audio) {
          spec.audio = 'mp4a';
          spec.audioSampleRate = capture.audioSampleRate;
        }
        if (capture.audio && !spec.audioSampleRate) spec.audioSampleRate = capture.audioSampleRate;
        noteProgress({ ...note, percent: 100, detail: 'Done' }, true);
        onProgress({ stage: 'done', percent: 100 });
        return {
          blob: capture.blob,
          filename: outputName(file.name),
          width,
          height,
          mode: 'hardware',
          audioDropped,
          spec,
          specLabel: describeSpec(spec),
          uploadReady: isUploadReady(spec, options.keepAudio && !audioDropped),
        };
      }

      console.warn('[stretchstudio] Hardware capture came back off spec, using the CPU encoder.', {
        width,
        height,
        duration: meta.duration,
        audio: capture.audio,
      });
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
      console.warn('[stretchstudio] Hardware capture was unavailable, using the CPU encoder:', err);
    }
  }

  // Only ever step *down* in resolution, and only once.
  const ladder: TargetHeight[] = preferred === 1080 ? [1080, 720] : [720];
  let lastError: unknown;

  for (let i = 0; i < ladder.length; i += 1) {
    const attemptSize = SIZES[ladder[i]];
    const note = { mode: 'cpu' as const, percent: 20, detail: 'Starting the CPU encoder', size: label(attemptSize) };
    noteProgress(note, true);
    try {
      const out = await runAttempt({
        file,
        keepAudio: options.keepAudio,
        size: attemptSize,
        duration: options.durationSeconds ?? 0,
        onProgress: (update) => {
          noteProgress({ ...note, percent: update.percent, detail: update.detail ?? note.detail });
          onProgress(update);
        },
        signal,
      });
      const spec = await inspectMp4(out.blob);
      noteProgress({ ...note, percent: 100, detail: 'Done' }, true);
      return {
        ...out,
        filename: outputName(file.name),
        mode: 'cpu',
        spec,
        specLabel: describeSpec(spec),
        uploadReady: isUploadReady(spec, options.keepAudio),
      };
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

function label(size: StretchSize): string {
  return `${size.width}×${size.height}`;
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
