import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelStretch,
  isCrossOriginIsolated,
  OUTPUT_HEIGHT,
  OUTPUT_WIDTH,
  stretchVideo,
  type ProgressUpdate,
} from './stretch';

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
}

function formatBytes(bytes: number): string {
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

function aspectLabel(w: number, h: number): string {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(w, h) || 1;
  const a = Math.round(w / d);
  const b = Math.round(h / d);
  return a <= 32 && b <= 32 ? `${a}:${b}` : `${(w / h).toFixed(2)}:1`;
}

function ArrowUpIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 19V5M5 12l7-7 7 7" />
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

export default function App() {
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState<SourceInfo | null>(null);
  const [keepAudio, setKeepAudio] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<ResultInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [compareOriginal, setCompareOriginal] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  const sourceRef = useRef<SourceInfo | null>(null);
  const resultRef = useRef<ResultInfo | null>(null);

  useEffect(() => { sourceRef.current = source; }, [source]);
  useEffect(() => { resultRef.current = result; }, [result]);

  useEffect(() => () => {
    if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
    if (resultRef.current) URL.revokeObjectURL(resultRef.current.url);
  }, []);

  const reset = useCallback(() => {
    if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
    if (resultRef.current) URL.revokeObjectURL(resultRef.current.url);
    sourceRef.current = null;
    resultRef.current = null;
    setFile(null);
    setSource(null);
    setResult(null);
    setError(null);
    setProgress(null);
    setBusy(false);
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
    setProgress(null);
    setCompareOriginal(false);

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
    setResult(null);
    setProgress({ stage: 'loading', percent: 1, detail: 'Starting up' });
    const controller = new AbortController();
    abortRef.current = controller;
    cancelledRef.current = false;

    try {
      const out = await stretchVideo(file, keepAudio, setProgress, controller.signal);
      if (cancelledRef.current) return;
      const url = URL.createObjectURL(out.blob);
      const info = { url, filename: out.filename, size: out.blob.size };
      resultRef.current = info;
      setResult(info);
    } catch (err) {
      if (cancelledRef.current) return;
      console.error(err);
      setError(err instanceof Error ? err.message : 'Something went wrong while stretching this video.');
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  }, [file, busy, keepAudio]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    abortRef.current?.abort();
    cancelStretch();
    setBusy(false);
    setProgress(null);
  }, []);

  const ratio = source && source.width && source.height
    ? `${source.width} × ${source.height}`
    : 'detecting…';
  const ratioLabel = source && source.width && source.height
    ? aspectLabel(source.width, source.height)
    : '';

  return (
    <div className="app">
      <div className="bg-glow" aria-hidden="true" />

      <header className="topbar">
        <div className="brand">
          <StretchMark />
          <span className="brand-name">STRETCH<span>STUDIO</span></span>
        </div>
        <div className="topbar-pills">
          <span className="pill pill-live"><span className="dot" /> 100% on your device</span>
          <span className="pill">No sign-up · No limits</span>
        </div>
      </header>

      <main className="container">
        <section className="hero">
          <div className="eyebrow"><span className="eyebrow-line" /> THE STRETCHTOK MAKER</div>
          <h1>Stretch it <span className="accent">upwards<span className="accent-arrow">↑</span></span></h1>
          <p className="hero-sub">
            Turn any clip into the viral <strong>9:16 stretch</strong> — the whole frame pulled tall,
            no cropping, no black bars, no rotation. Drop a video, stretch, download.
          </p>
        </section>

        <section className="studio">
          {/* LEFT: controls */}
          <div className="panel controls">
            <div className="panel-head">
              <span className="panel-index">01</span>
              <h2>Your video</h2>
              <span className="panel-tag">{file ? 'READY' : 'DROP TO START'}</span>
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
                className={`dropzone ${dragging ? 'dragging' : ''}`}
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                onClick={() => inputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
              >
                <div className="drop-icon"><ArrowUpIcon size={26} /></div>
                <div className="drop-title">Drop your video here</div>
                <div className="drop-sub">or <span className="linkish">browse files</span></div>
                <div className="drop-formats">MP4 · MOV · WebM · MKV · AVI — anything your browser can play</div>
              </div>
            ) : (
              <div className="file-area">
                <div
                  className={`dropzone compact ${dragging ? 'dragging' : ''}`}
                  onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={onDrop}
                  onClick={() => inputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
                >
                  <div className="drop-icon small"><ArrowUpIcon size={18} /></div>
                  <span>Drop a different video or <span className="linkish">browse</span></span>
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
                    <ArrowUpIcon size={20} />
                    <span>PULL UP</span>
                  </div>
                  <div className="transform-box">
                    <div className="shape-thumb target" />
                    <span className="transform-label">9:16</span>
                  </div>
                  <div className="transform-spec">
                    <strong>{OUTPUT_WIDTH} × {OUTPUT_HEIGHT}</strong>
                    <span>full frame · square pixels · MP4</span>
                  </div>
                </div>

                <div className="option-row">
                  <span className="option-label">Audio</span>
                  <div className="segmented">
                    <button type="button" className={keepAudio ? 'active' : ''} onClick={() => setKeepAudio(true)} disabled={busy}>Keep original</button>
                    <button type="button" className={!keepAudio ? 'active' : ''} onClick={() => setKeepAudio(false)} disabled={busy}>Mute</button>
                  </div>
                </div>
              </div>
            )}

            {error && <div className="error-box" role="alert">{error}</div>}

            {busy && progress && (
              <div className="progress-wrap">
                <div className="progress-head">
                  <span>{progress.detail ?? 'Working…'}</span>
                  <strong>{progress.percent}%</strong>
                </div>
                <div className="progress-track"><div className="progress-fill" style={{ width: `${progress.percent}%` }} /></div>
                <div className="progress-foot">
                  <span>Keep this tab open — processing happens on your CPU</span>
                  <button type="button" className="text-btn" onClick={cancel}>Cancel</button>
                </div>
              </div>
            )}

            {result ? (
              <div className="result-card">
                <div className="result-head">
                  <span className="check">✓</span>
                  <div>
                    <strong>Stretched to 9:16</strong>
                    <span>{OUTPUT_WIDTH}×{OUTPUT_HEIGHT} MP4 · {formatBytes(result.size)}</span>
                  </div>
                </div>
                <a className="btn btn-primary" href={result.url} download={result.filename}>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 3v12m0 0-5-5m5 5 5-5M4 17v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
                  </svg>
                  Download MP4
                </a>
                <button type="button" className="btn btn-ghost" onClick={reset}>Stretch another video</button>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-primary stretch-btn"
                onClick={start}
                disabled={!file || busy}
              >
                <ArrowUpIcon size={20} />
                {busy ? 'Stretching…' : 'Stretch to 9:16'}
              </button>
            )}
          </div>

          {/* RIGHT: 9:16 preview */}
          <div className="panel preview-panel">
            <div className="panel-head">
              <span className="panel-index">02</span>
              <h2>Preview</h2>
              <span className="panel-tag tag-lime">ALWAYS 9:16</span>
            </div>

            <div className="preview-stage">
              <div className="phone">
                {result ? (
                  <video
                    key={result.url}
                    src={result.url}
                    controls
                    loop
                    playsInline
                    className="preview-video"
                  />
                ) : source ? (
                  <video
                    key={source.url}
                    src={source.url}
                    autoPlay
                    muted
                    loop
                    playsInline
                    className="preview-video"
                    style={{ objectFit: compareOriginal ? 'contain' : 'fill' }}
                  />
                ) : (
                  <div className="preview-empty">
                    <div className="ghost-frame">
                      <div className="ghost-wide" />
                      <ArrowUpIcon size={22} />
                      <div className="ghost-tall" />
                    </div>
                    <span>Your 9:16 stretch shows up here</span>
                  </div>
                )}
                <span className="phone-badge">9:16 · 1080×1920</span>
              </div>
              <div className="up-rail" aria-hidden="true">
                <span>STRETCH</span>
                <ArrowUpIcon size={18} />
              </div>
            </div>

            <div className="preview-footer">
              {result ? (
                <span className="preview-hint">That’s your actual exported MP4. Hit play to watch with sound.</span>
              ) : source ? (
                <button
                  type="button"
                  className="compare-btn"
                  onPointerDown={() => setCompareOriginal(true)}
                  onPointerUp={() => setCompareOriginal(false)}
                  onPointerLeave={() => setCompareOriginal(false)}
                  onPointerCancel={() => setCompareOriginal(false)}
                >
                  {compareOriginal ? 'Showing original proportions' : 'Hold to see the original (no stretch)'}
                </button>
              ) : (
                <span className="preview-hint">Full frame stretched vertically — nothing cropped, no bars.</span>
              )}
            </div>
          </div>
        </section>

        <section className="info-grid">
          <div className="info-card">
            <span className="info-num">01 / UPLOAD</span>
            <h3>Drop any clip</h3>
            <p>MP4, MOV, WebM, MKV and more. It stays on your device — nothing is ever uploaded to a server.</p>
          </div>
          <div className="info-card">
            <span className="info-num">02 / STRETCH UP</span>
            <h3>Pull it tall to 9:16</h3>
            <p>The StretchTok look: every pixel of the original frame is scaled independently into a 1080×1920 canvas. Y goes up, X squeezes in, square pixels keep the distortion intact.</p>
          </div>
          <div className="info-card">
            <span className="info-num">03 / DOWNLOAD</span>
            <h3>Ready for TikTok</h3>
            <p>Exports a universal H.264 MP4 with your original audio (unless muted). No account, no watermark, no caps.</p>
          </div>
        </section>

        <footer className="footer">
          <span>STRETCHSTUDIO</span>
          <span>Powered by FFmpeg WebAssembly · {isCrossOriginIsolated() ? 'multi-threaded engine' : 'in-browser engine'} · private by design</span>
        </footer>
      </main>
    </div>
  );
}
