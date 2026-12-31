import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import react from '@vitejs/plugin-react';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

import { reloadedPackages } from './src/testing/reloaded-packages';
import {
  isolatesFiles,
  sharedWorkers,
  workerCount,
} from './src/testing/shared-workers';
import { yamlImports } from './src/vite/yaml';

const dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [yamlImports(), react()],
  resolve: {
    alias: {
      // More-specific first: `@/tests/*` resolves to the package-root `tests/`
      // dir, while `@/*` continues to resolve to `src/*`. Vite matches aliases
      // in order, so this entry must precede `@`.
      '@/tests': fileURLToPath(new URL('./tests', import.meta.url)),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // vite-plugin-pwa generates this module at build time in a consuming
      // service; here it resolves to a stub so a component that imports it
      // can be rendered (and the hook mocked) under test.
      'virtual:pwa-register/react': fileURLToPath(
        new URL('./tests/stubs/pwa-register-react.ts', import.meta.url),
      ),
    },
  },
  test: {
    // jsdom logs "Not implemented: getComputedStyle … pseudo-elements" on
    // every axe pseudo-element probe; drop the known noise so the buffered
    // console output stays small. Inherited by every project via `extends`.
    onConsoleLog(log: string) {
      if (log.includes('Not implemented:')) return false;
      return undefined;
    },
    projects: [
      {
        extends: true,
        plugins: [reloadedPackages()],
        test: {
          name: 'unit',
          environment: 'jsdom',
          // A worker keeps jsdom and the packages it loaded and runs many
          // files; the first setup file resets it before each.
          isolate: isolatesFiles(),
          pool: sharedWorkers('forks'),
          maxWorkers: workerCount(6),
          setupFiles: ['./src/testing/fresh-file.ts', './tests/setup.ts'],
          // A ceiling for each test, not added time: beside the other suites
          // the 5 s default ends tests that only wait for the processor.
          testTimeout: 30_000,
          globals: true,
          include: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.{ts,tsx}'],
          // `*.browser.test.tsx` are real-Chromium component tests owned by
          // the `browser` project: they assert things jsdom fakes (layout,
          // focus trapping), so they must not run under jsdom.
          exclude: ['node_modules', 'dist', '**/*.browser.test.{ts,tsx}'],
          css: true,
        },
      },
      {
        extends: true,
        test: {
          name: 'browser',
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
          include: ['src/**/*.browser.test.{ts,tsx}'],
          exclude: ['node_modules', 'dist'],
        },
      },
      {
        extends: true,
        plugins: [
          storybookTest({
            configDir: path.join(dirname, '.storybook'),
          }),
        ],
        test: {
          name: 'storybook',
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
});
