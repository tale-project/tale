// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

import { RunnerStopped } from '../core/runner';
import { nodeVmRunner, runnerProcessCount } from './node-vm';
import { withRunnerTenant } from './tenant';

/**
 * The runner pool: several runner processes, each exactly the supervised
 * child one runner was before, with evaluations spread over them, a kill
 * failing only what its own process held, and the waiting work of
 * different tenants served in turn.
 */

const LIMITS = { timeoutMs: 2000 };

/** A body that keeps its process busy for `ms` and says when it ran. */
function busyFor(ms: number): string {
  return `const started = Date.now(); while (Date.now() - started < ${ms}) {} return { started, ended: Date.now() };`;
}

/** The same, busy until a moment: however late it starts, it runs up to it. */
function busyUntil(moment: number): string {
  return `const started = Date.now(); while (Date.now() < ${moment}) {} return { started, ended: Date.now() };`;
}

interface Span {
  started: number;
  ended: number;
}

function isSpan(value: unknown): value is Span {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'started') === 'number' &&
    typeof Reflect.get(value, 'ended') === 'number'
  );
}

type Runner = ReturnType<typeof nodeVmRunner>;

async function spanOf(runner: Runner, body: string): Promise<Span> {
  const value = await runner.runBody(body, {}, LIMITS);
  if (!isSpan(value)) throw new Error('the body answered no span');
  return value;
}

const span = (runner: Runner, ms: number) => spanOf(runner, busyFor(ms));

describe('the runner pool', () => {
  it('runs bodies on several processes at once', async () => {
    const runner = nodeVmRunner({ processes: 2, pipeline: 1 });
    // A process takes its time to start on a busy machine, hence the moment.
    const work = busyUntil(Date.now() + 1_500);
    const [first, second] = await Promise.all([
      spanOf(runner, work),
      spanOf(runner, work),
    ]);
    if (first === undefined || second === undefined) throw new Error('lost');
    // Each ran in its own process: their times overlap.
    expect(first.started).toBeLessThan(second.ended);
    expect(second.started).toBeLessThan(first.ended);
    expect(runnerProcessCount(runner)).toBe(2);
  });

  it('runs one process exactly as one runner did, by default', async () => {
    const runner = nodeVmRunner();
    const [first, second] = await Promise.all([
      span(runner, 60),
      span(runner, 60),
    ]);
    if (first === undefined || second === undefined) throw new Error('lost');
    // One process: the second ran after the first.
    expect(second.started).toBeGreaterThanOrEqual(first.ended);
    expect(runnerProcessCount(runner)).toBe(1);
  });

  it('grows only when every process holds its pipeline', async () => {
    const runner = nodeVmRunner({ processes: 3, pipeline: 2 });
    await Promise.all([span(runner, 40), span(runner, 40)]);
    expect(runnerProcessCount(runner)).toBe(1);
    await Promise.all([span(runner, 40), span(runner, 40), span(runner, 40)]);
    expect(runnerProcessCount(runner)).toBe(2);
  });

  it('retires a process beyond the first once it has been idle', async () => {
    const runner = nodeVmRunner({ processes: 2, pipeline: 1, idleMs: 50 });
    const growsToTwo = async () => {
      const work = Promise.all([span(runner, 30), span(runner, 30)]);
      // Counted while both have work: on a busy machine one is done, and idle
      // for long enough to retire, before the other has started.
      expect(runnerProcessCount(runner)).toBe(2);
      await work;
    };
    await growsToTwo();
    await vi.waitFor(() => expect(runnerProcessCount(runner)).toBe(1));
    // The pool still serves, and grows again when it must.
    await growsToTwo();
  });

  it('a kill fails only what its own process held', async () => {
    const runner = nodeVmRunner({
      processes: 2,
      pipeline: 1,
      killGraceMs: 100,
    });
    const parked = runner.runBody(
      'await new Promise(() => {}); return 1;',
      {},
      { timeoutMs: 150 },
      { async: true },
    );
    const served = span(runner, 300);
    await expect(parked).rejects.toBeInstanceOf(RunnerStopped);
    await expect(served).resolves.toSatisfy(isSpan);
  });

  it("serves different tenants' waiting work in turn", async () => {
    const runner = nodeVmRunner({ processes: 1, pipeline: 1 });
    const order: string[] = [];
    const run = (tenant: string, label: string) =>
      withRunnerTenant(tenant, async () => {
        await span(runner, 20);
        order.push(label);
      });
    // One organization queues five evaluations, then another queues one: it
    // waits behind one of the first's, not behind all five.
    const burst = [1, 2, 3, 4, 5].map((n) => run('org-a', `a${n}`));
    const other = run('org-b', 'b1');
    await Promise.all([...burst, other]);
    expect(order.indexOf('b1')).toBeLessThanOrEqual(2);
    expect(order.filter((label) => label.startsWith('a'))).toEqual([
      'a1',
      'a2',
      'a3',
      'a4',
      'a5',
    ]);
  });
});
