import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

const launchOptions = { args: ['--font-render-hinting=none'] };

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@web': fileURLToPath(new URL('./src', import.meta.url)) },
    dedupe: ['react', 'react-dom'],
  },
  optimizeDeps: { include: ['react-dom/client'] },
  test: {
    testTimeout: 60_000,
    expect: { poll: { timeout: 10_000 } },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({ launchOptions }),
      viewport: { width: 1440, height: 900 },
      instances: [
        { browser: 'chromium', include: ['__tests__/**/*.browser.test.tsx'] },
        {
          browser: 'chromium',
          name: 'touch',
          include: ['__tests__/**/*.touch.test.tsx'],
          provider: playwright({ launchOptions, contextOptions: { hasTouch: true } }),
        },
      ],
      screenshotFailures: false,
    },
  },
});
