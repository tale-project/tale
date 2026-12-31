import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PACKAGE_ROOT = path.join(import.meta.dirname, '../..');
const VITEST_CLI = path.join(
  path.dirname(
    createRequire(import.meta.url).resolve('vitest/package.json', {
      paths: [PACKAGE_ROOT],
    }),
  ),
  'vitest.mjs',
);

export interface NestedRun {
  status: number | null;
  /** Both streams, for the message of a failed expectation. */
  output: string;
  /** What the test files wrote into `reports/`, by file name. */
  reports: Record<string, string>;
}

/**
 * Runs `files` as a suite of their own, in a Vitest process of its own, with
 * the `test` options in `options` (source text, so it may call the helpers of
 * `src/testing`), and the Vite `plugins` named (source text too). The files run
 * in the order of their names.
 */
export function runNestedVitest(
  options: string,
  files: Record<string, string>,
  plugins = '',
): NestedRun {
  // A build tool names files by their real path, and macOS links its
  // temporary directory.
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'nested-vitest-'));
  try {
    mkdirSync(path.join(root, 'reports'));
    symlinkSync(
      path.join(PACKAGE_ROOT, '../../node_modules'),
      path.join(root, 'node_modules'),
      'dir',
    );
    for (const [name, source] of Object.entries(files)) {
      writeFileSync(path.join(root, name), source);
    }
    writeFileSync(
      path.join(root, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import { reloadedPackages } from ${JSON.stringify(path.join(PACKAGE_ROOT, 'src/testing/reloaded-packages.ts'))};
import { isolatesFiles, sharedWorkers, workerCount } from ${JSON.stringify(path.join(PACKAGE_ROOT, 'src/testing/shared-workers.ts'))};

class ByName extends BaseSequencer {
  async sort(files) {
    return files.toSorted((a, b) => (a.moduleId < b.moduleId ? -1 : 1));
  }
}
const FRESH_FILE = ${JSON.stringify(path.join(PACKAGE_ROOT, 'src/testing/fresh-file.ts'))};

export default defineConfig({
  plugins: [${plugins}],
  server: { fs: { strict: false } },
  test: { sequence: { sequencer: ByName }, ${options} },
});
`,
    );
    // The outer run's own settings (its worker, its reporters) are not this one's.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith('VITEST'),
      ),
    );
    const { status, stdout, stderr, error } = spawnSync(
      process.execPath,
      [VITEST_CLI, '--run', '--root', root],
      { cwd: root, env, encoding: 'utf8', timeout: 60_000 },
    );
    if (error) throw error;
    const reports = path.join(root, 'reports');
    return {
      status,
      output: `${stdout}\n${stderr}`,
      reports: Object.fromEntries(
        readdirSync(reports).map((name) => [
          name,
          readFileSync(path.join(reports, name), 'utf8'),
        ]),
      ),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
