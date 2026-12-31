/**
 * Run a workspace's `bun test` suite with every test file in a process of its
 * own, several at a time:
 *
 *     "test": "bun ../../scripts/bun-test-files.ts --timeout 120000"
 *
 * `bun test` runs its files one after another in one process. That is right
 * for a suite that computes, and wrong for one that waits: the CLI's, the
 * spawner's and runnerd's files start programs and let clocks run, so a run
 * took ten minutes with the machine idle. A process per file also ends what
 * one leaves behind for the next: `mock.module` replaces a module for the
 * whole process, and which file ran first depended on the directory order.
 *
 * Arguments that start with `-` go to every `bun test`; the others select
 * files the way `bun test` does (a path, or a part of one). `--workers N`, or
 * TALE_TEST_WORKERS, sets how many files run at once.
 *
 * Bun's own `--parallel` is not used: with two workers, runs of the CLI suite
 * on Linux and macOS stopped without a summary (CI.md). A file that hangs here
 * is ended after `FILE_LIMIT_MS` and named.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';

/** The names `bun test` takes for test files, outside what it never enters. */
const TEST_FILES =
  '**/{*.test,*.spec,*_test,*_spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}';
const NEVER_ENTERED = /(^|\/)(node_modules|\.[^/]+)\//;

/**
 * How long one process may run. The slowest file takes under a minute; a
 * process still there after this has stopped, and the run says where.
 */
const FILE_LIMIT_MS = 10 * 60_000;

/** Files this small run together: a process costs more than their tests do. */
const SMALL_FILE_BYTES = 6_000;
const SMALL_FILES_TOGETHER = 6;

export interface Options {
  workers: number;
  selectors: string[];
  passThrough: string[];
}

export function parseArguments(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  cpus: number,
): Options {
  const selectors: string[] = [];
  const passThrough: string[] = [];
  let workers = env.TALE_TEST_WORKERS;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    if (argument === '--workers') {
      index += 1;
      workers = argv[index];
    } else if (argument.startsWith('--workers=')) {
      workers = argument.slice('--workers='.length);
    } else if (argument === '--timeout' || argument === '-t') {
      index += 1;
      passThrough.push(argument, argv[index] ?? '');
    } else if (argument.startsWith('-')) {
      passThrough.push(argument);
    } else {
      selectors.push(argument.replace(/^\.\//, ''));
    }
  }
  if (workers !== undefined && !/^[1-9]\d*$/.test(workers)) {
    throw new Error(`the worker count is "${workers}", not a whole number`);
  }
  return {
    // The files wait more than they compute, so a machine of two processors
    // carries four of them; eight is what a laptop carries beside other checks.
    workers: workers ? Number(workers) : Math.min(8, Math.max(4, cpus)),
    selectors,
    passThrough,
  };
}

/** The test files under `root` that `selectors` name, all without one. */
export function findTestFiles(
  root: string,
  selectors: readonly string[],
): string[] {
  return [...new Bun.Glob(TEST_FILES).scanSync({ cwd: root })]
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !NEVER_ENTERED.test(file))
    .filter(
      (file) =>
        selectors.length === 0 ||
        selectors.some((selector) => file.includes(selector)),
    )
    .sort();
}

/**
 * The lines on which a test file starts a server on any free port and names no
 * address for it. Such a server listens on every address, and macOS may hand it
 * a port that the server of a file beside it, or any other program, holds on
 * 127.0.0.1: the test asks there, and that one answers. Read by the layout the
 * formatter gives an object: on one line, or a line for each key.
 */
export function openServers(source: string): number[] {
  const lines = source.split('\n');
  return lines.flatMap((line, index) => {
    const call = /^(\s*).*\bBun\.serve(?:<[^(]*>)?\(\{(.*)$/.exec(line);
    if (!call) return [];
    const [, indent = '', sameLine = ''] = call;
    const after = lines.slice(index + 1);
    const keys = after
      .slice(
        0,
        after.findIndex((next) => next.startsWith(`${indent}}`)),
      )
      .filter((next) => /^ {2}\S/.test(next.slice(indent.length)));
    const own = sameLine === '' ? keys.join('\n') : sameLine;
    return /\bport: 0\b/.test(own) && !/\bhostname\b/.test(own)
      ? [index + 1]
      : [];
  });
}

/**
 * What each process runs, the largest files first so that no long one starts
 * last. A file's size stands in for its duration: no record to keep current,
 * and a wrong guess costs balance, never a test.
 */
export function planRuns(
  files: readonly { path: string; bytes: number }[],
): string[][] {
  const sorted = [...files].sort(
    (a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : 1),
  );
  const runs = sorted
    .filter((file) => file.bytes > SMALL_FILE_BYTES)
    .map((file) => [file.path]);
  const small = sorted.filter((file) => file.bytes <= SMALL_FILE_BYTES);
  for (let index = 0; index < small.length; index += SMALL_FILES_TOGETHER) {
    runs.push(
      small.slice(index, index + SMALL_FILES_TOGETHER).map((file) => file.path),
    );
  }
  return runs;
}

export interface Tally {
  pass: number;
  fail: number;
  skip: number;
  files: number;
}

/** The counts `bun test` ends its output with; null when it never got there. */
export function readTally(output: string): Tally | null {
  // eslint-disable-next-line no-control-regex -- colour codes in captured output
  const plain = output.replaceAll(/\u001B\[[0-9;]*m/g, '');
  const ran = /^Ran \d+ tests? across (\d+) files?\./m.exec(plain);
  if (!ran) return null;
  const count = (word: string) =>
    Number(new RegExp(`^\\s*(\\d+) ${word}$`, 'm').exec(plain)?.[1] ?? 0);
  return {
    pass: count('pass'),
    fail: count('fail'),
    skip: count('skip') + count('todo'),
    files: Number(ran[1]),
  };
}

interface Result {
  files: string[];
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  output: string;
  milliseconds: number;
}

const running = new Set<ChildProcess>();

async function runFiles(
  root: string,
  files: string[],
  passThrough: readonly string[],
): Promise<Result> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['test', ...passThrough, ...files.map((file) => `./${file}`)],
      { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    running.add(child);
    let timedOut = false;
    const limit = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, FILE_LIMIT_MS);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(limit);
      running.delete(child);
      resolve({
        files,
        code,
        signal,
        timedOut,
        output: Buffer.concat(chunks).toString('utf8'),
        milliseconds: performance.now() - started,
      });
    });
  });
}

async function main(): Promise<number> {
  const root = process.cwd();
  const { workers, selectors, passThrough } = parseArguments(
    process.argv.slice(2),
    process.env,
    availableParallelism(),
  );
  const files = findTestFiles(root, selectors);
  if (files.length === 0) {
    console.error(
      selectors.length > 0
        ? `No test file matches ${selectors.join(', ')}`
        : `No test files under ${root}`,
    );
    return 1;
  }
  const open = files.flatMap((file) =>
    openServers(readFileSync(join(root, file), 'utf8')).map(
      (line) => `${file}:${line}`,
    ),
  );
  if (open.length > 0) {
    console.error(
      `A test server says where it listens, \`hostname: '127.0.0.1'\`: on every address it may share its port with another program, which then answers the test. Missing at ${open.join(', ')}`,
    );
    return 1;
  }
  const queue = planRuns(
    files.map((path) => ({ path, bytes: statSync(join(root, path)).size })),
  );
  const started = performance.now();
  const total: Tally = { pass: 0, fail: 0, skip: 0, files: 0 };
  const failed: Result[] = [];
  const results: Result[] = [];

  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const result = await runFiles(root, next, passThrough);
      results.push(result);
      process.stdout.write(result.output);
      const tally = readTally(result.output);
      if (tally) {
        total.pass += tally.pass;
        total.fail += tally.fail;
        total.skip += tally.skip;
        total.files += tally.files;
      }
      // A process that ended early, or ran fewer files than it was given,
      // proved nothing about the rest, whatever its exit code says.
      if (result.code !== 0 || tally?.files !== next.length) {
        failed.push(result);
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));

  const slowest = results
    .toSorted((a, b) => b.milliseconds - a.milliseconds)
    .slice(0, 5)
    .map(
      (result) =>
        `${(result.milliseconds / 1000).toFixed(1)}s ${result.files.join(' ')}`,
    );
  console.log(
    [
      '',
      ` ${total.pass} pass`,
      ...(total.skip > 0 ? [` ${total.skip} skip`] : []),
      ` ${total.fail} fail`,
      `Ran ${total.files} of ${files.length} files, ${workers} at a time. [${((performance.now() - started) / 1000).toFixed(2)}s]`,
      `Slowest: ${slowest.join(', ')}`,
    ].join('\n'),
  );
  for (const result of failed) {
    console.error(
      `FAILED (${result.timedOut ? `still running after ${FILE_LIMIT_MS / 60_000} minutes` : (result.signal ?? `exit ${result.code}`)}): ${result.files.join(' ')}`,
    );
  }
  return failed.length > 0 || total.files !== files.length ? 1 : 0;
}

if (import.meta.main) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      for (const child of running) child.kill(signal);
      process.exit(1);
    });
  }
  process.exit(await main());
}
