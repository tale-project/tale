// The reaper finds an exec's processes by the tag in their environment, and
// below the exec's subreaper shim, and signals each of them once: the exec's
// process group as a whole, and on their own only the processes that left
// it. A fake process table stands in for /proc, so this runs on any host.

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';

import {
  EXEC_TAG_ENV,
  groupMembers,
  pendingProcReads,
  processesLeft,
  signalExecProcesses,
  taggedPids,
} from './process-reaper.ts';

const roots: string[] = [];
const isolatedRoot = process.env.TALE_REAPER_TEST_ROOT;
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** ExecManager's delayed SIGKILL rounds from other suites share the global
 * pending-read counter. Give FIFO/counter fixtures their own process, while
 * keeping the exact assertions and scan deadlines in the original bodies. */
function isolatedReadTest(
  group: string,
  name: string,
  run: () => Promise<void>,
): void {
  const fullName = `${group} ${name}`;
  if (isolatedRoot !== undefined) {
    test(name, async () => {
      await run();
      writeFileSync(`${isolatedRoot}/completed`, fullName);
    });
    return;
  }
  test(name, () => {
    const root = mkdtempSync(`${tmpdir()}/reaper-isolated-`);
    try {
      const pattern = `^${fullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
      const child = spawnSync(
        process.execPath,
        ['test', import.meta.path, '--test-name-pattern', pattern],
        {
          env: { ...process.env, TALE_REAPER_TEST_ROOT: root },
          encoding: 'utf8',
          maxBuffer: 256 * 1024,
          timeout: 5_000,
          killSignal: 'SIGKILL',
        },
      );
      expect(child.error).toBeUndefined();
      expect(child.status, child.stdout + child.stderr).toBe(0);
      // A misspelled/renamed filter must not turn the fixture into a no-op.
      expect(readFileSync(`${root}/completed`, 'utf8')).toBe(fullName);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

interface FakeProcess {
  /** Environment entries; `null`: no environ file (gone, or not ours). */
  env: string[] | null;
  /** Process group; defaults to the process's own pid. */
  pgrp?: number;
  /** Parent; defaults to init. */
  ppid?: number;
  /** Command name as `stat` shows it, parentheses and spaces included. */
  comm?: string;
  /** Start time in clock ticks since boot; defaults to 1000 + pid. */
  startTime?: number;
  /** An environ file with no bytes at all — what the kernel answers for a
   * process in the middle of an execve. `env` is then not written. */
  midExec?: boolean;
}

/** A process table: pid → its environment and process group. */
function procTable(processes: Record<string, FakeProcess>): string {
  const root = mkdtempSync(`${isolatedRoot ?? tmpdir()}/reaper-proc-`);
  roots.push(root);
  for (const [pid, proc] of Object.entries(processes)) {
    mkdirSync(`${root}/${pid}`);
    if (proc.midExec === true) {
      writeFileSync(`${root}/${pid}/environ`, '');
    } else if (proc.env !== null) {
      writeFileSync(`${root}/${pid}/environ`, `${proc.env.join('\0')}\0`);
    }
    writeStat(root, pid, proc);
  }
  return root;
}

/** A `stat` line as Linux writes it: the parent is field 4, the group
 * field 5, the start time field 22. */
function writeStat(root: string, pid: string, proc: FakeProcess): void {
  const ppid = proc.ppid ?? 1;
  const pgrp = proc.pgrp ?? pid;
  const comm = proc.comm ?? 'sleep';
  const startTime = proc.startTime ?? 1000 + Number(pid);
  writeFileSync(
    `${root}/${pid}/stat`,
    `${pid} (${comm}) S ${ppid} ${pgrp} ${pgrp} 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${startTime} 1000 100\n`,
  );
}

/** A process whose environment read does not come back — a FIFO no one
 * writes stands in for a process stuck holding its memory lock. */
function stallEnviron(
  root: string,
  pid: string,
  pgrp: number,
  ppid?: number,
): string {
  mkdirSync(`${root}/${pid}`);
  writeStat(root, pid, { env: null, pgrp, ppid });
  const fifo = `${root}/${pid}/environ`;
  const made = spawnSync('mkfifo', [fifo]);
  if (made.status !== 0)
    throw new Error(`mkfifo failed: ${String(made.stderr)}`);
  return fifo;
}

/** Let every read waiting on the FIFO come back (with `data`), and wait
 * until they have. */
async function release(fifo: string, data = ''): Promise<void> {
  const until = Date.now() + 5_000;
  while (pendingProcReads() > 0 && Date.now() < until) {
    try {
      const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      if (data !== '') writeSync(fd, data);
      closeSync(fd);
    } catch (err) {
      // ENXIO: no reader has the FIFO open yet; ENOENT: it was replaced.
      if (!(err instanceof Error && 'code' in err)) throw err;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

const tagged = (execId: string, pgrp?: number, comm?: string): FakeProcess => ({
  env: ['PATH=/bin', `${EXEC_TAG_ENV}=${execId}`],
  pgrp,
  comm,
});

function recorder() {
  const sent: Array<[number, string]> = [];
  return {
    sent,
    kill: (pid: number, signal: NodeJS.Signals) => {
      sent.push([pid, signal]);
    },
  };
}

describe('taggedPids', () => {
  test('finds exactly the processes carrying the exec tag', async () => {
    const procRoot = procTable({
      '1': tagged('e1'),
      '20': tagged('e1'),
      '21': tagged('e10'),
      '22': { env: [`X_${EXEC_TAG_ENV}=e1`] },
      '23': { env: ['PATH=/bin'] },
      '24': { env: null },
      '25': tagged('e1', 25, 'odd) (name'),
      '30': tagged('e1'),
      self: tagged('e1'),
    });
    expect(await taggedPids('e1', { procRoot, selfPid: 30 })).toEqual([20, 25]);
  });

  test('a host without a process table yields nothing', async () => {
    expect(
      await taggedPids('e1', { procRoot: '/nonexistent-proc-root' }),
    ).toEqual([]);
  });

  test('a process in the middle of an execve, whose environment reads empty, is read again and found', async () => {
    const procRoot = procTable({
      '20': { env: [], midExec: true },
      '21': tagged('e1'),
    });
    // The exec completes while the scan is on its re-reads.
    const laidOut = setTimeout(() => {
      writeFileSync(
        `${procRoot}/20/environ`,
        `PATH=/bin\0${EXEC_TAG_ENV}=e1\0`,
      );
    }, 15);
    try {
      const started = performance.now();
      expect(await taggedPids('e1', { procRoot, selfPid: 0 })).toEqual([
        20, 21,
      ]);
      // Found by a re-read, not by the scan's deadline.
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      clearTimeout(laidOut);
    }
  });

  test('a process whose environment stays empty counts as untagged after a bounded wait', async () => {
    const procRoot = procTable({
      '20': { env: [], midExec: true },
      '21': tagged('e1'),
    });
    const started = performance.now();
    expect(await taggedPids('e1', { procRoot, selfPid: 0 })).toEqual([21]);
    const elapsed = performance.now() - started;
    // Four re-reads, ten milliseconds apart — and no more.
    expect(elapsed).toBeGreaterThanOrEqual(35);
    expect(elapsed).toBeLessThan(1_000);
  });
});

describe('groupMembers', () => {
  isolatedReadTest(
    'groupMembers',
    'records the group’s processes from their stat alone',
    async () => {
      const procRoot = procTable({
        '40': tagged('e1', 39),
        '41': { env: ['PATH=/bin'], pgrp: 39, startTime: 7 },
        '50': tagged('e1', 50),
      });
      // Its environment read would never come back; the record reads none.
      const fifo = stallEnviron(procRoot, '42', 39);
      try {
        const members = await groupMembers(39, {
          procRoot,
          selfPid: 0,
          scanDeadlineMs: 2_000,
        });
        expect(members.sort((a, b) => a.pid - b.pid)).toEqual([
          { pid: 40, startTime: '1040' },
          { pid: 41, startTime: '7' },
          { pid: 42, startTime: '1042' },
        ]);
        expect(pendingProcReads()).toBe(0);
        expect(await groupMembers(undefined, { procRoot, selfPid: 0 })).toEqual(
          [],
        );
      } finally {
        await release(fifo);
      }
    },
  );
});

describe('processesLeft', () => {
  isolatedReadTest(
    'processesLeft',
    'synthetic ancestry includes a bridge whose pid matches the isolated reader',
    async () => {
      const bridgePid = process.pid;
      const rootPid = bridgePid + 1_000;
      const leafPid = bridgePid + 2_000;
      const procRoot = procTable({
        [rootPid]: tagged('synthetic-ancestry', rootPid),
        [bridgePid]: { env: [], ppid: rootPid, pgrp: bridgePid },
        [leafPid]: { env: [], ppid: bridgePid, pgrp: leafPid },
      });
      const targets = [
        {
          execId: 'synthetic-ancestry',
          groupId: undefined,
          rootPid,
          rootAlive: () => true,
        },
      ];
      const { sent, kill } = recorder();
      const deps = { procRoot, selfPid: 0, kill };
      expect(await processesLeft(targets, deps)).toEqual([true]);
      const round = await signalExecProcesses(targets, 'SIGTERM', deps);
      expect(round.reached).toBe(2);
      expect(sent).toEqual([
        [bridgePid, 'SIGTERM'],
        [leafPid, 'SIGTERM'],
      ]);
      expect(pendingProcReads()).toBe(0);
    },
  );

  test.each(['prune', 'signal'] as const)(
    '%s matches many retained execs without comparing every process to every exec',
    async (operation) => {
      const count = 128;
      const processes: Record<string, FakeProcess> = {};
      let tagLookups = 0;
      const targets = Array.from({ length: count }, (_, index) => {
        const execId = `retained-${index}`;
        const rootPid = 100 + index * 3;
        processes[rootPid] = tagged(execId);
        processes[rootPid + 1] = {
          env: [],
          ppid: rootPid,
          pgrp: rootPid + 1,
        };
        processes[rootPid + 2] = {
          env: [],
          ppid: rootPid + 1,
          pgrp: rootPid + 2,
        };
        return {
          get execId() {
            tagLookups += 1;
            return execId;
          },
          groupId: rootPid + 1,
          rootPid,
          rootAlive: () => true,
        };
      });
      const procRoot = procTable(processes);
      if (operation === 'prune') {
        expect(await processesLeft(targets, { procRoot, selfPid: 0 })).toEqual(
          Array.from({ length: count }, () => true),
        );
      } else {
        const { sent, kill } = recorder();
        const round = await signalExecProcesses(targets, 'SIGTERM', {
          procRoot,
          selfPid: 0,
          kill,
        });
        expect(round.reached).toBe(count * 2);
        expect(sent).toEqual(
          targets.flatMap(({ groupId }) => [
            [-groupId, 'SIGTERM'],
            [groupId + 1, 'SIGTERM'],
          ]),
        );
      }
      // Count matching work instead of timing I/O on a contended host. A
      // lookup per exec stays linear as execs and descendants accumulate;
      // comparing every table entry to every target reads this 49,152 times.
      expect(tagLookups).toBeLessThanOrEqual(count * 2);
    },
  );

  test('a target has processes left while one is tagged with it or a recorded member is still in its group', async () => {
    const procRoot = procTable({
      '20': tagged('e1'),
      // Untagged, still in e2's group under the start time recorded.
      '31': { env: ['PATH=/bin'], pgrp: 30, startTime: 5 },
      // Its pid was reused: a new process in a new group 40.
      '41': { env: ['PATH=/bin'], pgrp: 40, startTime: 9 },
    });
    const left = await processesLeft(
      [
        { execId: 'e1', groupId: 19 },
        {
          execId: 'e2',
          groupId: 30,
          members: Promise.resolve([{ pid: 31, startTime: '5' }]),
        },
        {
          execId: 'e3',
          groupId: 40,
          members: Promise.resolve([{ pid: 41, startTime: '8' }]),
        },
        { execId: 'e4', groupId: 30 },
      ],
      { procRoot, selfPid: 0 },
    );
    expect(left).toEqual([true, true, false, false]);
    expect(
      await processesLeft([{ execId: 'e1', groupId: 19 }], {
        procRoot: '/nonexistent-proc-root',
      }),
    ).toBeNull();
  });

  test('a target whose shim still runs has processes left while the shim has a descendant', async () => {
    const procRoot = procTable({
      // e5's shim, and a process below it that dropped the tag.
      '60': tagged('e5', 60),
      '62': { env: ['PATH=/bin'], pgrp: 62, ppid: 60 },
      // e6's shim, with nothing below it: the shim alone is not a leftover.
      '70': tagged('e6', 70),
    });
    const alive = () => true;
    const left = await processesLeft(
      [
        { execId: 'e5', groupId: 61, rootPid: 60, rootAlive: alive },
        { execId: 'e6', groupId: 71, rootPid: 70, rootAlive: alive },
      ],
      { procRoot, selfPid: 0 },
    );
    expect(left).toEqual([true, false]);
  });
});

describe('signalExecProcesses', () => {
  test('signals the group once, and on its own only a process that left it', async () => {
    const procRoot = procTable({
      '40': tagged('e2', 39),
      '41': tagged('e2', 39),
      // `setsid`: a session and group of its own, still carrying the tag.
      '42': tagged('e2', 42),
    });
    const { sent, kill } = recorder();
    const { reached } = await signalExecProcesses(
      [{ execId: 'e2', groupId: 39, groupKnown: true }],
      'SIGTERM',
      { procRoot, selfPid: 0, kill },
    );
    expect(sent).toEqual([
      [-39, 'SIGTERM'],
      [42, 'SIGTERM'],
    ]);
    expect(reached).toBe(2);
  });

  test('a group not known to be the exec’s is signalled while a tagged process is in it', async () => {
    const procRoot = procTable({ '40': tagged('e2', 39) });
    const { sent, kill } = recorder();
    await signalExecProcesses([{ execId: 'e2', groupId: 39 }], 'SIGKILL', {
      procRoot,
      selfPid: 0,
      kill,
    });
    expect(sent).toEqual([[-39, 'SIGKILL']]);
  });

  test('a group is the exec’s while a member it recorded is still in it, tag or not', async () => {
    const procRoot = procTable({
      // `env -i` dropped the tag; the start time names the same process.
      '40': { env: ['PATH=/bin'], pgrp: 39, startTime: 77 },
    });
    const { sent, kill } = recorder();
    const { members } = await signalExecProcesses(
      [
        {
          execId: 'e2',
          groupId: 39,
          members: Promise.resolve([{ pid: 40, startTime: '77' }]),
        },
      ],
      'SIGKILL',
      { procRoot, selfPid: 0, kill },
    );
    expect(sent).toEqual([[-39, 'SIGKILL']]);
    // What the round saw in the group, for the next round's proof.
    expect(members).toEqual([[{ pid: 40, startTime: '77' }]]);
  });

  test('a recorded member whose pid now names another process proves nothing', async () => {
    const procRoot = procTable({
      '39': { env: ['PATH=/bin'], pgrp: 39, startTime: 90 },
      '40': { env: ['PATH=/bin'], pgrp: 39, startTime: 91 },
    });
    const { sent, kill } = recorder();
    const { members } = await signalExecProcesses(
      [
        {
          execId: 'e2',
          groupId: 39,
          members: Promise.resolve([{ pid: 40, startTime: '77' }]),
        },
      ],
      'SIGKILL',
      { procRoot, selfPid: 0, kill },
    );
    expect(sent).toEqual([]);
    expect(members).toEqual([[]]);
  });

  test('a group whose tagged processes all left is never signalled — its number may be someone else’s now', async () => {
    const procRoot = procTable({
      // An untagged leader reusing the old number.
      '39': { env: ['PATH=/bin'], pgrp: 39 },
      '42': tagged('e2', 42),
    });
    const { sent, kill } = recorder();
    await signalExecProcesses([{ execId: 'e2', groupId: 39 }], 'SIGKILL', {
      procRoot,
      selfPid: 0,
      kill,
    });
    expect(sent).toEqual([[42, 'SIGKILL']]);
  });

  test('one scan serves every target of a round', async () => {
    const procRoot = procTable({
      '40': tagged('a', 39),
      '51': tagged('b', 51),
    });
    const { sent, kill } = recorder();
    await signalExecProcesses(
      [
        { execId: 'a', groupId: 39 },
        { execId: 'b', groupId: 50 },
        { execId: 'c', groupId: 60, groupKnown: true },
      ],
      'SIGTERM',
      { procRoot, selfPid: 0, kill },
    );
    // The known group goes first, before the table is read.
    expect(sent).toEqual([
      [-60, 'SIGTERM'],
      [-39, 'SIGTERM'],
      [51, 'SIGTERM'],
    ]);
  });

  isolatedReadTest(
    'signalExecProcesses',
    'a known group is signalled before the table is read, so a read that hangs cannot hold it back',
    async () => {
      const procRoot = procTable({
        '40': tagged('e5', 39),
        '42': tagged('e5', 42),
      });
      const fifo = stallEnviron(procRoot, '41', 39);
      const { sent, kill } = recorder();
      try {
        const round = signalExecProcesses(
          [{ execId: 'e5', groupId: 39, groupKnown: true }],
          'SIGTERM',
          { procRoot, selfPid: 0, kill, scanDeadlineMs: 200 },
        );
        expect(sent).toEqual([[-39, 'SIGTERM']]);
        await round;
        // The scan answered at its deadline with what it read.
        expect(sent).toEqual([
          [-39, 'SIGTERM'],
          [42, 'SIGTERM'],
        ]);
      } finally {
        await release(fifo);
      }
    },
  );

  isolatedReadTest(
    'signalExecProcesses',
    'scans that run at once share one read of a stuck process',
    async () => {
      const procRoot = procTable({ '42': tagged('e7', 42) });
      const fifo = stallEnviron(procRoot, '41', 41);
      const deps = { procRoot, selfPid: 0, scanDeadlineMs: 300 };
      try {
        const both = Promise.all([
          taggedPids('e7', deps),
          taggedPids('e7', deps),
          groupMembers(41, deps),
        ]);
        await new Promise((r) => setTimeout(r, 100));
        expect(pendingProcReads()).toBe(1);
        expect(await both).toEqual([
          [42],
          [42],
          [{ pid: 41, startTime: '1041' }],
        ]);
        expect(pendingProcReads()).toBe(1);
      } finally {
        await release(fifo);
      }
    },
  );

  isolatedReadTest(
    'signalExecProcesses',
    'a process whose read did not come back is skipped until the read returns or the pid is someone else’s',
    async () => {
      const procRoot = procTable({ '42': tagged('e6', 42) });
      const fifo = stallEnviron(procRoot, '41', 41);
      const deps = { procRoot, selfPid: 0, scanDeadlineMs: 300 };
      try {
        let started = Date.now();
        expect(await taggedPids('e6', deps)).toEqual([42]);
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
        expect(pendingProcReads()).toBe(1);
        // The next scan does not wait on it again, nor add a read of its own.
        started = Date.now();
        expect(await taggedPids('e6', deps)).toEqual([42]);
        expect(Date.now() - started).toBeLessThan(250);
        expect(pendingProcReads()).toBe(1);
        // The read comes back: the process is read again.
        await release(fifo, `${EXEC_TAG_ENV}=e6\0`);
        rmSync(fifo);
        writeFileSync(fifo, `${EXEC_TAG_ENV}=e6\0`);
        expect(await taggedPids('e6', deps)).toEqual([41, 42]);
        expect(pendingProcReads()).toBe(0);
        // A pid whose read stalls, then names a new process, is read again.
        rmSync(fifo);
        spawnSync('mkfifo', [fifo]);
        expect(await taggedPids('e6', deps)).toEqual([42]);
        writeStat(procRoot, '41', { env: null, pgrp: 41, startTime: 99_999 });
        started = Date.now();
        expect(
          await taggedPids('e6', {
            ...deps,
            listDir: () => Promise.resolve(['41']),
          }),
        ).toEqual([]);
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
        expect(pendingProcReads()).toBe(2);
      } finally {
        await release(fifo);
        expect(pendingProcReads()).toBe(0);
      }
    },
  );

  isolatedReadTest(
    'signalExecProcesses',
    'a listing of the process table that never answers ends the scan at its deadline',
    async () => {
      const warn = console.warn;
      const warnings: unknown[] = [];
      console.warn = (...args: unknown[]) => warnings.push(args);
      // Answered at the end, so the read it stands for does not stay counted
      // as out for the tests after this one.
      const listing = Promise.withResolvers<string[]>();
      try {
        const { sent, kill } = recorder();
        const started = Date.now();
        // A tagged process outside the group could only be found by the scan.
        const { reached } = await signalExecProcesses(
          [{ execId: 'e5', groupId: 39, groupKnown: true }],
          'SIGTERM',
          {
            procRoot: '/proc-that-hangs',
            kill,
            scanDeadlineMs: 200,
            listDir: () => listing.promise,
          },
        );
        expect(Date.now() - started).toBeLessThan(1_500);
        expect(sent).toEqual([[-39, 'SIGTERM']]);
        expect(reached).toBe(1);
        expect(String(warnings[0])).toContain('took over 200 ms');
      } finally {
        listing.resolve([]);
        await listing.promise;
        await new Promise((r) => setTimeout(r, 0));
        console.warn = warn;
      }
      expect(pendingProcReads()).toBe(0);
    },
  );

  test('without a process table only the group can be signalled', async () => {
    const { sent, kill } = recorder();
    await signalExecProcesses([{ execId: 'e2', groupId: 39 }], 'SIGTERM', {
      procRoot: '/nonexistent-proc-root',
      kill,
    });
    expect(sent).toEqual([[-39, 'SIGTERM']]);
  });

  test('targets already gone are skipped quietly', async () => {
    const procRoot = procTable({ '50': tagged('e3', 50) });
    const warn = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      const { reached } = await signalExecProcesses(
        [{ execId: 'e3', groupId: 49, groupKnown: true }],
        'SIGKILL',
        {
          procRoot,
          selfPid: 0,
          kill: () => {
            throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          },
        },
      );
      expect(reached).toBe(0);
      expect(warnings).toEqual([]);
    } finally {
      console.warn = warn;
    }
  });

  test('below a running shim, a process that left the group, its session and its tag is still the exec’s', async () => {
    const procRoot = procTable({
      // The shim, the command leading the exec's group, and what the
      // command started: a double-forked `setsid env -i` server, reparented
      // to the shim, with a child of its own.
      '60': tagged('e8', 60),
      '61': { env: ['PATH=/bin'], pgrp: 61, ppid: 60 },
      '62': { env: ['PATH=/bin'], pgrp: 62, ppid: 60 },
      '63': { env: ['PATH=/bin'], pgrp: 62, ppid: 62 },
      // Someone else's, in no relation to the shim.
      '70': { env: ['PATH=/bin'], pgrp: 70, ppid: 1 },
    });
    const { sent, kill } = recorder();
    await signalExecProcesses(
      [
        {
          execId: 'e8',
          groupId: 61,
          groupKnown: true,
          rootPid: 60,
          rootAlive: () => true,
        },
      ],
      'SIGTERM',
      { procRoot, selfPid: 0, kill },
    );
    // The group once, the two outside it on their own; never the shim.
    expect(sent).toEqual([
      [-61, 'SIGTERM'],
      [62, 'SIGTERM'],
      [63, 'SIGTERM'],
    ]);
  });

  isolatedReadTest(
    'signalExecProcesses',
    'while every target’s shim runs, a scan reads no environment',
    async () => {
      const procRoot = procTable({ '60': tagged('e9', 60) });
      // Below the shim, a process whose environment read would hang.
      const fifo = stallEnviron(procRoot, '62', 62, 60);
      const { sent, kill } = recorder();
      try {
        const startedAt = Date.now();
        await signalExecProcesses(
          [
            {
              execId: 'e9',
              groupId: 61,
              rootPid: 60,
              rootAlive: () => true,
            },
          ],
          'SIGKILL',
          { procRoot, selfPid: 0, kill, scanDeadlineMs: 2_000 },
        );
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(pendingProcReads()).toBe(0);
        expect(sent).toEqual([[62, 'SIGKILL']]);
      } finally {
        await release(fifo);
      }
    },
  );

  test('a normally completed shim needs no post-exec process or environment reads', async () => {
    let listings = 0;
    const { sent, kill } = recorder();
    // The count is the module's, so a read an earlier test left out (one
    // still waiting on its FIFO under a loaded host) shows here too: this
    // test holds itself to starting none of its own.
    const readsBefore = pendingProcReads();
    const targets = [
      {
        execId: 'completed',
        groupId: 61,
        rootPid: 60,
        rootAlive: () => false,
        rootComplete: () => true,
      },
    ];
    const deps = {
      kill,
      listDir: async () => {
        listings += 1;
        return ['60', '61'];
      },
    };
    await signalExecProcesses(targets, 'SIGKILL', deps);
    expect(await processesLeft(targets, deps)).toEqual([false]);
    expect(listings).toBe(0);
    expect(pendingProcReads()).toBeLessThanOrEqual(readsBefore);
    expect(sent).toEqual([]);
  });

  test('a rotation never signals an unproven group without a process table', async () => {
    const { sent, kill } = recorder();
    await signalExecProcesses(
      [{ execId: 'rotated', groupId: 61, groupOnly: true, groupKnown: false }],
      'SIGKILL',
      {
        kill,
        listDir: async () => {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
      },
    );
    expect(sent).toEqual([]);
  });

  test('a stalled intermediate environment does not hide its subtree in a mixed tag scan', async () => {
    const procRoot = procTable({
      '60': tagged('walk', 60),
      '63': { env: [], pgrp: 63, ppid: 62 },
      '80': tagged('fallback', 80),
    });
    const fifo = stallEnviron(procRoot, '62', 62, 60);
    const { sent, kill } = recorder();
    try {
      await signalExecProcesses(
        [
          { execId: 'walk', groupId: 61, rootPid: 60, rootAlive: () => true },
          { execId: 'fallback', groupId: 80 },
        ],
        'SIGKILL',
        { procRoot, selfPid: 0, kill, scanDeadlineMs: 300 },
      );
      expect(sent).toContainEqual([62, 'SIGKILL']);
      expect(sent).toContainEqual([63, 'SIGKILL']);
    } finally {
      await release(fifo);
    }
  });

  test('a process that vanished during its environment read is not an ancestry bridge', async () => {
    const procRoot = procTable({
      '60': tagged('walk', 60),
      '62': { env: null, pgrp: 62, ppid: 60 },
      '63': { env: [], pgrp: 63, ppid: 62 },
      '80': tagged('fallback', 80),
    });
    const { sent, kill } = recorder();
    await signalExecProcesses(
      [
        { execId: 'walk', groupId: 61, rootPid: 60, rootAlive: () => true },
        { execId: 'fallback', groupId: 80 },
      ],
      'SIGKILL',
      { procRoot, selfPid: 0, kill },
    );
    expect(sent).toEqual([[-80, 'SIGKILL']]);
  });

  test('once its shim has exited, a target is found by its tag again', async () => {
    const procRoot = procTable({
      // The pid the shim had, someone else's now, with a child of its own.
      '60': { env: ['PATH=/bin'], pgrp: 60 },
      '64': { env: ['PATH=/bin'], pgrp: 64, ppid: 60 },
      '65': tagged('e10', 65),
    });
    const { sent, kill } = recorder();
    await signalExecProcesses(
      [
        {
          execId: 'e10',
          groupId: 61,
          rootPid: 60,
          rootAlive: () => false,
        },
      ],
      'SIGTERM',
      { procRoot, selfPid: 0, kill },
    );
    expect(sent).toEqual([[65, 'SIGTERM']]);
  });

  test.skipIf(process.getuid?.() === 0)(
    'a process whose environment is not ours to read still leads the walk to its children',
    async () => {
      const procRoot = procTable({
        '60': tagged('e11', 60),
        // A setuid helper: its environment cannot be read.
        '62': { env: ['PATH=/bin'], pgrp: 62, ppid: 60 },
        '63': { env: ['PATH=/bin'], pgrp: 63, ppid: 62 },
        '80': tagged('e12', 80),
      });
      chmodSync(`${procRoot}/62/environ`, 0o000);
      const { sent, kill } = recorder();
      await signalExecProcesses(
        [
          {
            execId: 'e11',
            groupId: 61,
            rootPid: 60,
            rootAlive: () => true,
          },
          // A target without a shim makes the scan read the environments.
          { execId: 'e12', groupId: 81 },
        ],
        'SIGTERM',
        { procRoot, selfPid: 0, kill },
      );
      expect(sent).toEqual([
        [62, 'SIGTERM'],
        [63, 'SIGTERM'],
        [80, 'SIGTERM'],
      ]);
    },
  );

  test('never signals init or a group id of 1', async () => {
    const { sent, kill } = recorder();
    await signalExecProcesses(
      [{ execId: 'e4', groupId: 1, groupKnown: true }],
      'SIGKILL',
      { procRoot: procTable({ '1': tagged('e4', 1) }), selfPid: 0, kill },
    );
    expect(sent).toEqual([]);
  });
});
