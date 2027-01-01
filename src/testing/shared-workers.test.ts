import { describe, expect, it } from 'vitest';

import { runNestedVitest } from '@/tests/utils/nested-vitest';

import { isolatesFiles, WorkerReuse, workerCount } from './shared-workers';

describe('workerCount', () => {
  const count = (
    atMost: number | undefined,
    processors: number,
    ...argv: string[]
  ) => workerCount(atMost, { processors, argv });

  it('leaves a processor for Vitest and stops at the cap', () => {
    expect(count(undefined, 12)).toBe(11);
    expect(count(6, 12)).toBe(6);
    expect(count(6, 4)).toBe(3);
  });

  it('never runs a single worker, which would get every file at once', () => {
    expect(count(undefined, 1)).toBe(2);
    expect(count(6, 2)).toBe(2);
    expect(count(1, 12)).toBe(2);
  });

  it('gives way to the command line', () => {
    expect(count(6, 12, 'vitest', '--maxWorkers=3')).toBe(3);
    expect(count(6, 12, 'vitest', '--maxWorkers', '9', 'src')).toBe(9);
    expect(count(6, 12, 'vitest', '--max-workers=1')).toBe(1);
    expect(count(6, 12, 'vitest', '--maxWorkers=50%')).toBe(6);
    expect(count(6, 2, 'vitest', '--maxWorkers=10%')).toBe(1);
    expect(count(6, 12, 'vitest', '--maxWorkers=many')).toBe(6);
  });
});

describe('WorkerReuse', () => {
  const jsdom = { name: 'jsdom', options: null };
  const task = (environment: typeof jsdom) =>
    ({ context: { environment } }) as Parameters<WorkerReuse['allows']>[0];

  it('takes files until the heap has passed the limit', () => {
    const reuse = new WorkerReuse(jsdom, 1_000);
    expect(reuse.allows(task(jsdom))).toBe(true);
    reuse.observe({ type: 'testfileFinished', usedMemory: 999 });
    expect(reuse.allows(task(jsdom))).toBe(true);
    reuse.observe({ type: 'testfileFinished', usedMemory: 1_000 });
    expect(reuse.allows(task(jsdom))).toBe(false);
  });

  it('keeps the last report over messages that carry none', () => {
    const reuse = new WorkerReuse(jsdom, 1_000);
    reuse.observe({ type: 'testfileFinished', usedMemory: 2_000 });
    for (const other of [null, 'text', {}, { usedMemory: undefined }]) {
      reuse.observe(other);
    }
    expect(reuse.allows(task(jsdom))).toBe(false);
  });

  it('takes no file of another environment', () => {
    const reuse = new WorkerReuse(jsdom, 1_000);
    expect(reuse.allows(task({ name: 'node', options: null }))).toBe(false);
    expect(reuse.allows(task({ name: 'jsdom', options: null }))).toBe(true);
  });
});

/**
 * Six files that report the worker they ran in. A real run, because a pool
 * Vitest does not use looks the same from here: every test passes, and the
 * workers grow until the run ends.
 */
function workersOf(
  kind: 'forks' | 'threads',
  heapLimitMb: number,
  isolate = '',
): string[] {
  const files = Object.fromEntries(
    ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => [
      `${name}.test.ts`,
      `import { writeFileSync } from 'node:fs';
import { threadId } from 'node:worker_threads';
import { it } from 'vitest';
it('reports', () => writeFileSync('reports/${name}', process.pid + ':' + threadId));
`,
    ]),
  );
  const { status, output, reports } = runNestedVitest(
    `isolate: isolatesFiles({ env: { TALE_TEST_ISOLATE: '${isolate}' } }), maxWorkers: 2, pool: sharedWorkers('${kind}', ${heapLimitMb})`,
    files,
  );
  expect(status, output).toBe(0);
  expect(Object.keys(reports)).toHaveLength(6);
  return Object.values(reports);
}

describe('sharedWorkers', () => {
  it.each(['forks', 'threads'] as const)(
    'runs many files in one of its %s and replaces one that is full',
    { timeout: 60_000 },
    (kind) => {
      expect(new Set(workersOf(kind, 4_096)).size).toBeLessThanOrEqual(2);
      expect(new Set(workersOf(kind, 1)).size).toBe(6);
      expect(new Set(workersOf(kind, 4_096, 'true')).size).toBe(6);
    },
  );
});

describe('isolatesFiles', () => {
  const isolates = (value?: string) =>
    isolatesFiles({ env: { TALE_TEST_ISOLATE: value } });

  it('is off until the variable turns it on', () => {
    expect(isolates()).toBe(false);
    expect(isolates('')).toBe(false);
    expect(isolates('false')).toBe(false);
    expect(isolates('true')).toBe(true);
  });

  it('refuses a value that would leave it off unnoticed', () => {
    expect(() => isolates('1')).toThrow('TALE_TEST_ISOLATE is "1"');
  });
});
