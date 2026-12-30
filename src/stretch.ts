import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';

export type Stage = 'loading' | 'reading' | 'stretching' | 'packaging' | 'done';

export interface ProgressUpdate {
  stage: Stage;
  percent: number;
  detail?: string;
}

export interface StretchResult {
  blob: Blob;
  filename: string;
}

export const OUTPUT_WIDTH = 1080;
export const OUTPUT_HEIGHT = 1920;

let ffmpegInstance: FFmpeg | null = null;

function coreUrl(path: string): string {
  return new URL(`${import.meta.env.BASE_URL}${path}`, window.location.href).href;
}

/**
 * Loads the FFmpeg WASM core once and reuses it across jobs.
 * Uses the multithreaded core when cross-origin isolation is available
 * (vercel.json / vite.config.ts set COOP + COEP), otherwise the single-thread core.
 */
async function getFFmpeg(
  onProgress: (p: ProgressUpdate) => void,
  signal?: AbortSignal,
): Promise<FFmpeg> {
  if (ffmpegInstance?.loaded) return ffmpegInstance;

  const threaded = crossOriginIsolated && (navigator.hardwareConcurrency ?? 2) > 1;
  const dir = threaded ? 'ffmpeg/mt' : 'ffmpeg/st';
  const base = coreUrl(`${dir}/ffmpeg-core`);

  onProgress({
    stage: 'loading',
    percent: 2,
    detail: threaded ? 'Loading video engine (multi-threaded)' : 'Loading video engine',
  });

  const coreURL = await toBlobURL(`${base}.js`, 'text/javascript', true, (e) => {
    if (e.total > 0) {
      onProgress({ stage: 'loading', percent: 2 + Math.round((e.received / e.total) * 3) });
    }
  });
  const wasmURL = await toBlobURL(`${base}.wasm`, 'application/wasm', true, (e) => {
    if (e.total > 0) {
      onProgress({
        stage: 'loading',
        percent: 5 + Math.round((e.received / e.total) * 10),
        detail: `Loading video engine · ${Math.round((e.received / e.total) * 100)}%`,
      });
    }
  });

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  onProgress({ stage: 'loading', percent: 15, detail: 'Starting video engine' });

  const ffmpeg = new FFmpeg();
  ffmpeg.on('log', ({ message }) => {
    // Kept for diagnostics in the browser console.
    if (message.trim()) console.debug('[ffmpeg]', message.trim());
  });
  ffmpeg.on('progress', ({ progress }) => {
    if (Number.isFinite(progress)) {
      const pct = Math.min(95, Math.max(15, 15 + Math.round(progress * 80)));
      onProgress({ stage: 'stretching', percent: pct });
    }
  });

  await ffmpeg.load(
    {
      coreURL,
      wasmURL,
      ...(threaded ? { threads: Math.min(navigator.hardwareConcurrency, 4) } : {}),
    },
    signal ? { signal } : undefined,
  );

  if (signal?.aborted) {
    ffmpeg.terminate();
    throw new DOMException('Aborted', 'AbortError');
  }

  ffmpegInstance = ffmpeg;
  return ffmpeg;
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
 * Stretches the entire source frame upwards into a 1080x1920 (9:16) MP4.
 *
 * `scale=1080:1920` without `force_original_aspect_ratio` scales X and Y
 * independently: no cropping, no letterboxing, no rotation. `setsar=1`
 * forces square pixels so players display the exact 9:16 distortion.
 */
export async function stretchVideo(
  file: File,
  keepAudio: boolean,
  onProgress: (p: ProgressUpdate) => void,
  signal?: AbortSignal,
): Promise<StretchResult> {
  const ffmpeg = await getFFmpeg(onProgress, signal);
  const input = `input.${safeExtension(file.name)}`;
  const output = 'stretched.mp4';

  onProgress({ stage: 'reading', percent: 16, detail: 'Reading your video' });
  await ffmpeg.writeFile(input, await fetchFile(file));

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  onProgress({ stage: 'stretching', percent: 17, detail: 'Stretching upwards to 9:16' });

  const args = [
    '-i', input,
    '-map', '0:V:0',
    ...(keepAudio ? ['-map', '0:a?'] : ['-an']),
    '-vf', `scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:flags=bicubic,setsar=1`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '19',
    '-pix_fmt', 'yuv420p',
    ...(keepAudio ? ['-c:a', 'aac', '-b:a', '160k'] : []),
    '-movflags', '+faststart',
    output,
  ];

  const code = await ffmpeg.exec(args, -1, signal ? { signal } : undefined);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (code !== 0) {
    throw new Error('FFmpeg could not process this video. Try a different MP4, MOV, or WebM file.');
  }

  onProgress({ stage: 'packaging', percent: 96, detail: 'Preparing your MP4' });
  const data = await ffmpeg.readFile(output, 'binary');
  if (typeof data === 'string') throw new Error('Unexpected output from the video engine.');
  const bytes = new Uint8Array(data);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'video/mp4' });

  // Free WASM memory for the next video.
  await ffmpeg.deleteFile(input).catch(() => {});
  await ffmpeg.deleteFile(output).catch(() => {});

  onProgress({ stage: 'done', percent: 100 });
  return { blob, filename: outputName(file.name) };
}

export function cancelStretch(): void {
  ffmpegInstance?.terminate();
  ffmpegInstance = null;
}

export function isCrossOriginIsolated(): boolean {
  return crossOriginIsolated;
}
