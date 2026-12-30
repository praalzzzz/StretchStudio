# StretchStudio

Turn any video into the viral **StretchTok** look — pulled **upwards** into a permanent **9:16 (1080×1920)** MP4. No login, no upload, no limits.

## What "stretch" means here

StretchTok isn't a crop, a rotate, or blurred letterboxing. The entire source frame is remapped to 9:16 by scaling X and Y **independently**, so everything gets tall and narrow (the classic stretched-res / elongated effect) while 100% of the original picture survives:

```
-vf scale=1080:1920:flags=bicubic,setsar=1
```

`setsar=1` forces square pixels so players display the exact 9:16 distortion instead of compensating with source pixel-aspect metadata. Audio is carried over as AAC (with an optional mute toggle), and output is a standard H.264 MP4 with `+faststart` for TikTok, Reels, and Shorts.

## Why it has no limits

Everything runs locally in the browser with [FFmpeg WebAssembly](https://ffmpegwasm.github.io/). Your file never leaves your device, so there's no server storage, queue, account, watermark, or file-size cap imposed by the app (only your device's RAM).

- Multi-threaded WASM core on desktop-class cross-origin isolated browsers (COOP/COEP headers in `vercel.json` and `vite.config.ts`).
- Memory-friendly single-thread core on mobile and as an automatic fallback.
- Cores are copied from npm packages into `public/ffmpeg/` at install/build time and self-hosted — no third-party CDN required.

## Run locally

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
npm run preview
```

## Deploy

Configured for Vercel (`vercel.json`). Connect the repo and deploy — Vercel runs `npm install` + `npm run build`, which bundles both FFmpeg cores as static assets.
