import path from 'path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Frontend test config — deliberately separate from vite.config.ts.
 *
 * The dev/build config pulls in Tailwind, which a jsdom test run does not
 * need. Keeping the test config narrow
 * makes `vitest run` independent of how the app happens to be served.
 *
 * The `@` alias is duplicated from vite.config.ts on purpose: tests import the
 * real components through the same specifiers the app uses, so the alias has to
 * resolve identically or the tests would be exercising different modules.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@assets': path.resolve(import.meta.dirname, '..', '..', 'attached_assets'),
    },
    dedupe: ['react', 'react-dom'],
  },
  test: {
    // Ask.tsx is a real component: it needs a DOM, not a node shim.
    environment: 'jsdom',
    globals: true,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: [path.resolve(import.meta.dirname, 'src/test/setup.ts')],
    // Frontend tests are hermetic — no database, no network — so the generous
    // timeouts the api-server suite needs would only hide a hang here.
    testTimeout: 10_000,
  },
});
