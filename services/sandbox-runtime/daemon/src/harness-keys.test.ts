// A harness exec's keys reach it on a descriptor, through the harness guard
// (harness-guard/tale-harness-guard.c), and no other process of the session's
// uid reads them from its /proc entries. The real-process half builds the
// shim and the guard for this run, and runs a stand-in harness (node, behind
// a `sh` wrapper the keys pass through) through a real ExecManager, then
// reads its /proc entries from a separate process of the same uid: with the
// guard they are closed to it; without the guard, as before, its environment
// shows the key. Linux only, and only where a C compiler is at hand and the
// run is not root (root reads every process).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { EnvStore } from './env-store.ts';
import { ExecManager } from './exec-manager.ts';
import {
  HARNESS_KEYS_ENV,
  HARNESS_KEYS_EXE_ENV,
  HARNESS_KEYS_FD_ENV,
  takeHarnessKeys,
} from './harness-keys.ts';
import type { RunnerdExecEvent } from './protocol.ts';

describe('takeHarnessKeys', () => {
  test('moves the named keys onto the descriptor and preloads the guard', () => {
    const env: NodeJS.ProcessEnv = {
      TALE_GATEWAY_TOKEN: 'gw-key',
      ANTHROPIC_AUTH_TOKEN: 'gw-key',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_BASE_URL: 'http://gateway/anthropic',
      LD_PRELOAD: '/opt/other.so',
      [HARNESS_KEYS_ENV]:
        'TALE_GATEWAY_TOKEN,ANTHROPIC_AUTH_TOKEN,ANTHROPIC_API_KEY',
      [HARNESS_KEYS_EXE_ENV]: 'claude.exe,claude',
    };
    const keys = takeHarnessKeys(env, '/guard.so');
    expect(keys?.toString('utf8')).toBe(
      'TALE_GATEWAY_TOKEN=gw-key\0ANTHROPIC_AUTH_TOKEN=gw-key\0',
    );
    expect(env.TALE_GATEWAY_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    // An emptied variable stays: it overrides one the session carries.
    expect(env.ANTHROPIC_API_KEY).toBe('');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://gateway/anthropic');
    expect(env[HARNESS_KEYS_ENV]).toBeUndefined();
    expect(env[HARNESS_KEYS_EXE_ENV]).toBe('claude.exe,claude');
    expect(env[HARNESS_KEYS_FD_ENV]).toBe('4');
    expect(env.LD_PRELOAD).toBe('/guard.so:/opt/other.so');
  });

  test('without a guard, leaves the keys where they are and drops the naming variables', () => {
    const env: NodeJS.ProcessEnv = {
      TALE_GATEWAY_TOKEN: 'gw-key',
      [HARNESS_KEYS_ENV]: 'TALE_GATEWAY_TOKEN',
      [HARNESS_KEYS_EXE_ENV]: 'opencode',
      [HARNESS_KEYS_FD_ENV]: '9',
    };
    expect(takeHarnessKeys(env, null)).toBeNull();
    expect(env).toEqual({ TALE_GATEWAY_TOKEN: 'gw-key' });
  });

  test('takes no name that could split an entry, and nothing for an exec that names no keys', () => {
    const env: NodeJS.ProcessEnv = {
      'BAD=NAME': 'x',
      [HARNESS_KEYS_ENV]: 'BAD=NAME,MISSING',
      [HARNESS_KEYS_EXE_ENV]: 'node',
    };
    expect(takeHarnessKeys(env, '/guard.so')).toBeNull();
    expect(env['BAD=NAME']).toBe('x');
    expect(env.LD_PRELOAD).toBeUndefined();
    const plain: NodeJS.ProcessEnv = { PATH: '/bin' };
    expect(takeHarnessKeys(plain, '/guard.so')).toBeNull();
    expect(plain).toEqual({ PATH: '/bin' });
  });
});

const SHIM_SOURCE = fileURLToPath(
  new URL('../exec-shim/tale-exec-shim.c', import.meta.url),
);
const GUARD_SOURCE = fileURLToPath(
  new URL('../harness-guard/tale-harness-guard.c', import.meta.url),
);
const AS_ROOT = process.getuid?.() === 0;

/** The shim and the guard built for this run, or null where they cannot
 * run: not Linux, or no C compiler. A compiler that fails to build either
 * fails the run. */
function build(): { dir: string; shim: string; guard: string } | null {
  if (process.platform !== 'linux') return null;
  const dir = mkdtempSync(`${tmpdir()}/harness-keys-`);
  const cc = (args: string[]) => {
    const built = spawnSync('cc', [
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      ...args,
    ]);
    if (built.error !== undefined) {
      if ('code' in built.error && built.error.code === 'ENOENT') return false;
      throw built.error;
    }
    if (built.status !== 0)
      throw new Error(`building failed:\n${String(built.stderr)}`);
    return true;
  };
  const shim = `${dir}/tale-exec-shim`;
  const guard = `${dir}/tale-harness-guard.so`;
  if (
    !cc(['-o', shim, SHIM_SOURCE]) ||
    !cc(['-shared', '-fPIC', '-o', guard, GUARD_SOURCE])
  ) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  return { dir, shim, guard };
}

const BUILT = build();
const NODE = spawnSync(
  'node',
  ['-e', 'process.stdout.write(process.execPath)'],
  {
    encoding: 'utf8',
  },
);
const HAVE_NODE = NODE.status === 0;
const ROOT = realpathSync(mkdtempSync(`${tmpdir()}/runnerd-keys-test-`));

beforeAll(() => {
  process.env.TALE_WORKSPACE_ROOT = ROOT;
});
afterAll(() => {
  delete process.env.TALE_WORKSPACE_ROOT;
  rmSync(ROOT, { recursive: true, force: true });
  if (BUILT !== null) rmSync(BUILT.dir, { recursive: true, force: true });
});

function decode(events: RunnerdExecEvent[]): string {
  return events
    .filter(
      (e): e is Extract<RunnerdExecEvent, { t: 'stdout' }> => e.t === 'stdout',
    )
    .map((e) => Buffer.from(e.b64, 'base64').toString('utf8'))
    .join('');
}

/** What a separate process of this uid reads from one of `pid`'s /proc
 * entries: its bytes, or the error that refused it. */
function readAsSibling(
  pid: number,
  entry: string,
): { text?: string; refused?: string } {
  const read = spawnSync('cat', [`/proc/${pid}/${entry}`], {
    encoding: 'latin1',
  });
  return read.status === 0
    ? { text: read.stdout }
    : { refused: read.stderr.trim() };
}

/** The stand-in harness: behind a `sh` wrapper the keys pass through, node
 * prints its pid and a line about what it holds, then waits to be read. */
const HARNESS = [
  'sh',
  '-c',
  `exec node -e '
    const key = process.env.TALE_GATEWAY_TOKEN ?? "";
    console.log(process.pid);
    console.log(JSON.stringify({
      key,
      preload: process.env.LD_PRELOAD ?? null,
      fd: process.env.TALE_HARNESS_KEYS_FD ?? null,
      exe: process.env.TALE_HARNESS_KEYS_EXE ?? null,
    }));
    setTimeout(() => {}, 4000);
  '`,
];

async function runHarness(
  guard: string | null,
  key: string,
): Promise<{
  pid: number;
  seen: {
    key: string;
    preload: string | null;
    fd: string | null;
    exe: string | null;
  };
  /** Kill the harness and release the manager, once it has been read. */
  end: () => Promise<void>;
}> {
  if (BUILT === null) throw new Error('unreachable');
  const manager = new ExecManager(
    new EnvStore(),
    () => {},
    () => {},
    {},
    {
      execShim: BUILT.shim,
      harnessGuard: guard,
      stall: { windowMs: 0 },
    },
  );
  const events: RunnerdExecEvent[] = [];
  const done = manager.run(
    {
      execId: `keys${randomUUID().slice(0, 8)}`,
      command: HARNESS,
      cwd: ROOT,
      timeoutMs: 10_000,
      stdoutMaxBytes: 1_000_000,
      stderrMaxBytes: 1_000_000,
      env: {
        TALE_GATEWAY_TOKEN: key,
        [HARNESS_KEYS_ENV]: 'TALE_GATEWAY_TOKEN',
        [HARNESS_KEYS_EXE_ENV]: 'node',
      },
    },
    (event) => events.push(event),
  );
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    const lines = decode(events).trim().split('\n');
    if (lines.length >= 2 && lines[1] !== '') {
      const pid = Number(lines[0]);
      return {
        pid,
        seen: JSON.parse(lines[1] ?? '{}'),
        end: async () => {
          process.kill(pid, 'SIGKILL');
          await done;
          manager[Symbol.dispose]();
        },
      };
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`the harness never reported: ${JSON.stringify(events)}`);
}

describe('a harness exec under the guard', () => {
  const real = BUILT === null || !HAVE_NODE || AS_ROOT ? test.skip : test;

  real(
    'before: without the guard, another process of the uid reads the key from the harness environment',
    async () => {
      const key = `tale-key-${randomUUID()}`;
      const run = await runHarness(null, key);
      expect(run.seen.key).toBe(key);
      expect(readAsSibling(run.pid, 'environ').text).toContain(key);
      await run.end();
    },
    20_000,
  );

  real(
    'after: the harness holds the key, and another process of the uid reads neither its environment nor its argv for it',
    async () => {
      if (BUILT === null) return;
      const key = `tale-key-${randomUUID()}`;
      const run = await runHarness(BUILT.guard, key);
      // The key reached the harness, past the wrapper, and the guard left
      // nothing for its children to load or read.
      expect(run.seen).toEqual({ key, preload: null, fd: null, exe: null });
      const environ = readAsSibling(run.pid, 'environ');
      expect(environ.text).toBeUndefined();
      expect(environ.refused).toContain('Permission denied');
      expect(readAsSibling(run.pid, 'mem').refused).toBeDefined();
      expect(readAsSibling(run.pid, 'cmdline').text ?? '').not.toContain(key);
      // The shim keeps no descriptor past its status pipe: the one the keys
      // came on was the harness's alone.
      const stat = readFileSync(`/proc/${run.pid}/stat`, 'latin1');
      const shimPid = Number(
        stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1],
      );
      expect(
        readdirSync(`/proc/${shimPid}/fd`)
          .map(Number)
          .sort((a, b) => a - b),
      ).toEqual([0, 1, 2, 3]);
      await run.end();
    },
    20_000,
  );
});
