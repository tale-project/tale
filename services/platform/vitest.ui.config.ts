import path from 'node:path';

import { reloadedPackages } from '@tale/ui/testing/reloaded-packages';
import {
  isolatesFiles,
  sharedWorkers,
  workerCount,
} from '@tale/ui/testing/shared-workers';
import { messageTopics } from '@tale/ui/vite/message-topics';
import { yamlImports } from '@tale/ui/vite/yaml';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The yaml transform matches the root vitest config — UI components import
  // the message catalogs (messages/<locale>/*.yml) through the i18n layer,
  // and bring the English topics they read as they do in the app.
  plugins: [
    react(),
    reloadedPackages(),
    yamlImports(),
    messageTopics({ messagesDir: path.join(import.meta.dirname, 'messages') }),
  ],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    // A worker keeps jsdom and the packages it loaded and runs many files; the
    // first setup file resets it before each. A worker per file loaded them
    // 861 times over, half of the run.
    isolate: isolatesFiles(),
    pool: sharedWorkers('forks'),
    // Each worker holds a jsdom + axe + React heap of up to a gigabyte, so the
    // count is what bounds the memory of a wide machine.
    maxWorkers: workerCount(6),
    setupFiles: ['@tale/ui/testing/fresh-file', './tests/setup-ui.ts'],
    // A ceiling for each test, not added time: beside the other suites the 5 s
    // default ends tests that only wait for their turn on the processor.
    testTimeout: 30_000,
    // jsdom logs "Not implemented: getComputedStyle … pseudo-elements" on every
    // axe pseudo-element probe — thousands per run. Vitest buffers captured
    // console output, so dropping this known-noise keeps the buffer small.
    onConsoleLog(log) {
      if (log.includes('Not implemented:')) return false;
      return undefined;
    },
    include: [
      'app/components/**/*.test.{ts,tsx}',
      'app/features/**/*.test.{ts,tsx}',
      'app/hooks/**/*.test.{ts,tsx}',
      'app/routes/**/*.test.{ts,tsx}',
    ],
    // `*.browser.test.tsx` are real-Chromium component tests owned by the
    // `browser` vitest project (`test:browser`); they assert things jsdom fakes
    // (real layout/getBoundingClientRect, React Flow geometry, focus trapping),
    // so they must NOT run under this jsdom config even though the glob matches.
    exclude: [
      'node_modules',
      '.next',
      'dist',
      'backend/**',
      '**/*.browser.test.{ts,tsx}',
      // Reads the backend's source as text, and runs with the guards for it
      // (REPOSITORY_READERS in vitest.config.ts).
      'app/features/tasks/lib/display.test.ts',
    ],
    deps: {
      optimizer: {
        web: {
          include: ['@exodus/bytes', 'html-encoding-sniffer'],
        },
      },
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'json'],
      include: ['app/components/**/*.{ts,tsx}'],
      exclude: ['**/*.stories.{ts,tsx}', '**/*.test.{ts,tsx}', '**/index.ts'],
      thresholds: {
        branches: 80,
        functions: 80,
        lines: 80,
        statements: 80,
      },
    },
    css: true,
  },
});
