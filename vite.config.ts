import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The FFmpeg engine runs single-threaded, so no COOP/COEP (and no
// SharedArrayBuffer) is needed — which also keeps the page embeddable.
export default defineConfig({
  plugins: [react()],
  server: { host: '0.0.0.0', allowedHosts: true },
  preview: { host: '0.0.0.0', allowedHosts: true },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 800,
  },
});
