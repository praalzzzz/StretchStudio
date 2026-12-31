import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelStretch,
  clearLastRun,
  readLastRun,
  SIZES,
  stretchVideo,
  type ProgressUpdate,
  type TargetHeight,
} from './stretch';

const REPO_URL = 'https://github.com/praalzzzz/StretchStudio';
const INFLIGHT_KEY = 'stretchstudio:inflight';

function clearInflight() {
  try {
    sessionStorage.removeItem(INFLIGHT_KEY);
  } catch {
    /* private mode */
  }
}

interface SourceInfo {
  url: string;
  width: number;
  height: number;
  duration: number;
}

interface ResultInfo {
  url: string;
  filename: string;
  size: number;
  width: number;
  height: number;
  mode: 'hardware' | 'cpu';
  specLabel: string;
  uploadReady: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--:--';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

function aspectLabel(w: number, h: number): string {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(w, h) || 1;
  const a = Math.round(w / d);
  const b = Math.round(h / d);
  return a <= 32 && b <= 32 ? `${a}:${b}` : `${(w / h).toFixed(2)}:1`;
}

function IconArrowUp({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 19V5M5 12l7-7 7 7" />
    </svg>
  );
}

function IconDownload({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12m0 0-5-5m5 5 5-5M4 17v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
    </svg>
  );
}

function IconGithub({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .5A11.5 11.5 0 0 0 .5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.55v-1.94c-3.2.7-3.88-1.54-3.88-1.54-.53-1.34-1.29-1.7-1.29-1.7-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.7 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a10.9 10.9 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.12 3.05.74.81 1.18 1.84 1.18 3.1 0 4.43-2.69 5.4-5.26 5.69.42.36.79 1.07.79 2.16v3.2c0 .31.21.67.8.55A11.5 11.5 0 0 0 23.5 12A11.5 11.5 0 0 0 12 .5Z" />
    </svg>
  );
}

function IconCheck({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path className="check-path" d="M4 12.5 9.5 18 20 6.5" />
    </svg>
  );
}

function StretchMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 32 32" fill="none">
        <rect x="9" y="3" width="14" height="26" rx="4" fill="currentColor" />
        <path d="M16 22V10m0 0-4 4m4-4 4 4" stroke="#0a0a0c" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

/** Looping 16:9 → 9:16 morph used as the hero visual. */
function StretchDemo() {
  return (
    <div className="demo" aria-hidden="true">
      <div className="demo-stage">
        <div className="demo-frame">
          <div className="demo-fill" />
          <div className="demo-scan" />
        </div>
      </div>
      <div className="demo-arrow">
        <span className="demo-arrow-line" />
        <IconArrowUp size={16} />
      </div>
      <div className="demo-labels">
        <span className="demo-tag">16:9</span>
        <span className="demo-tag demo-tag--accent">9:16</span>
      </div>
    </div>
  );
}

export default function App() {
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState<SourceInfo | null>(null);
  const [keepAudio, setKeepAudio] = useState(true);
  // Phones and low-memory devices start on the lighter export so the tab is
  // far less likely to run out of memory mid-stretch.
  const [quality, setQuality] = useState<TargetHeight>(() => {
    if (typeof window === 'undefined') return 1080;
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const lowRam = ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8) <= 4;
    return coarse || lowRam ? 720 : 1080;
  });
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<ResultInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [justFinished, setJustFinished] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  const sourceRef = useRef<SourceInfo | null>(null);
  const resultRef = useRef<ResultInfo | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => { sourceRef.current = source; }, [source]);
  useEffect(() => { resultRef.current = result; }, [result]);

  useEffect(() => () => {
    if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
    if (resultRef.current) URL.revokeObjectURL(resultRef.current.url);
  }, []);

  // If a phone browser killed and reloaded the tab mid-job, say so plainly.
  useEffect(() => {
    const raw = sessionStorage.getItem(INFLIGHT_KEY);
    if (!raw) return;
    sessionStorage.removeItem(INFLIGHT_KEY);
    try {
      const { name, at } = JSON.parse(raw) as { name?: string; at?: number };
      if (typeof at === 'number' && Date.now() - at < 15 * 60 * 1000) {
        const run = readLastRun();
        const clip = name ? ` on “${name}”` : '';
        if (run?.mode === 'hardware') {
          setNotice(
            `The tab reloaded while your last run${clip} was recording in the hardware encoder, at ${run.percent}% (${run.size}). Nothing was uploaded. Try again — and keep this tab in the foreground while it records.`,
          );
        } else if (run) {
          setNotice(
            `The tab reloaded while your last run${clip} was CPU-encoding at ${run.percent}% (${run.size}) — that is the memory-hungry path. Nothing was uploaded. Reloading means the browser reclaimed the tab, not that the file is bad.`,
          );
        } else {
          setNotice(
            `Your last run${clip} was cut off when the browser reloaded the page. Nothing was uploaded — try again, and keep this tab in the foreground.`,
          );
        }
      }
    } catch {
      /* ignore malformed marker */
    }
  }, []);

  // Elapsed-seconds ticker while a job runs.
  useEffect(() => {
    if (!busy) return;
    setElapsed(0);
    const started = Date.now();
    const id = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 500);
    return () => window.clearInterval(id);
  }, [busy]);

  const reset = useCallback(() => {
    if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
    if (resultRef.current) URL.revokeObjectURL(resultRef.current.url);
    sourceRef.current = null;
    resultRef.current = null;
    setFile(null);
    setSource(null);
    setResult(null);
    setError(null);
    setNotice(null);
    setProgress(null);
    setBusy(false);
    setJustFinished(false);
    if (inputRef.current) inputRef.current.value = '';
  }, []);

  const loadFile = useCallback((next: File | undefined | null) => {
    if (!next) return;
    if (busy) return;
    if (!next.type.startsWith('video/') && !/\.(mp4|mov|m4v|webm|mkv|avi|ogv|ogg|3gp|gif)$/i.test(next.name)) {
      setError('That does not look like a video file. Try an MP4, MOV, WebM, or MKV.');
      return;
    }

    if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
    if (resultRef.current) URL.revokeObjectURL(resultRef.current.url);
    sourceRef.current = null;
    resultRef.current = null;

    const url = URL.createObjectURL(next);
    setFile(next);
    setSource({ url, width: 0, height: 0, duration: 0 });
    setResult(null);
    setError(null);
    setNotice(null);
    setProgress(null);
    setCompareOriginal(false);
    setJustFinished(false);

    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.muted = true;
    probe.src = url;
    probe.onloadedmetadata = () => {
      setSource((prev) => prev && prev.url === url
        ? { ...prev, width: probe.videoWidth, height: probe.videoHeight, duration: probe.duration }
        : prev);
    };
    probe.onerror = () => {
      setError('Your browser could not read this video’s metadata. Try an MP4 (H.264) or WebM file.');
    };
  }, [busy]);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    loadFile(e.dataTransfer.files?.[0]);
  }, [loadFile]);

  const start = useCallback(async () => {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setResult(null);
    setJustFinished(false);
    setProgress({ stage: 'loading', percent: 1, detail: 'Warming up' });
    const controller = new AbortController();
    abortRef.current = controller;
    cancelledRef.current = false;
    try {
      sessionStorage.setItem(INFLIGHT_KEY, JSON.stringify({ name: file.name, at: Date.now() }));
    } catch {
      /* private mode */
    }

    try {
      const out = await stretchVideo(
        file,
        { keepAudio, height: quality, durationSeconds: Number.isFinite(source?.duration ?? 0) ? (source?.duration ?? 0) : 0 },
        setProgress,
        controller.signal,
      );
      if (cancelledRef.current) return;
      const url = URL.createObjectURL(out.blob);
      const info = {
        url,
        filename: out.filename,
        size: out.blob.size,
        width: out.width,
        height: out.height,
        mode: out.mode,
        specLabel: out.specLabel ?? 'MP4',
        uploadReady: out.uploadReady !== false,
      };
      resultRef.current = info;
      setResult(info);
      clearInflight();
      clearLastRun();
      if (out.audioDropped) {
        setNotice(
          'Saved without sound: the browser would not let this page tap the audio track. Run it again with the tab in the foreground, choose Mute to make that deliberate, or use a computer to keep the original audio.',
        );
      } else if (out.uploadReady === false && out.spec) {
        const rate = out.spec.audioSampleRate;
        setNotice(
          `This export is ${out.specLabel} rather than H.264 + AAC 48 kHz, so TikTok may re-process it. ${
            rate && Math.round(rate) !== 48000
              ? `The browser recorded the audio at ${Math.round(rate)} Hz.`
              : 'The browser chose a different codec.'
          } Try again, or export on a computer for a guaranteed 48 kHz file.`,
        );
      }
      setJustFinished(true);
      window.setTimeout(() => setJustFinished(false), 1200);
    } catch (err) {
      if (cancelledRef.current) return;
      console.error(err);
      clearInflight();
      setError(err instanceof Error ? err.message : 'Something went wrong while stretching this video.');
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  }, [file, busy, keepAudio, quality]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    abortRef.current?.abort();
    cancelStretch();
    clearInflight();
    setBusy(false);
    setProgress(null);
    setNotice('Cancelled. Your video is untouched — hit stretch to run it again.');
  }, []);

  // A looping preview video keeps decoding frames while FFmpeg already owns
  // the CPU and memory — pause it for the duration of a job.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (busy) video.pause();
    else if (source && !result) void video.play().catch(() => undefined);
  }, [busy, source, result]);

  useEffect(() => {
    if (!busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancel();
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [busy, cancel]);

  const ratio = source && source.width && source.height
    ? `${source.width} × ${source.height}`
    : 'detecting…';
  const ratioLabel = source && source.width && source.height
    ? aspectLabel(source.width, source.height)
    : '';
  const target = SIZES[quality];
  const duration = source?.duration ?? 0;
  const touch = typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches ?? false);
  const heavy = Boolean(file && (file.size > 350 * 1024 * 1024 || duration > 300 || (touch && duration > 120)));
  const longClip = Boolean(file && duration > 60);
  const percent = Math.round(progress?.percent ?? 0);

  const stepState = result ? 3 : busy ? 2 : file ? 1 : 0;

  return (
    <div className="app">
      <div className="bg-aurora" aria-hidden="true">
        <span className="aurora aurora--one" />
        <span className="aurora aurora--two" />
        <span className="aurora aurora--three" />
      </div>
      <div className="bg-grid" aria-hidden="true" />

      <header className="topbar">
        <div className="brand">
          <StretchMark />
          <span className="brand-name">STRETCH<span>STUDIO</span></span>
        </div>
        <div className="topbar-right">
          <span className="pill pill-live"><span className="dot" /> 100% on your device</span>
          <span className="pill pill-hide-sm">No sign-up · No limits</span>
          <a className="icon-link" href={REPO_URL} target="_blank" rel="noreferrer" aria-label="Source on GitHub" title="Source on GitHub">
            <IconGithub size={17} />
          </a>
        </div>
      </header>

      <main className="container">
        <section className="hero">
          <div className="hero-copy">
            <div className="eyebrow"><span className="eyebrow-line" /> THE STRETCHTOK MAKER</div>
            <h1>
              Stretch it{' '}
              <span className="accent">
                upwards<span className="accent-arrow">↑</span>
              </span>
            </h1>
            <p className="hero-sub">
              Whatever you drop in comes out <strong>9:16</strong> — the whole frame pulled tall,
              no cropping, no bars, no rotation. StretchTok’s warped look, in your browser.
            </p>
            <div className="hero-chips">
              <span className="chip"><IconArrowUp size={13} /> 16:9 → 9:16</span>
              <span className="chip">1080 × 1920 MP4</span>
              <span className="chip">No upload</span>
            </div>
          </div>
          <StretchDemo />
        </section>

        <div className="stepper" aria-hidden="true">
          {['UPLOAD', 'STRETCH', 'DOWNLOAD'].map((label, index) => (
            <div key={label} className={`stepper-item ${stepState > index ? 'is-done' : ''} ${stepState === index ? 'is-active' : ''}`}>
              <span className="stepper-dot">{stepState > index ? '✓' : index + 1}</span>
              <span className="stepper-label">{label}</span>
              {index < 2 && <span className="stepper-line" />}
            </div>
          ))}
        </div>

        <section className="studio">
          <div className="panel controls">
            <div className="panel-head">
              <span className="panel-index">01</span>
              <h2>Your video</h2>
              <span className={`panel-tag ${file ? 'tag-lime' : ''}`}>{file ? 'READY' : 'DROP TO START'}</span>
            </div>

            <input
              ref={inputRef}
              type="file"
              accept="video/*"
              className="sr-only"
              onChange={(e) => loadFile(e.target.files?.[0])}
            />

            {!file ? (
              <div
                className={`dropzone ${dragging ? 'is-dragging' : ''}`}
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                onClick={() => inputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
              >
                <div className="drop-ring" aria-hidden="true" />
                <div className="drop-icon"><IconArrowUp size={26} /></div>
                <div className="drop-title">Drop your video here</div>
                <div className="drop-sub">or <span className="linkish">browse files</span></div>
                <div className="drop-formats">MP4 · MOV · WebM · MKV · AVI — anything your browser can play</div>
              </div>
            ) : (
              <div className="file-area">
                <div
                  className={`dropzone compact ${dragging ? 'is-dragging' : ''}`}
                  onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={onDrop}
                  onClick={() => inputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
                >
                  <div className="drop-icon small"><IconArrowUp size={16} /></div>
                  <span>Swap video or <span className="linkish">browse</span></span>
                </div>

                <div className="file-card">
                  <div className="file-card-top">
                    <span className="file-name" title={file.name}>{file.name}</span>
                    <button type="button" className="icon-btn" onClick={reset} disabled={busy} aria-label="Remove video" title="Remove video">✕</button>
                  </div>
                  <div className="meta-row">
                    <span>{formatBytes(file.size)}</span>
                    <span className="sep">•</span>
                    <span>{formatDuration(source?.duration ?? 0)}</span>
                    <span className="sep">•</span>
                    <span>{ratio}</span>
                    {ratioLabel && <span className="meta-badge">{ratioLabel}</span>}
                  </div>
                </div>

                <div className="transform-row">
                  <div className="transform-box">
                    <div
                      className="shape-thumb"
                      style={{ aspectRatio: source?.width && source.height ? `${source.width} / ${source.height}` : '16 / 9' }}
                    />
                    <span className="transform-label">{ratioLabel || 'SOURCE'}</span>
                  </div>
                  <div className="transform-arrow">
                    <IconArrowUp size={18} />
                    <span>PULL UP</span>
                  </div>
                  <div className="transform-box">
                    <div className="shape-thumb target" />
                    <span className="transform-label">9:16</span>
                  </div>
                  <div className="transform-spec">
                    <strong>{target.width} × {target.height}</strong>
                    <span>full frame · square pixels · MP4</span>
                  </div>
                </div>

                <div className="option-row">
                  <span className="option-label">Audio</span>
                  <div className="segmented" role="group" aria-label="Audio">
                    <span className={`segmented-thumb ${keepAudio ? 'at-0' : 'at-1'}`} aria-hidden="true" />
                    <button type="button" className={keepAudio ? 'is-active' : ''} onClick={() => setKeepAudio(true)} disabled={busy}>Keep original</button>
                    <button type="button" className={!keepAudio ? 'is-active' : ''} onClick={() => setKeepAudio(false)} disabled={busy}>Mute</button>
                  </div>
                </div>

                <div className="option-row">
                  <span className="option-label">Size</span>
                  <div className="segmented" role="group" aria-label="Output resolution">
                    <span className={`segmented-thumb ${quality === 1080 ? 'at-0' : 'at-1'}`} aria-hidden="true" />
                    <button type="button" className={quality === 1080 ? 'is-active' : ''} onClick={() => setQuality(1080)} disabled={busy}>1080×1920</button>
                    <button type="button" className={quality === 720 ? 'is-active' : ''} onClick={() => setQuality(720)} disabled={busy} title="Faster and lighter on memory">720×1280</button>
                  </div>
                </div>

                {heavy && !busy && (
                  <p className="hint">
                    Big or long clip. On a phone this records through your hardware encoder in real time,
                    so it takes about as long as the clip plays — keep the tab in the foreground. On a
                    computer it is encoded in 15-second pieces instead.
                  </p>
                )}
                {longClip && !heavy && !busy && (
                  <p className="hint">
                    Long clip: this runs in real time on a phone, or in 15-second pieces on a computer.
                    Either way, keep this tab open.
                  </p>
                )}
              </div>
            )}

            {notice && !error && (
              <div className="notice-box" role="status">
                <span>{notice}</span>
              </div>
            )}

            {error && (
              <div className="error-box" role="alert">
                <span className="error-dot" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            {busy && progress && (
              <div className="progress-wrap" aria-live="polite">
                <div className="progress-head">
                  <span>{progress.detail ?? 'Working…'}</span>
                  <strong>{percent}%</strong>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${Math.max(percent, 2)}%` }}>
                    <span className="progress-shine" />
                  </div>
                  <span className="progress-knob" style={{ left: `${Math.max(percent, 2)}%` }} />
                </div>
                <div className="progress-foot">
                  <span>{formatElapsed(elapsed)} in · runs on your device, keep this tab in the foreground</span>
                  <button type="button" className="text-btn" onClick={cancel}>Cancel</button>
                </div>
                {elapsed > 45 && (
                  <p className="hint hint--inline">Still going — long clips take a while. Nothing has been uploaded.</p>
                )}
              </div>
            )}

            {result ? (
              <div className={`result-card ${justFinished ? 'is-pop' : ''}`}>
                <div className="result-head">
                  <span className="check"><IconCheck size={14} /></span>
                  <div>
                    <strong>Stretched to 9:16</strong>
                    <span>
                      {result.width}×{result.height} MP4 · {result.specLabel} · {formatBytes(result.size)}
                    </span>
                    <span className={`spec-badge ${result.uploadReady ? 'is-good' : 'is-warn'}`}>
                      {result.uploadReady ? 'TikTok-ready · H.264 + AAC 48 kHz' : 'Check the codecs before uploading'}
                    </span>
                  </div>
                </div>
                <a className="btn btn-primary btn-download" href={result.url} download={result.filename}>
                  <IconDownload size={18} />
                  Download MP4
                </a>
                <div className="result-actions">
                  <button type="button" className="btn btn-ghost" onClick={reset}>Stretch another</button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={start}
                    disabled={busy}
                  >
                    Run again
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-primary stretch-btn"
                onClick={start}
                disabled={!file || busy}
              >
                <IconArrowUp size={20} />
                {busy ? 'Stretching…' : 'Stretch to 9:16'}
                <span className="btn-sheen" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="panel preview-panel">
            <div className="panel-head">
              <span className="panel-index">02</span>
              <h2>Preview</h2>
              <span className="panel-tag tag-lime">ALWAYS 9:16</span>
            </div>

            <div className="preview-stage">
              <div className={`phone ${busy ? 'is-busy' : ''} ${result ? 'has-result' : ''}`}>
                {result ? (
                  <video key={result.url} src={result.url} controls loop playsInline className="preview-video" />
                ) : source ? (
                  <video
                    key={source.url}
                    ref={videoRef}
                    src={source.url}
                    autoPlay
                    muted
                    loop
                    playsInline
                    preload="metadata"
                    className="preview-video"
                    style={{ objectFit: compareOriginal ? 'contain' : 'fill' }}
                  />
                ) : (
                  <div className="preview-empty">
                    <div className="ghost-frame">
                      <div className="ghost-wide" />
                      <IconArrowUp size={20} />
                      <div className="ghost-tall" />
                    </div>
                    <span>Your 9:16 stretch shows up here</span>
                  </div>
                )}
                {busy && <span className="phone-scan" aria-hidden="true" />}
                <span className="phone-badge">
                  9:16 · {result ? `${result.width}×${result.height}` : `${target.width}×${target.height}`}
                </span>
              </div>
              <div className="up-rail" aria-hidden="true">
                <span>STRETCH</span>
                <IconArrowUp size={18} />
              </div>
            </div>

            <div className="preview-footer">
              {result ? (
                <span className="preview-hint">That’s your actual export — hit play to watch it with sound.</span>
              ) : source ? (
                <button
                  type="button"
                  className="compare-btn"
                  onPointerDown={() => setCompareOriginal(true)}
                  onPointerUp={() => setCompareOriginal(false)}
                  onPointerLeave={() => setCompareOriginal(false)}
                  onPointerCancel={() => setCompareOriginal(false)}
                >
                  {compareOriginal ? 'Showing the original, unstretched' : 'Hold to see the original'}
                </button>
              ) : (
                <span className="preview-hint">Full frame stretched vertically — nothing cropped, no bars.</span>
              )}
            </div>
          </div>
        </section>

        <section className="info-grid">
          <article className="info-card">
            <span className="info-num">01 / UPLOAD</span>
            <h3>Drop any clip</h3>
            <p>MP4, MOV, WebM, MKV and more. The file never leaves your device — there is no server to upload to.</p>
          </article>
          <article className="info-card">
            <span className="info-num">02 / STRETCH UP</span>
            <h3>Pull it tall to 9:16</h3>
            <p>Every pixel is scaled independently into a 1080×1920 canvas: Y stretches, X squeezes, the distortion stays intact.</p>
          </article>
          <article className="info-card">
            <span className="info-num">03 / DOWNLOAD</span>
            <h3>Ready for TikTok</h3>
            <p>A universal H.264 MP4 with your original audio (unless muted). No account, no watermark, no caps.</p>
          </article>
        </section>

        <footer className="footer">
          <span>STRETCHSTUDIO</span>
          <a className="footer-link" href={REPO_URL} target="_blank" rel="noreferrer">
            <IconGithub size={14} /> Open source on GitHub
          </a>
          <span className="footer-note">FFmpeg WebAssembly · your files stay local</span>
        </footer>
      </main>
    </div>
  );
}
