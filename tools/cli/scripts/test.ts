/**
 * `bun run test`: the CLI's suite. Arguments go to `bun test`.
 *
 * Called directly, as the native jobs of the CLI workflow call it, it is the
 * whole suite in one process, one file after another: on hosted Windows and
 * macOS machines files running side by side outran their time limits.
 *
 * Under Turbo it is this task's lane, each file in a process of its own and
 * several at a time (`scripts/bun-test-files.ts`): the CLI itself. The suites
 * beside the workflow and release scripts are the lane `test:ci`, and the
 * guards over every workspace's cache lists the lane `test:lists`. Turbo starts
 * both beside it (`with` in `turbo.json`), because what turns one lane leaves
 * the others alone.
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const CLI_LANE = ['src/', 'tests/', 'e2e/'];

/** The most one test may take: bun's own 5 s end tests that spawn git and
 * Docker stand-ins. Beside other suites a test also waits for its turn. */
const SERIAL_TIMEOUT = ['--timeout', '30000'];
const PARALLEL_TIMEOUT = ['--timeout', '120000'];

/** The arguments of the `bun` that runs the suite. */
export function testCommand(
  underTurbo: boolean,
  argv: readonly string[],
): string[] {
  return underTurbo
    ? [
        fileURLToPath(
          new URL('../../../scripts/bun-test-files.ts', import.meta.url),
        ),
        ...PARALLEL_TIMEOUT,
        ...CLI_LANE,
        ...argv,
      ]
    : ['test', ...SERIAL_TIMEOUT, ...argv];
}

if (import.meta.main) {
  // Turbo sets the variable for every task it runs.
  const command = testCommand(
    process.env.TURBO_HASH !== undefined,
    process.argv.slice(2),
  );
  const { status, signal, error } = spawnSync(process.execPath, command, {
    stdio: 'inherit',
  });
  if (error) throw error;
  if (signal) console.error(`bun test was ended by ${signal}`);
  process.exit(status ?? 1);
}
