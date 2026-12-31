# StretchStudio

Turn any video into the viral **StretchTok** look — pulled **upwards** into a permanent **9:16 (1080×1920)** MP4. No login, no upload, no limits.

Live: <https://stretchstudio-two.vercel.app>

## What "stretch" means here

StretchTok isn't a crop, a rotate, or blurred letterboxing. The entire source frame is remapped to 9:16 by scaling X and Y **independently**, so everything gets tall and narrow (the classic stretched-res / elongated effect) while 100% of the original picture survives:

```
-vf scale=1080:1920:flags=bicubic,setsar=1
```

`setsar=1` forces square pixels so players show the exact 9:16 distortion instead of compensating with source pixel-aspect metadata. Audio is carried over as AAC (with an optional mute toggle), and the result is a standard H.264 MP4 with `+faststart` for TikTok, Reels, and Shorts.

The export ladder is `1080×1920` (default) or `720×1280` ("lighter") — both exactly 9:16.

## Why it has no limits

Everything runs locally in the browser with [FFmpeg WebAssembly](https://ffmpegwasm.github.io/). Your file never leaves your device, so there is no server storage, queue, account, watermark, or app-imposed file-size cap — only your device's memory.

## Why it used to crash (and what changed)

Long or heavy clips could make the tab reload or die mid-stretch. The causes and fixes:

| Cause | Fix |
| --- | --- |
| The multi-threaded core reserves **1 GB of shared memory** up front plus a worker per thread | Dropped it. The app now ships only the single-thread core, which grows memory lazily |
| The upload was copied **twice** (file → JS heap → WASM heap) | The file is mounted read-only with `WORKERFS`, so FFmpeg reads straight off the `File`; MEMFS is only a fallback |
| The finished MP4 was read in one giant buffer, then copied again into a Blob | Output is streamed out in 8 MB chunks and assembled into a Blob, then the engine is terminated |
| The engine (and its heap) stayed alive between jobs | `terminate()` runs after every job — memory returns to the browser instead of accumulating |
| x264 kept lookahead/B-frame buffers alive | `-x264-params bframes=0:ref=2:rc-lookahead=0:sync-lookahead=0` |
| A memory abort killed the job with no way forward | One automatic retry at 720×1280, plus human-readable OOM messages |
| Full-page `filter: blur()` aurora layers, `backdrop-filter` panels and a `mix-blend-mode` overlay sat on top of the WASM heap — enough GPU memory on iOS/Android to trigger the browser's "reloaded because it used significant memory" kill | Background is a plain pre-blurred radial gradient (no filter), panels use a solid translucent fill, the scan overlay is plain alpha, and phones keep the background static |
| The live preview `<video>` kept decoding/looping during a transcode | It is paused for the duration of a job |
| FFmpeg emitted a progress event per frame and a log line per stderr write, each re-rendering React and hitting the console | Progress only fires when the rounded percent changes; logs are buffered and stay out of the console in production |
| The whole export accumulated inside the WebAssembly heap while the encoder was still running — a three minute clip never finished on a phone | **Long clips are encoded in 15 second slices**, each one read out and deleted before the next starts, then joined with `-c copy` |

### How long clips stay inside the memory budget

```
source ──► slice 0 (0-15s)  ──► Blob  ──┐
       ──► slice 1 (15-30s) ──► Blob  ──┤   only one slice is ever in the
       ──► slice 2 (30-45s) ──► Blob  ──┤   WASM heap at a time (~5 MB)
       ──► …                             │
                                          └──► concat (-c copy) ──► MP4
```

- The slices are mounted read-only with `WORKERFS` for the join, so the final file is the only thing the heap has to hold — and it is read straight back out in 8 MB blobs.
- Each 8 MB read is wrapped in a `Blob` immediately, letting the browser spill it out of the JS heap.
- Video is capped by rate control (`-maxrate 2.5M` at 720×1280, `6M` at 1080×1920) so an export can never balloon past its budget.
- The clip length comes from the `<video>` element, and from `ffprobe` when the container hides it. The last slice has no `-t`, so a slightly wrong length can never truncate the clip.
- Verified against the real core: a 65 s clip → 5 slices, largest slice 5.5 MB versus a 24.3 MB export, output duration exactly 65.000 s, 9:16, and a clean full decode.

### Phones use the hardware encoder instead

Measuring the WebAssembly pipeline against the real core settled the question of
why phones were dying: **a single 1080p piece costs about 330 MB of heap, and the
number barely moves** whether the job is one 10 second slice, three 10 second
slices, or one 24 second slice. `-threads 1`, `-lowres`, a 540×960 target, a
cheaper scaler and 5 second slices each changed the peak by noise only. Slicing
never reduced the peak — it only stopped *accumulation*, and one piece alone was
already enough to get an iOS tab reclaimed.

So handhelds take a different route entirely (`src/hardware.ts`):

```
<video> ──► canvas 9:16 ──► canvas.captureStream(30) ──┐
                         └► WebAudio tap ──────────────┴─► MediaRecorder ──► MP4
```

- The browser decodes the source with hardware and records the canvas with its
  own H.264 + AAC encoder, so nothing is held in a WebAssembly heap — memory is
  a streaming pipeline of a few dozen megabytes for a clip of any length.
- The recorder is asked for **H.264 + AAC at 48 kHz**, with the H.264 *level*
  matched to the output size: 720×1280 is 3600 macroblocks, so Baseline **3.1**
  (`avc1.42E01F`) is the smallest legal level, and 1080×1920 needs **4.0**
  (`avc1.42E028`). Asking a 720×1280 canvas for Level 3.0 produces a stream that
  is labelled with a level it cannot meet. If a browser only offers a level that
  cannot carry the requested size, the run records the next size down instead of
  falling back to WebAssembly.
- The audio context is created at `sampleRate: 48000`, so the element's audio is
  resampled *before* the AAC encoder sees it. Sources are often 44.1 kHz, which
  TikTok re-processes.
- The draw call is `drawImage(video, 0, 0, 720, 1280)`: X and Y scale
  independently, so the stretch is identical to the CPU path's `scale=` filter.
- It runs in **real time** — a one minute clip takes about a minute. That is the
  trade for a job that cannot be killed for memory.
- If playback with sound is blocked, the run continues without audio and the UI
  says so, rather than pushing the phone back onto the path that crashes.
- The output is verified before it is handed over (dimensions within 20 %, length
  within 12 %). Anything off-spec, or any failure in the hardware path, quietly
  falls back to the WebAssembly pipeline.
- Desktop keeps the WebAssembly path, which is untouched and produces a
  bit-exact, multi-slice export (`-ar 48000` is applied to every AAC track).

### The export is checked, not assumed

`src/mp4.ts` parses the finished file's boxes: the `stsd` sample entries give the
codec fourccs and the `mp4a` entry gives the real sample rate and channel count.
Both ends of the file are scanned, because `moov` sits at the front of a faststart
or fragmented file and at the *end* of an ordinary one.

Verified against files produced by the real core:

| case | reported |
| --- | --- |
| 44.1 kHz source, no resample | H.264 · AAC 44.1 kHz → not upload-ready |
| app's exact CPU argument list | H.264 · AAC 48 kHz, stereo, progressive → ready |
| fragmented MP4 | `fragmented: true` |
| video only | H.264 · no audio → ready |

The result card prints the measured codecs and shows a green "TikTok-ready ·
H.264 + AAC 48 kHz" badge, or an amber warning naming what is off.

Both paths write a run note into `localStorage` as they go. If the tab is still
killed, the next load reports the pipeline, the resolution and the exact
percentage it reached instead of guessing.

The page also warns before unloading while a job runs, has a React error boundary instead of a blank page, and shows a "still going" hint on long clips. If the browser does kill the tab mid-job, the next page load explains what happened (a `sessionStorage` marker survives the reload).

### Mobile / iOS layout

Scrolling and safe areas are handled explicitly, because iOS Safari punishes the usual shortcuts:

- `overflow-x: clip` on `<html>`/`<body>` instead of `hidden` — `hidden` turns the body into a scroll container and is a long-standing cause of pages that refuse to scroll, which reads as content "going behind the screen".
- `.app` uses `min-height: 100dvh` and clips only horizontally, so the sticky header keeps working and nothing gets cut off.
- `<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">` plus `env(safe-area-inset-*)` padding on the header, container and footer keeps content clear of the notch, home indicator and collapsed toolbars.
- Decorative fixed layers are `pointer-events: none`.

## Run locally

```bash
npm install
npm run dev
```

## Build

```bash
npm run build      # self-hosts the 32 MB FFmpeg core in dist/ffmpeg
npm run preview
```

### Hosts with a 25 MiB per-file cap (Cloudflare Pages, Workers assets)

`ffmpeg-core.wasm` is ~32 MB, above Cloudflare's limit for a single asset. The `pages` build slices it into 20 MB + 13 MB chunks plus `parts.json`; the browser stitches them back into a WASM blob before booting the engine.

```bash
npm run build:pages
npx wrangler pages deploy dist --project-name stretchstudio
```

Or connect the repo in the Cloudflare dashboard with build command `npm run build:pages` and output directory `dist`. Static hosting only — no Functions, no server-side processing.

## Deploy to Vercel

`vercel.json` is committed, so connecting the repo (framework: Vite, build `npm run build`, output `dist`) is enough. Every build regenerates the FFmpeg core into `public/ffmpeg/`, which is gitignored.
