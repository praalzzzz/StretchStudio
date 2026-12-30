import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targets = [
  ['@ffmpeg/core/dist/esm', 'public/ffmpeg/st'],
  ['@ffmpeg/core-mt/dist/esm', 'public/ffmpeg/mt'],
];
const files = ['ffmpeg-core.js', 'ffmpeg-core.wasm'];

for (const [pkg, out] of targets) {
  const src = resolve(root, 'node_modules', pkg);
  const dest = resolve(root, out);
  if (!existsSync(src)) {
    console.warn(`[stretchstudio] Skipping ${pkg}: not installed`);
    continue;
  }
  mkdirSync(dest, { recursive: true });
  for (const file of files) {
    copyFileSync(resolve(src, file), resolve(dest, file));
  }
  console.log(`[stretchstudio] Copied ${pkg} -> ${out}`);
}
