import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { reloadedPackages } from '@tale/ui/testing/reloaded-packages';
import {
  isolatesFiles,
  sharedWorkers,
  workerCount,
} from '@tale/ui/testing/shared-workers';
import { messageTopics } from '@tale/ui/vite/message-topics';
import { yamlImports } from '@tale/ui/vite/yaml';
import {
  defineConfig,
  type TestProjectConfiguration,
  type ViteUserConfig,
} from 'vitest/config';

const dirname = path.dirname(fileURLToPath(import.meta.url));

/** Run by `vitest.ui.config.ts` (`test:ui`), in jsdom. */
const COMPONENT_TESTS = [
  'app/components/**/*.test.{ts,tsx}',
  'app/features/**/*.test.{ts,tsx}',
  'app/hooks/**/*.test.{ts,tsx}',
  'app/routes/**/*.test.{ts,tsx}',
];

/** The guards that run the image's shell scripts (`Dockerfile`, `env.sh`, the entrypoint). */
const IMAGE_GUARDS = [
  'dockerfile-fail-closed',
  'extra-ca-certs',
  'privilege-drop',
  'ssrf-firewall',
  'web-tier-env',
].map((name) => `tests/guards/${name}.guard.test.ts`);

/**
 * Suites outside `tests/guards` that read the repository as text all the same:
 * the keys every screen uses, the pages and routes the app has, the manual, the
 * automations the documentation shows, the backend's own source. They sit beside
 * what they hold and run with the guards, so that a page of documentation leaves
 * `server` alone, and a route the components.
 */
const REPOSITORY_READERS = [
  'app/features/tasks/lib/display.test.ts',
  'backend/core/connector_credentials/catalog_docs.test.ts',
  'backend/core/tasks/limits_docs.test.ts',
  'backend/domains/automations/routes.reserved-segments.test.ts',
  'backend/domains/mcp/settings/coverage.test.ts',
  'lib/engine/api/document-yaml.test.ts',
  'lib/engine/api/version-patch.test.ts',
  'lib/engine/core/analysis/corpus.test.ts',
  'lib/engine/core/diff/automation.test.ts',
  'lib/engine/core/diff/corpus.test.ts',
  'lib/i18n/messages.test.ts',
  'lib/i18n/topic-references.test.ts',
  'lib/mcp/endpoint-docs.test.ts',
  'lib/mcp/settings-docs.test.ts',
  'lib/shared/authenticator-name-docs.test.ts',
  'lib/shared/schemas/automation-versions.test.ts',
];

/**
 * A per-TEST ceiling, not added wall-clock: it ends a test that hangs. One that
 * runs a chain of real programs (git, a shell script) takes 4 s on its own and
 * has taken 34 s beside the other suites.
 */
const LOADED_WORKER_TIMEOUT_MS = 120_000;

/**
 * A worker runs many files, and `@tale/ui/testing/fresh-file` resets it before
 * each: a process per file spent two thirds of the run importing the same
 * packages and modules again.
 */
const sharedWorker = {
  environment: 'node',
  isolate: isolatesFiles(),
  pool: sharedWorkers('forks'),
  setupFiles: ['@tale/ui/testing/fresh-file', './tests/setup-server.ts'],
  testTimeout: LOADED_WORKER_TIMEOUT_MS,
};

/** The projects that need Chromium. */
const BROWSER_PROJECTS = new Set(['browser', 'storybook']);

/** The projects a run is limited to with `--project`; none means all of them. */
const chosenProjects = process.argv.flatMap((argument, index, all) =>
  argument === '--project'
    ? [all[index + 1] ?? '']
    : argument.startsWith('--project=')
      ? [argument.slice('--project='.length)]
      : [],
);

/**
 * The projects of `BROWSER_PROJECTS`. Their providers and the whole Storybook
 * configuration load with them, so a run that names other projects leaves them
 * out: a node lane starts without them, and none of their files can turn it.
 */
async function browserProjects(): Promise<TestProjectConfiguration[]> {
  const exact = chosenProjects.every((name) => /^[\w-]+$/.test(name));
  if (
    chosenProjects.length > 0 &&
    exact &&
    !chosenProjects.some((name) => BROWSER_PROJECTS.has(name))
  ) {
    return [];
  }
  const [{ playwright }, { storybookTest }] = await Promise.all([
    import('@vitest/browser-playwright'),
    import('@storybook/addon-vitest/vitest-plugin'),
  ]);
  return [
    {
      extends: true,
      test: {
        // Component-in-browser tests. Named `browser` (not `browser-e2e`)
        // so "e2e" unambiguously means the Playwright suite in `e2e/`.
        name: 'browser',
        browser: {
          enabled: true,
          headless: true,
          provider: playwright(),
          instances: [{ browser: 'chromium' }],
        },
        include: ['**/*.browser.test.{ts,tsx}'],
        exclude: ['node_modules', 'dist', 'tests/e2e/**'],
        testTimeout: LOADED_WORKER_TIMEOUT_MS,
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
  ];
}

export default defineConfig(async (): Promise<ViteUserConfig> => ({
  // Every project inherits the root plugins via `extends: true`; the yaml
  // transform must run everywhere message catalogs are imported, and the
  // modules that read messages bring their English as they do in the app.
  plugins: [
    yamlImports(),
    messageTopics({ messagesDir: path.join(dirname, 'messages') }),
  ],
  resolve: {
    // Match the app's React singleton across workspace and browser dependencies.
    dedupe: ['react', 'react-dom'],
    tsconfigPaths: true,
  },
  // In browser mode Vite pre-bundles only what its first scan reaches; the
  // dependencies the component tests import are otherwise found one test
  // file at a time while the run is under way, and every late find
  // re-bundles and reloads the page — killing the files in flight ("Vitest
  // failed to find the current suite", a second React inside Radix). Scan
  // the browser test files themselves, and name the packages the runs kept
  // discovering late, so the first bundle is the last.
  optimizeDeps: {
    entries: ['**/*.browser.test.{ts,tsx}'],
    include: [
      // The code editor loads CodeMirror behind a dynamic import; found
      // only when a test opens a code field, it would re-optimise mid-run
      // and load a second React.
      '@codemirror/autocomplete',
      '@codemirror/commands',
      '@codemirror/lang-javascript',
      '@codemirror/lang-json',
      '@codemirror/lang-yaml',
      '@codemirror/language',
      '@codemirror/search',
      '@codemirror/state',
      '@codemirror/view',
      '@lezer/common',
      '@lezer/highlight',
      '@lezer/markdown',
      '@milkdown/kit/plugin/listener',
      '@radix-ui/react-toast',
      '@radix-ui/react-toggle-group',
      '@sentry/browser',
      '@sentry/tanstackstart-react',
      'ajv',
      // The flow canvas lays itself out with ELK behind a dynamic import.
      'elkjs/lib/elk-api',
      'elkjs/lib/elk.bundled.js',
      'framer-motion',
      'he',
      'qrcode.react',
      'react-dom/client',
      'recharts',
      'striptags',
      'swagger-ui-react',
    ],
  },
  test: {
    // Of the whole run, not of one project: Vitest wants projects that run
    // together to agree. A small lane's script asks for fewer (`--maxWorkers`),
    // and the cap leaves a wide machine room for the suites beside this one.
    maxWorkers: workerCount(8),
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
    },
    // No project here runs in jsdom: the jsdom suite is `vitest.ui.config.ts`
    // alone, the one `test:ui` and CI run. As a project it would lose that
    // config's root-only settings (the worker cap, the console filter), and a
    // second copy drifts from it (`tests/guards/jsdom-suite.guard.test.ts`).
    projects: [
      // The node projects below are the lanes of `scripts/test.ts`: each is a
      // Turbo task with inputs of its own, so a change re-runs the lanes that
      // can tell the difference. A file no other lane names runs in `server`.
      {
        extends: true,
        plugins: [reloadedPackages()],
        test: {
          ...sharedWorker,
          name: 'server',
          include: ['**/*.test.{ts,tsx}'],
          exclude: [
            'node_modules',
            'dist',
            // Playwright E2E suite — owned by playwright.config.ts.
            'tests/e2e/**',
            '**/*.config.{js,ts}',
            '**/.{idea,git,cache,output,temp}/**',
            // Component, feature, hook and route tests are the jsdom suite of
            // `vitest.ui.config.ts` (`test:ui`), the rest of `app/` the `app`
            // project.
            'app/**',
            '**/*.browser.test.{ts,tsx}',
            'tests/guards/**',
            ...REPOSITORY_READERS,
            'tests/pii/**',
            'lib/pii/**/*.test.{ts,tsx}',
            // Bun container/integration suites (`*-test.ts`) are run directly
            // via `bun tests/integration/<name>.ts`, never by vitest.
            'tests/integration/**',
          ],
        },
      },
      {
        extends: true,
        plugins: [reloadedPackages()],
        test: {
          ...sharedWorker,
          // What the browser runs that is no component: the adapters, the
          // session and the loaders. The one node lane that reaches the
          // screens, so the one a component's change re-runs.
          name: 'app',
          include: ['app/**/*.test.{ts,tsx}'],
          exclude: [...COMPONENT_TESTS, '**/*.browser.test.{ts,tsx}'],
        },
      },
      {
        extends: true,
        plugins: [reloadedPackages()],
        test: {
          ...sharedWorker,
          // Suites that read the repository as text. Any file can turn them.
          name: 'guards',
          include: ['tests/guards/**/*.test.{ts,tsx}', ...REPOSITORY_READERS],
          exclude: IMAGE_GUARDS,
        },
      },
      {
        extends: true,
        test: {
          // The image's own shell scripts, run for real against stand-ins:
          // most of the guards' time, and nothing but those scripts turns
          // them. They load no module of ours, so there is none to reset.
          name: 'image',
          environment: 'node',
          isolate: isolatesFiles(),
          // Above the suites' own limit for a script that hangs.
          testTimeout: LOADED_WORKER_TIMEOUT_MS,
          include: IMAGE_GUARDS,
        },
      },
      {
        extends: true,
        test: {
          name: 'pii',
          environment: 'node',
          include: ['tests/pii/**/*.test.ts', 'lib/pii/**/*.test.ts'],
          testTimeout: LOADED_WORKER_TIMEOUT_MS,
          // The data-driven suite fans out to 67k+ cases — per-test
          // isolation would rebuild the shared scrubbers constantly. The
          // engine is pure; tests share no mutable state, so not even the
          // reset between files runs here.
          isolate: isolatesFiles(),
        },
      },
      ...(await browserProjects()),
    ],
  },
}));
