/**
 * `bun run --filter @tale/platform test`: the platform's node suites, every
 * lane of them. Arguments go to Vitest, so a path runs the files it names:
 *
 *     bun run --filter @tale/platform test backend/domains/chat
 *
 * Under Turbo the script runs the `server` lane alone. Turbo starts the other
 * lanes itself, beside it (`with` in `turbo.json`), because each caches its
 * verdict on inputs of its own. The component suite is `test:ui`.
 */

import { spawnSync } from 'node:child_process';

/** The node projects of `vitest.config.ts`, and the Turbo task of each. */
export const LANES = {
  server: 'test',
  app: 'test:app',
  guards: 'test:guards',
  image: 'test:image',
  pii: 'test:pii',
} as const;

if (import.meta.main) {
  // Turbo sets the variable for every task it runs.
  const lanes = process.env.TURBO_HASH ? ['server'] : Object.keys(LANES);
  const { status, signal, error } = spawnSync(
    'bunx',
    [
      'vitest',
      '--run',
      ...lanes.flatMap((lane) => ['--project', lane]),
      ...process.argv.slice(2),
    ],
    { stdio: 'inherit' },
  );
  if (error) throw error;
  if (signal) console.error(`vitest was ended by ${signal}`);
  process.exit(status ?? 1);
}
