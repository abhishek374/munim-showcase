import path from 'path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

// PORT is only used by the dev/preview server — not needed during `vite build`.
// Fall back to a safe default so the production build doesn't crash.
const port = Number(process.env.PORT || '25441');

// BASE_PATH affects asset URL prefixes in the built output, so it must be
// correct at build time. Default to '/' which is the production value.
const basePath = process.env.BASE_PATH || '/';

export default defineConfig({
  base: basePath,
  plugins: [
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@assets': path.resolve(
        import.meta.dirname,
        '..',
        '..',
        'attached_assets',
      ),
    },
    dedupe: ['react', 'react-dom'],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist/public'),
    emptyOutDir: true,
  },
  server: {
    port,
    strictPort: true,
    host: '0.0.0.0',
    allowedHosts: true,
    fs: {
      strict: true,
    },
    // In local dev the API server runs on a separate port; proxy /api/* to it.
    // With API_PORT unset, whatever serves the app must route /api itself.
    proxy: process.env.API_PORT ? {
      '/api': {
        target: `http://localhost:${process.env.API_PORT}`,
        changeOrigin: true,
      },
    } : undefined,
  },
  preview: {
    port,
    host: '0.0.0.0',
    allowedHosts: true,
  },
});
