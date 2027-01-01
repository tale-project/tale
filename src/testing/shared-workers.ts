import { availableParallelism } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

import {
  ForksPoolWorker,
  ThreadsPoolWorker,
  type PoolOptions,
  type PoolRunnerInitializer,
  type PoolTask,
} from 'vitest/node';

import { HEAP_LIMIT_ENV } from './worker-heap.ts';

/**
 * Vitest pools whose workers run many files and are replaced before they grow
 * large, for a project that turns `isolate` off:
 *
 *     isolate: isolatesFiles(),
 *     pool: sharedWorkers('forks'),
 *     maxWorkers: workerCount(6),
 *     setupFiles: ['@tale/ui/testing/fresh-file', './tests/setup.ts'],
 *
 * Vitest itself keeps such a worker until the run ends. A component suite
 * leaves something behind with every file (a listener on `window` holds the
 * modules that added it), and the platform's grew to 12 GB. Here a worker
 * whose heap has passed the limit takes no further file, and a new one goes
 * on. `fresh-file` frees the garbage first (`worker-heap.ts`), so that counts
 * what the worker cannot let go of.
 *
 * The workers are Vitest's own forks and threads under a name of their own:
 * Vitest takes its built-in worker for `forks` and `threads` before it looks
 * at the pool a config brings.
 */

const MEBIBYTE = 1024 * 1024;

/** What a worker's heap may hold before it takes no further file. */
const DEFAULT_HEAP_LIMIT_MB = 512;

const POOL_NAMES = {
  forks: 'shared-forks',
  threads: 'shared-threads',
} as const;

// Node loads this file with a Vitest config, and strips types without
// rewriting syntax: plain fields, no parameter properties.

/** Decides whether a worker takes another file. */
export class WorkerReuse {
  readonly #environment: PoolOptions['environment'];
  readonly #limitBytes: number;
  #heapBytes = 0;

  constructor(environment: PoolOptions['environment'], limitBytes: number) {
    this.#environment = environment;
    this.#limitBytes = limitBytes;
  }

  /** Reads the heap a worker reports with every file it finishes. */
  observe(message: unknown): void {
    if (
      typeof message === 'object' &&
      message !== null &&
      'usedMemory' in message &&
      typeof message.usedMemory === 'number'
    ) {
      this.#heapBytes = message.usedMemory;
    }
  }

  allows(task: Pick<PoolTask, 'context'>): boolean {
    return (
      this.#heapBytes < this.#limitBytes &&
      isDeepStrictEqual(task.context.environment, this.#environment)
    );
  }
}

/** The same options, with the limit where `fresh-file` finds it. */
function withHeapLimit(options: PoolOptions, limitBytes: number): PoolOptions {
  return {
    ...options,
    env: { ...options.env, [HEAP_LIMIT_ENV]: String(limitBytes) },
  };
}

class SharedFork extends ForksPoolWorker {
  override readonly name = POOL_NAMES.forks;
  readonly reportMemory = true;
  readonly #reuse: WorkerReuse;

  constructor(options: PoolOptions, limitBytes: number) {
    super(withHeapLimit(options, limitBytes));
    this.#reuse = new WorkerReuse(options.environment, limitBytes);
  }

  override deserialize(data: unknown): unknown {
    const message = super.deserialize(data);
    this.#reuse.observe(message);
    return message;
  }

  canReuse(task: PoolTask): boolean {
    return this.#reuse.allows(task);
  }
}

class SharedThread extends ThreadsPoolWorker {
  override readonly name = POOL_NAMES.threads;
  readonly reportMemory = true;
  readonly #reuse: WorkerReuse;

  constructor(options: PoolOptions, limitBytes: number) {
    super(withHeapLimit(options, limitBytes));
    this.#reuse = new WorkerReuse(options.environment, limitBytes);
  }

  override deserialize(data: unknown): unknown {
    const message = super.deserialize(data);
    this.#reuse.observe(message);
    return message;
  }

  canReuse(task: PoolTask): boolean {
    return this.#reuse.allows(task);
  }
}

/** `--maxWorkers`, as Vitest reads it: a count, or a share of the processors. */
function requestedWorkers(
  argv: readonly string[],
  processors: number,
): number | undefined {
  const index = argv.findIndex((argument) =>
    /^--max-?workers(?:=|$)/i.test(argument),
  );
  if (index === -1) return undefined;
  const value = argv[index]?.split('=')[1] ?? argv[index + 1] ?? '';
  if (!/^\d+%?$/.test(value)) return undefined;
  const count = Number.parseInt(value, 10);
  return Math.max(
    1,
    value.endsWith('%') ? Math.floor((processors * count) / 100) : count,
  );
}

/**
 * How many workers this machine runs: one processor is left for Vitest itself,
 * `atMost` bounds the memory of a wide machine. Never fewer than two, because
 * Vitest hands a single worker every file at once and then never replaces it.
 *
 * `--maxWorkers` on the command line wins. It has to be read here: Vitest lets
 * a count in a project's configuration, inherited ones included, beat the flag.
 */
export function workerCount(
  atMost = Number.POSITIVE_INFINITY,
  { processors = availableParallelism(), argv = process.argv } = {},
): number {
  return (
    requestedWorkers(argv, processors) ??
    Math.max(2, Math.min(processors - 1, atMost))
  );
}

/**
 * `isolate` for a project whose workers run many files: false, unless
 * `TALE_TEST_ISOLATE=true` gives every file a worker of its own again.
 *
 * A package stays in a shared worker with whatever a file did to it. Code that
 * leans on that passes after such a file and fails in production, and no reset
 * can promise to know every such package. Isolated it fails here too, so run
 * the suites that way now and then; this repository does every night
 * (`.forgejo/workflows/isolated-tests.yml`).
 */
export function isolatesFiles({
  env = process.env,
}: { env?: Readonly<Record<string, string | undefined>> } = {}): boolean {
  const value = env.TALE_TEST_ISOLATE ?? '';
  if (!['', 'true', 'false'].includes(value)) {
    throw new Error(`TALE_TEST_ISOLATE is "${value}", not "true" or "false"`);
  }
  return value === 'true';
}

export function sharedWorkers(
  kind: 'forks' | 'threads',
  heapLimitMb = DEFAULT_HEAP_LIMIT_MB,
): PoolRunnerInitializer {
  const limitBytes = heapLimitMb * MEBIBYTE;
  return {
    name: POOL_NAMES[kind],
    createPoolWorker: (options) =>
      kind === 'forks'
        ? new SharedFork(options, limitBytes)
        : new SharedThread(options, limitBytes),
  };
}
