import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = '@ffmpeg/core/dist/esm';
const out = 'public/ffmpeg/st';
const dest = resolve(root, out);

// Cloudflare Pages (and Workers static assets) reject any single file over
// 25 MiB, and ffmpeg-core.wasm is ~32 MB. `--split` slices the wasm into
// sub-25 MiB chunks plus a manifest; the app stitches them back together in
// the browser with a Blob, so the engine is still self-hosted.
const SPLIT = process.argv.includes('--split');
const CHUNK_BYTES = 20 * 1024 * 1024;

const src = resolve(root, 'node_modules', pkg);

rmSync(dest, { recursive: true, force: true });

if (!existsSync(src)) {
  console.warn(`[stretchstudio] Skipping ${pkg}: not installed`);
  process.exit(0);
}

mkdirSync(dest, { recursive: true });
copyFileSync(resolve(src, 'ffmpeg-core.js'), resolve(dest, 'ffmpeg-core.js'));

if (!SPLIT) {
  copyFileSync(resolve(src, 'ffmpeg-core.wasm'), resolve(dest, 'ffmpeg-core.wasm'));
  console.log(`[stretchstudio] Copied ${pkg} -> ${out}`);
  process.exit(0);
}

const wasm = readFileSync(resolve(src, 'ffmpeg-core.wasm'));
const parts = [];
let offset = 0;
let index = 0;
while (offset < wasm.length) {
  const end = Math.min(offset + CHUNK_BYTES, wasm.length);
  const name = `ffmpeg-core.wasm.${index}`;
  writeFileSync(resolve(dest, name), wasm.subarray(offset, end));
  parts.push(name);
  offset = end;
  index += 1;
}
writeFileSync(
  resolve(dest, 'parts.json'),
  `${JSON.stringify({ wasmParts: parts, totalBytes: wasm.length }, null, 2)}\n`,
);
console.log(`[stretchstudio] Split ${wasm.length} byte core -> ${out} (${parts.join(', ')})`);
