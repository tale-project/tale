import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

/**
 * What the pool of `shared-workers.ts` and the reset of `fresh-file.ts` tell
 * each other about a worker's heap. The two run in different processes.
 */

/** Names, in a worker's environment, the bytes its heap may hold. */
export const HEAP_LIMIT_ENV = 'TALE_TEST_WORKER_HEAP_LIMIT';

/** Has V8 free what nothing refers to any more, without a flag at start. */
function collectGarbage(): void {
  setFlagsFromString('--expose-gc');
  const collect: unknown = runInNewContext('gc');
  setFlagsFromString('--no-expose-gc');
  if (typeof collect === 'function') collect();
}

/**
 * Makes the heap a full worker reports the heap it cannot free. V8 collects
 * when it finds the time, which on a busy machine is late: a worker then
 * reports mostly garbage, is replaced after a few files, and the new one loads
 * every package again on the machine that had no time to begin with.
 */
export function settleHeap(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const limit = Number(environment[HEAP_LIMIT_ENV] ?? 0);
  if (limit > 0 && process.memoryUsage().heapUsed >= limit) collectGarbage();
}
