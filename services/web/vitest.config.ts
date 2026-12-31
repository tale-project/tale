import { reloadedPackages } from '@tale/ui/testing/reloaded-packages';
import {
  isolatesFiles,
  sharedWorkers,
  workerCount,
} from '@tale/ui/testing/shared-workers';
import { yamlImports } from '@tale/ui/vite/yaml';
import viteReact from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

import { marketingContentImports } from './lib/content/vite';

export default defineConfig({
  plugins: [
    marketingContentImports(),
    viteReact(),
    reloadedPackages(),
    yamlImports(),
  ],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    // A worker keeps jsdom and the packages it loaded and runs many files; the
    // first setup file resets it before each.
    isolate: isolatesFiles(),
    pool: sharedWorkers('forks'),
    maxWorkers: workerCount(6),
    setupFiles: ['@tale/ui/testing/fresh-file', './tests/setup.ts'],
    // A ceiling for each test, not added time: beside the other suites the 5 s
    // default ends tests that only wait for the processor.
    testTimeout: 30_000,
    include: ['**/*.test.{ts,tsx}'],
    // `tests/e2e/**` is Playwright's (`*.spec.ts`); keep Vitest out of it.
    // `tests/prerender/**` needs a built `dist/` — run via `test:prerender`.
    exclude: [
      'node_modules',
      'dist',
      'dist-ssr',
      '.storybook',
      'tests/e2e',
      'tests/prerender',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      thresholds: { branches: 80, functions: 80, lines: 80, statements: 80 },
    },
  },
});
