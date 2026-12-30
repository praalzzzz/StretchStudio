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

The page also warns before unloading while a job runs, has a React error boundary instead of a blank page, and shows a "still going" hint on long clips.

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
