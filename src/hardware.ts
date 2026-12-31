import type { ProgressUpdate } from './stretch';

/**
 * Records the 9:16 stretch with the device's own media pipeline.
 *
 * The WebAssembly encoder needs roughly a third of a gigabyte of heap for a
 * single 1080p slice — measured, and it does not shrink however small the
 * slices are — which is what iOS kills the tab over. Drawing the video into a
 * canvas and letting the browser's hardware encoder record it keeps the whole
 * job inside the platform's streaming pipelines: a few dozen megabytes for a
 * clip of any length.
 *
 * The cost is time: a recording runs in real time, so a minute of video takes a
 * minute. That is the trade worth making on a phone.
 */

/**
 * H.264 levels bound how many macroblocks a frame may hold. 720×1280 and
 * 1080×1920 are 3600 and 8160 macroblocks, so Level 3.1 and Level 4.0 are the
 * smallest legal choices — asking for Level 3.0 on a 720×1280 canvas produces a
 * stream labelled with a level it cannot meet, which players then have to
 * nurse along. Baseline first for the widest decoder support, then Main, High.
 */
function mp4TypesFor(height: number): string[] {
  const level = height >= 1920 ? '28' : '1F'; // 4.0 / 3.1
  const profiles = [`42E0${level}`, `4D40${level}`, `6400${level}`];
  return [
    ...profiles.map((profile) => `video/mp4;codecs=avc1.${profile},mp4a.40.2`),
    `video/mp4;codecs=avc1.42E0${level}`,
    'video/mp4;codecs=avc1',
    'video/mp4',
  ];
}

export interface CaptureResult {
  blob: Blob;
  width: number;
  height: number;
  duration: number;
  audio: boolean;
  /** Sample rate the browser actually recorded the audio at. */
  audioSampleRate: number;
  mimeType: string;
}

export interface CaptureOptions {
  width: number;
  height: number;
  keepAudio: boolean;
  durationSeconds?: number;
  bitrate?: number;
}

function pickMime(height = 1280): string | null {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return null;
  }
  for (const type of mp4TypesFor(height)) {
    try {
      if (MediaRecorder.isTypeSupported(type)) return type;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/** True when a legal MP4 recording configuration exists for this height. */
export function canRecordAt(height: number): boolean {
  return pickMime(height) !== null;
}

/**
 * True when this browser has the pieces to record a canvas into an MP4.
 *
 * Deliberately codec-agnostic: which H.264 level is on offer depends on the
 * target size, so that question belongs to `canRecordAt`.
 */
export function hardwareCaptureAvailable(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (typeof document.createElement('canvas').captureStream !== 'function') return false;
  if (typeof MediaRecorder === 'undefined') return false;
  return typeof MediaRecorder.isTypeSupported === 'function';
}

/** Phones are where the WebAssembly encoder runs out of room, so only they take this path. */
export function isHandheld(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return true;
  const coarse = typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches ?? false);
  const touch = (navigator.maxTouchPoints ?? 0) > 1;
  return coarse && touch;
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function once(target: EventTarget, event: string, signal?: AbortSignal, timeoutMs?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer = 0;
    const cleanup = () => {
      target.removeEventListener(event, onEvent);
      signal?.removeEventListener('abort', onAbort);
      if (timer) window.clearTimeout(timer);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    target.addEventListener(event, onEvent, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs && Number.isFinite(timeoutMs)) {
      timer = window.setTimeout(() => {
        cleanup();
        reject(new Error('The video stopped playing before it finished.'));
      }, timeoutMs);
    }
  });
}

export async function captureStretch(
  file: File,
  options: CaptureOptions,
  onProgress: (p: ProgressUpdate) => void,
  signal?: AbortSignal,
): Promise<CaptureResult> {
  const mimeType = pickMime(options.height);
  if (!mimeType) throw new Error('This browser cannot record an MP4.');

  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  let audioContext: AudioContext | null = null;
  let audioSampleRate = 0;
  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let frameHandle = 0;
  let stopped = false;
  let wakeLock: WakeLockSentinel | null = null;
  let audioAttached = false;

  const teardown = () => {
    stopped = true;
    if (frameHandle) {
      cancelAnimationFrame(frameHandle);
      frameHandle = 0;
    }
    try {
      video.pause();
    } catch {
      /* nothing to pause */
    }
    stream?.getTracks().forEach((track) => track.stop());
    wakeLock?.release().catch(() => undefined);
    wakeLock = null;
    audioContext?.close().catch(() => undefined);
    video.removeAttribute('src');
    video.load();
    video.remove();
    canvas.remove();
    URL.revokeObjectURL(objectUrl);
  };

  try {
    video.src = objectUrl;
    video.preload = 'auto';
    video.playsInline = true;
    video.muted = !options.keepAudio;
    video.volume = options.keepAudio ? 1 : 0;
    // It has to be in the document for iOS to play it, but a hair thin and out
    // of the way: the visible preview stays the user's own video.
    video.style.cssText =
      'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:-1';
    document.body.appendChild(video);

    onProgress({ stage: 'reading', percent: 20, detail: 'Opening the clip for hardware encoding' });
    await once(video, 'loadedmetadata', signal, 30_000);

    const duration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : (options.durationSeconds ?? 0);

    canvas.width = options.width;
    canvas.height = options.height;
    // Natural size in CSS, near-invisible and behind the page: some engines
    // capture the composited surface, so a styled-down canvas could quietly
    // record at a lower resolution than we asked for.
    canvas.style.cssText = `position:fixed;left:0;top:0;width:${options.width}px;height:${options.height}px;opacity:0.01;pointer-events:none;z-index:-1`;
    document.body.appendChild(canvas);
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('This browser refused a 2D canvas.');
    context.fillStyle = '#000';
    context.fillRect(0, 0, canvas.width, canvas.height);
    // No cropping and no bars: the source frame is pulled into the 9:16 box.
    const draw = () => {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
    };
    draw();

    stream = canvas.captureStream(30);

    if (options.keepAudio) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) {
        console.warn('[stretchstudio] No AudioContext here — recording without sound.');
      } else {
        try {
          // TikTok's pipeline is built around 48 kHz. Asking the context for it
          // makes the browser resample the element's audio before the recorder
          // ever sees it, so the AAC track comes out at 48 kHz.
          try {
            audioContext = new Ctor({ latencyHint: 'playback', sampleRate: 48_000 });
          } catch {
            audioContext = new Ctor({ latencyHint: 'playback' });
          }
          await audioContext.resume();
          audioSampleRate = audioContext.sampleRate;
          const element = audioContext.createMediaElementSource(video);
          const destination = audioContext.createMediaStreamDestination();
          // A silent monitoring path keeps iOS from pausing the element's clock
          // while the recorded tap stays at full level.
          const mute = audioContext.createGain();
          mute.gain.value = 0;
          element.connect(destination);
          element.connect(mute);
          mute.connect(audioContext.destination);
          const tracks = destination.stream.getAudioTracks();
          for (const track of tracks) {
            try {
              const settings = track.getSettings?.();
              if (settings?.sampleRate) audioSampleRate = settings.sampleRate;
            } catch {
              /* settings are advisory */
            }
          }
          if (tracks.length && audioContext.state !== 'suspended') {
            tracks.forEach((track) => stream?.addTrack(track));
            audioAttached = true;
          } else {
            // A suspended context would record a silent track; leave it out so
            // the result honestly says it has no sound.
            tracks.forEach((track) => track.stop());
            audioAttached = false;
          }
        } catch (err) {
          // A silent export beats a crash: the caller reports the missing audio.
          console.warn('[stretchstudio] Could not tap the audio track, recording video only:', err);
          audioAttached = false;
        }
      }
    }

    // iOS only allows playback with sound once the gesture chain is live, and it
    // keeps that permission for the element afterwards. Ask now, quietly, so a
    // refusal downgrades to a silent recording instead of a failed job.
    try {
      await video.play();
    } catch {
      if (audioAttached) {
        console.warn('[stretchstudio] Playback with sound was blocked — recording without audio.');
      }
      video.muted = true;
      audioAttached = false;
      stream.getAudioTracks().forEach((track) => {
        stream?.removeTrack(track);
        track.stop();
      });
      try {
        await video.play();
      } catch {
        throw new Error('This browser would not play the clip.');
      }
    }
    video.pause();
    video.currentTime = 0;

    const chunks: Blob[] = [];
    recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: options.bitrate ?? (options.height >= 1920 ? 8_000_000 : 4_500_000),
      ...(audioAttached ? { audioBitsPerSecond: 160_000 } : {}),
    });
    const finished = new Promise<Blob>((resolve, reject) => {
      recorder!.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
      recorder!.ondataavailable = (event) => {
        if (event.data?.size) chunks.push(event.data);
      };
      recorder!.onerror = () => reject(new Error('The hardware recorder stopped unexpectedly.'));
    });

    // A recording runs in real time, so the screen must not go to sleep under
    // it: iOS pauses playback the moment the display locks.
    if ('wakeLock' in navigator) {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener?.('release', () => {
          wakeLock = null;
        });
      } catch (err) {
        console.warn('[stretchstudio] Screen wake lock was refused:', err);
      }
    }

    onProgress({ stage: 'stretching', percent: 22, detail: 'Recording with your hardware encoder' });

    let reported = -1;
    const tick = () => {
      if (stopped) return;
      draw();
      const played = video.currentTime;
      if (duration > 0) {
        const percent = Math.min(100, Math.round((played / duration) * 100));
        if (percent !== reported) {
          reported = percent;
          onProgress({
            stage: 'stretching',
            percent: 22 + Math.round((percent / 100) * 68),
            detail: `Recording ${percent}% · ${formatClock(played)} of ${formatClock(duration)}`,
          });
        }
      }
      schedule();
    };
    // requestAnimationFrame rather than requestVideoFrameCallback on purpose:
    // a video element tucked out of sight may never present a frame callback,
    // and a stalled capture would record a single frozen frame.
    const schedule = () => {
      if (stopped) return;
      frameHandle = requestAnimationFrame(() => tick());
    };

    recorder.start(1000);

    await video.play();
    schedule();

    const watchdog = (duration > 0 ? duration * 3 + 60 : 600) * 1000;
    await once(video, 'ended', signal, watchdog);

    stopped = true;
    if (frameHandle) {
      cancelAnimationFrame(frameHandle);
      frameHandle = 0;
    }
    draw();
    onProgress({ stage: 'packaging', percent: 93, detail: 'Closing the recording' });
    recorder.stop();
    const blob = await finished;
    if (!blob.size) throw new Error('The hardware recorder came back empty.');

    return {
      blob,
      width: canvas.width,
      height: canvas.height,
      duration,
      audio: audioAttached,
      audioSampleRate: audioAttached ? audioSampleRate : 0,
      mimeType: recorder.mimeType || mimeType,
    };
  } finally {
    teardown();
  }
}

/** Reads the real dimensions and length back out of a produced file. */
export async function describeBlob(blob: Blob): Promise<{ width: number; height: number; duration: number }> {
  const url = URL.createObjectURL(blob);
  const probe = document.createElement('video');
  probe.preload = 'metadata';
  probe.muted = true;
  try {
    probe.src = url;
    await once(probe, 'loadedmetadata', undefined, 15_000);
    return {
      width: probe.videoWidth,
      height: probe.videoHeight,
      duration: Number.isFinite(probe.duration) ? probe.duration : 0,
    };
  } catch {
    return { width: 0, height: 0, duration: 0 };
  } finally {
    probe.removeAttribute('src');
    probe.load();
    URL.revokeObjectURL(url);
  }
}
