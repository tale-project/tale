// A harness exec's keys reach it on a descriptor, through the harness guard
// (harness-guard/tale-harness-guard.c), and no other process of the session's
// uid reads them from its /proc entries. The real-process half builds the
// shim and the guard for this run, and runs a stand-in harness (node, behind
// a `sh` wrapper the keys pass through) through a real ExecManager, then
// reads its /proc entries from a separate process of the same uid: with the
// guard they are closed to it; without the guard, as before, its environment
// shows the key. The guard's own half runs it straight under node with a
// descriptor of the test's: every refusal (no descriptor, a malformed,
// unterminated or oversized handover, none at all, a tracer, an open
// ptrace_scope), a program it does not name, and Pi's script match. Linux
// only, and only where a C compiler and node are at hand and the run is not
// root (root reads every process) — except under CI, where a missing
// compiler, a missing node or a root run fails instead of skipping.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EnvStore } from './env-store.ts';
import { ExecManager } from './exec-manager.ts';
import {
  geminiPayload,
  installGeminiWrapper,
} from './gemini-settings-test-helper';
import {
  HARNESS_GUARD_ALLOW_PTRACE_ENV,
  HARNESS_KEYS_ENV,
  HARNESS_KEYS_EXE_ENV,
  HARNESS_KEYS_FD_ENV,
  HARNESS_KEYS_ACK,
  HARNESS_KEYS_SCRIPT_ENV,
  HARNESS_KEYS_VIA_ENV,
  takeHarnessKeys,
} from './harness-keys.ts';
import type { RunnerdExecEvent } from './protocol.ts';

/** The launcher the image's Dockerfile writes as `qwen`, on `script` instead
 * of the image's, and the options it passes node. */
function qwenLauncher(script: string): { text: string; options: string[] } {
  const dockerfile = readFileSync(
    resolve(import.meta.dir, '../../Dockerfile'),
    'utf8',
  );
  const line =
    /'(exec node (.*) )\/opt\/agents\/\S+\/cli-entry\.js( "\$@")'/.exec(
      dockerfile,
    );
  if (line === null) throw new Error('the Dockerfile writes no qwen launcher');
  const [, start = '', nodeOptions = '', end = ''] = line;
  const options = nodeOptions.split(' ');
  expect(options).toEqual(['--no-wasm-tier-up', '--no-wasm-dynamic-tiering']);
  return { text: `#!/bin/sh\n${start}${script}${end}\n`, options };
}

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

  test("passes the script on, and the ptrace opt-out only from runnerd's own environment", () => {
    const env: NodeJS.ProcessEnv = {
      TALE_GATEWAY_TOKEN: 'gw-key',
      [HARNESS_KEYS_ENV]: 'TALE_GATEWAY_TOKEN',
      [HARNESS_KEYS_EXE_ENV]: 'node',
      [HARNESS_KEYS_SCRIPT_ENV]: 'pkg/dist/cli.js',
      // An exec cannot opt itself out.
      [HARNESS_GUARD_ALLOW_PTRACE_ENV]: '1',
    };
    expect(takeHarnessKeys({ ...env }, '/guard.so', {})).not.toBeNull();
    const closed = { ...env };
    takeHarnessKeys(closed, '/guard.so', {});
    expect(closed[HARNESS_KEYS_SCRIPT_ENV]).toBe('pkg/dist/cli.js');
    expect(closed[HARNESS_GUARD_ALLOW_PTRACE_ENV]).toBeUndefined();
    const opted = { ...env };
    takeHarnessKeys(opted, '/guard.so', {
      [HARNESS_GUARD_ALLOW_PTRACE_ENV]: '1',
    });
    expect(opted[HARNESS_GUARD_ALLOW_PTRACE_ENV]).toBe('1');
    // Without a guard, neither the script nor the opt-out stays.
    const bare = { ...env };
    takeHarnessKeys(bare, null, { [HARNESS_GUARD_ALLOW_PTRACE_ENV]: '1' });
    expect(bare).toEqual({ TALE_GATEWAY_TOKEN: 'gw-key' });
  });

  test("names the carriers: the exec's own, then runnerd's shim", () => {
    const env: NodeJS.ProcessEnv = {
      TALE_GATEWAY_TOKEN: 'gw-key',
      [HARNESS_KEYS_ENV]: 'TALE_GATEWAY_TOKEN',
      [HARNESS_KEYS_EXE_ENV]: 'node',
      [HARNESS_KEYS_VIA_ENV]: 'tale-pi-run',
    };
    const carried = { ...env };
    takeHarnessKeys(carried, '/guard.so', {}, ['tale-exec-shim']);
    expect(carried[HARNESS_KEYS_VIA_ENV]).toBe('tale-pi-run,tale-exec-shim');
    const shimOnly: NodeJS.ProcessEnv = { ...env };
    delete shimOnly[HARNESS_KEYS_VIA_ENV];
    takeHarnessKeys(shimOnly, '/guard.so', {}, ['tale-exec-shim']);
    expect(shimOnly[HARNESS_KEYS_VIA_ENV]).toBe('tale-exec-shim');
    // Without a guard the carriers go with the rest.
    const bare = { ...env };
    takeHarnessKeys(bare, null, {}, ['tale-exec-shim']);
    expect(bare[HARNESS_KEYS_VIA_ENV]).toBeUndefined();
  });
});

const SHIM_SOURCE = fileURLToPath(
  new URL('../exec-shim/tale-exec-shim.c', import.meta.url),
);
const GUARD_SOURCE = fileURLToPath(
  new URL('../harness-guard/tale-harness-guard.c', import.meta.url),
);
const AS_ROOT = process.getuid?.() === 0;

/** Build with the C compiler: false when there is none; a build that
 * fails throws. */
function cc(args: string[]): boolean {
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
}

/** A tracer: runs its arguments as a child traced from its exec on, and
 * exits as it did (99 when the kernel refused the trace). */
const TRACER_SOURCE = `
#include <signal.h>
#include <stdio.h>
#include <sys/ptrace.h>
#include <sys/wait.h>
#include <unistd.h>
int main(int argc, char **argv) {
  (void)argc;
  pid_t child = fork();
  if (child == 0) {
    if (ptrace(PTRACE_TRACEME, 0, 0, 0) != 0) _exit(99);
    execvp(argv[1], argv + 1);
    _exit(127);
  }
  int status;
  for (;;) {
    if (waitpid(child, &status, 0) < 0) return 98;
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    int sig = WSTOPSIG(status);
    ptrace(PTRACE_CONT, child, 0, sig == SIGTRAP ? 0 : sig);
  }
}
`;

interface Built {
  dir: string;
  shim: string;
  /** The shim built without close_range, to run its fallback. */
  shimNoCloseRange: string;
  guard: string;
  /** The guard reading ptrace_scope from `${dir}/ptrace_scope`. */
  guardScopeAt: string;
  tracer: string;
  /** A library that does nothing, to preload beside the guard. */
  empty: string;
}

/** The shim, the guard and their test builds for this run, or null where
 * they cannot run: not Linux, or no C compiler. A compiler that fails to
 * build any of them fails the run. */
function build(): Built | null {
  if (process.platform !== 'linux') return null;
  const dir = mkdtempSync(`${tmpdir()}/harness-keys-`);
  const built: Built = {
    dir,
    shim: `${dir}/tale-exec-shim`,
    shimNoCloseRange: `${dir}/tale-exec-shim-no-close-range`,
    guard: `${dir}/tale-harness-guard.so`,
    guardScopeAt: `${dir}/tale-harness-guard-scope.so`,
    tracer: `${dir}/tracer`,
    empty: `${dir}/empty.so`,
  };
  writeFileSync(`${dir}/tracer.c`, TRACER_SOURCE);
  writeFileSync(`${dir}/empty.c`, 'int tale_test_empty;\n');
  if (
    !cc(['-o', built.shim, SHIM_SOURCE]) ||
    !cc([
      '-DTALE_SHIM_NO_CLOSE_RANGE',
      '-o',
      built.shimNoCloseRange,
      SHIM_SOURCE,
    ]) ||
    !cc(['-shared', '-fPIC', '-o', built.guard, GUARD_SOURCE]) ||
    !cc([
      `-DPTRACE_SCOPE_PATH="${dir}/ptrace_scope"`,
      '-shared',
      '-fPIC',
      '-o',
      built.guardScopeAt,
      GUARD_SOURCE,
    ]) ||
    !cc(['-o', built.tracer, `${dir}/tracer.c`]) ||
    !cc(['-shared', '-fPIC', '-o', built.empty, `${dir}/empty.c`])
  ) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  return built;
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
const IN_CI = process.env.CI === 'true' || process.env.CI === '1';
/** Whether the real-process tests run here. */
const REAL = BUILT !== null && HAVE_NODE && !AS_ROOT;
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

/** The stand-in harness's program: node prints its pid and a line about
 * what it holds, then waits to be read. */
const HARNESS_NODE = `
    const key = process.env.TALE_GATEWAY_TOKEN ?? "";
    console.log(process.pid);
    console.log(JSON.stringify({
      key,
      preload: process.env.LD_PRELOAD ?? null,
      fd: process.env.TALE_HARNESS_KEYS_FD ?? null,
      exe: process.env.TALE_HARNESS_KEYS_EXE ?? null,
      via: process.env.TALE_HARNESS_KEYS_VIA ?? null,
    }));
    setTimeout(() => {}, 4000);
`;

/** The stand-in harness: a `sh` wrapper the keys pass through (a carrier,
 * as tale-pi-run is Pi's), which becomes node. With `stall`, the wrapper
 * holds the descriptor and never runs node. */
function harnessWrapper(stall = false): string {
  const path = `${ROOT}/harness-wrapper${stall ? '-stall' : ''}`;
  writeFileSync(
    path,
    stall
      ? '#!/bin/sh\nsleep 8\n'
      : `#!/bin/sh\nexec node -e '${HARNESS_NODE}'\n`,
    { mode: 0o755 },
  );
  return path;
}

async function runHarness(
  guard: string | null,
  key: string,
  shim: string | undefined = BUILT?.shim,
  exe = 'node',
): Promise<{
  pid: number;
  seen: {
    key: string;
    preload: string | null;
    fd: string | null;
    exe: string | null;
    via: string | null;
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
      execShim: shim ?? BUILT.shim,
      harnessGuard: guard,
      stall: { windowMs: 0 },
    },
  );
  const events: RunnerdExecEvent[] = [];
  const done = manager.run(
    {
      execId: `keys${randomUUID().slice(0, 8)}`,
      command: [harnessWrapper()],
      cwd: ROOT,
      timeoutMs: 10_000,
      stdoutMaxBytes: 1_000_000,
      stderrMaxBytes: 1_000_000,
      env: {
        TALE_GATEWAY_TOKEN: key,
        [HARNESS_KEYS_ENV]: 'TALE_GATEWAY_TOKEN',
        [HARNESS_KEYS_EXE_ENV]: exe,
        [HARNESS_KEYS_VIA_ENV]: 'harness-wrapper',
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

describe('the real-process tests', () => {
  // Skipping them is for a workstation without the tools; CI must run them.
  (IN_CI && process.platform === 'linux' ? test : test.skip)(
    'run under CI: a C compiler and node are at hand, and the run is not root',
    () => {
      expect({
        compiler: BUILT !== null,
        node: HAVE_NODE,
        root: AS_ROOT,
      }).toEqual({ compiler: true, node: true, root: false });
    },
  );
});

/** The shim's descriptors, from a harness's /proc entries: once it has
 * closed what it carried and is dumpable again (the guard made it
 * non-dumpable while it carried the keys' descriptor). */
async function shimFds(pid: number): Promise<number[]> {
  const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
  const shimPid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  const since = Date.now();
  for (;;) {
    try {
      return readdirSync(`/proc/${shimPid}/fd`)
        .map(Number)
        .sort((a, b) => a - b);
    } catch (error) {
      if (Date.now() - since > 5_000) throw error;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

describe('a harness exec under the guard', () => {
  const real = REAL ? test : test.skip;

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
      expect(run.seen).toEqual({
        key,
        preload: null,
        fd: null,
        exe: null,
        via: null,
      });
      const environ = readAsSibling(run.pid, 'environ');
      expect(environ.text).toBeUndefined();
      expect(environ.refused).toContain('Permission denied');
      expect(readAsSibling(run.pid, 'mem').refused).toBeDefined();
      expect(readAsSibling(run.pid, 'cmdline').text ?? '').not.toContain(key);
      // The shim keeps no descriptor past its status pipe: the one the keys
      // came on was the harness's alone.
      expect(await shimFds(run.pid)).toEqual([0, 1, 2, 3]);
      await run.end();
    },
    20_000,
  );

  real(
    "the shim's fallback, for a kernel without close_range, keeps no descriptor past its status pipe either",
    async () => {
      if (BUILT === null) return;
      const key = `tale-key-${randomUUID()}`;
      const run = await runHarness(BUILT.guard, key, BUILT.shimNoCloseRange);
      expect(run.seen.key).toBe(key);
      expect(await shimFds(run.pid)).toEqual([0, 1, 2, 3]);
      await run.end();
    },
    20_000,
  );

  real(
    'ends the exec when no program keysGuard names takes the keys, and says why',
    async () => {
      if (BUILT === null) return;
      const ended = await runUntaken({
        command: [harnessWrapper()],
        exe: 'claude.exe',
      });
      // node, which keysGuard does not name here, ran without the keys and
      // without the descriptor; runnerd ended the exec.
      expect(ended.stderr).toContain(
        'tale-harness-guard: no program keysGuard names took the keys',
      );
      expect(ended.stdout).not.toContain('tale-key-');
      expect(ended.exit?.exitCode).not.toBe(0);
    },
    20_000,
  );

  real(
    'ends the exec when its handover is not answered in time',
    async () => {
      if (BUILT === null) return;
      const ended = await runUntaken({
        command: [harnessWrapper(true)],
        exe: 'node',
        via: 'harness-wrapper-stall',
        handoverMs: 500,
      });
      expect(ended.stderr).toContain('took the keys within 500 ms');
      expect(ended.exit?.exitCode).not.toBe(0);
    },
    20_000,
  );
});

/** Run `command` as a harness exec whose keys nothing takes, and answer
 * what it printed and how it ended. */
async function runUntaken(args: {
  command: string[];
  exe: string;
  via?: string;
  handoverMs?: number;
}): Promise<{
  stdout: string;
  stderr: string;
  exit: Extract<RunnerdExecEvent, { t: 'exit' }> | undefined;
}> {
  if (BUILT === null) throw new Error('unreachable');
  const manager = new ExecManager(
    new EnvStore(),
    () => {},
    () => {},
    {},
    {
      execShim: BUILT.shim,
      harnessGuard: BUILT.guard,
      stall: { windowMs: 0 },
      ...(args.handoverMs === undefined
        ? {}
        : { harnessKeysHandoverMs: args.handoverMs }),
    },
  );
  const events: RunnerdExecEvent[] = [];
  const quiet = console.error;
  console.error = () => {};
  try {
    await manager.run(
      {
        execId: `keys${randomUUID().slice(0, 8)}`,
        command: args.command,
        cwd: ROOT,
        timeoutMs: 15_000,
        stdoutMaxBytes: 1_000_000,
        stderrMaxBytes: 1_000_000,
        env: {
          TALE_GATEWAY_TOKEN: `tale-key-${randomUUID()}`,
          [HARNESS_KEYS_ENV]: 'TALE_GATEWAY_TOKEN',
          [HARNESS_KEYS_EXE_ENV]: args.exe,
          [HARNESS_KEYS_VIA_ENV]: args.via ?? 'harness-wrapper',
        },
      },
      (event) => events.push(event),
    );
  } finally {
    console.error = quiet;
    manager[Symbol.dispose]();
  }
  const text = (stream: 'stdout' | 'stderr') =>
    events
      .filter(
        (e): e is Extract<RunnerdExecEvent, { t: typeof stream }> =>
          e.t === stream,
      )
      .map((e) => Buffer.from(e.b64, 'base64').toString('utf8'))
      .join('');
  return {
    stdout: text('stdout'),
    stderr: text('stderr'),
    exit: events.find(
      (e): e is Extract<RunnerdExecEvent, { t: 'exit' }> => e.t === 'exit',
    ),
  };
}

/** What a program prints of the environment it holds once the guard ran. */
const REPORT = `console.log(JSON.stringify({
  key: process.env.TALE_TEST_KEY ?? null,
  keyLength: (process.env.TALE_TEST_KEY ?? '').length,
  preload: process.env.LD_PRELOAD ?? null,
  fd: process.env.TALE_HARNESS_KEYS_FD ?? null,
  exe: process.env.TALE_HARNESS_KEYS_EXE ?? null,
  script: process.env.TALE_HARNESS_KEYS_SCRIPT ?? null,
  via: process.env.TALE_HARNESS_KEYS_VIA ?? null,
  allow: process.env.TALE_HARNESS_GUARD_ALLOW_PTRACE_SCOPE_0 ?? null,
}));`;

/** Run `argv` with the guard preloaded and `keys` written on fd 4, as runnerd
 * hands them over, and answer how it ended. */
async function runGuarded(args: {
  argv: string[];
  keys: Buffer;
  guard?: string;
  env?: Record<string, string>;
  /** What the program reads on stdin; nothing when absent. */
  stdin?: string;
}): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  /** Whether the taker answered on the descriptor. */
  acked: boolean;
}> {
  if (BUILT === null) throw new Error('unreachable');
  const [cmd, ...rest] = args.argv;
  if (cmd === undefined) throw new Error('no command');
  const child = spawn(cmd, rest, {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LD_PRELOAD: args.guard ?? BUILT.guard,
      [HARNESS_KEYS_FD_ENV]: '4',
      [HARNESS_KEYS_EXE_ENV]: 'node',
      ...args.env,
    },
    stdio: [
      args.stdin === undefined ? 'ignore' : 'pipe',
      'pipe',
      'pipe',
      'ignore',
      'pipe',
    ],
  });
  child.stdin?.end(args.stdin);
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const handover = child.stdio[4];
  let acked = false;
  if (handover !== null && handover !== undefined && 'end' in handover) {
    if ('on' in handover)
      handover.on('data', (chunk: Buffer) => {
        if (chunk.includes(HARNESS_KEYS_ACK)) acked = true;
      });
    // The guard refuses before it reads it all: a closed pipe is expected.
    handover.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET')
        console.warn('[harness-keys.test] the handover failed:', error);
    });
    handover.end(args.keys);
  }
  const code = await new Promise<number | null>((resolve) =>
    child.on('close', (exit) => resolve(exit)),
  );
  return { code, stdout, stderr, acked };
}

const NODE_REPORT = ['node', '-e', REPORT];
const KEY = Buffer.from('TALE_TEST_KEY=secret\0');

describe('the harness guard', () => {
  const real = REAL ? test : test.skip;

  real(
    'hands the keys over, answers runnerd and leaves nothing behind',
    async () => {
      const run = await runGuarded({ argv: NODE_REPORT, keys: KEY });
      expect(run.code).toBe(0);
      expect(run.acked).toBe(true);
      expect(JSON.parse(run.stdout)).toEqual({
        key: 'secret',
        keyLength: 6,
        preload: null,
        fd: null,
        exe: null,
        script: null,
        via: null,
        allow: null,
      });
    },
  );

  real(
    'drops itself from LD_PRELOAD and keeps every other library there',
    async () => {
      if (BUILT === null) return;
      const run = await runGuarded({
        argv: NODE_REPORT,
        keys: KEY,
        guard: `${BUILT.empty}:${BUILT.guard} ${BUILT.empty}`,
      });
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({
        key: 'secret',
        preload: `${BUILT.empty}:${BUILT.empty}`,
      });
    },
  );

  real.each([
    ['names no descriptor', { [HARNESS_KEYS_FD_ENV]: 'four' }],
    ['names no descriptor', { [HARNESS_KEYS_FD_ENV]: '2' }],
  ])('refuses a descriptor variable that %s (%o)', async (why, env) => {
    const run = await runGuarded({ argv: NODE_REPORT, keys: KEY, env });
    expect(run.code).toBe(126);
    expect(run.stderr).toContain(why);
    expect(run.stdout).toBe('');
  });

  real.each([
    ['is not terminated', 'TALE_TEST_KEY=secret'],
    ['is malformed', 'NO_EQUALS\0'],
    ['is malformed', '=secret\0'],
    ['no keys arrived', ''],
  ])('refuses a handover that %s', async (why, keys) => {
    const run = await runGuarded({
      argv: NODE_REPORT,
      keys: Buffer.from(keys),
    });
    expect(run.code).toBe(126);
    expect(run.stderr).toContain(why);
    expect(run.stdout).toBe('');
  });

  real(
    'takes a handover just under 256 KiB and refuses one of 256 KiB',
    async () => {
      const limit = 256 * 1024;
      const entry = (bytes: number) =>
        Buffer.concat([
          Buffer.from('TALE_TEST_KEY='),
          Buffer.alloc(bytes - 'TALE_TEST_KEY='.length - 1, 'a'),
          Buffer.from('\0'),
        ]);
      const under = await runGuarded({
        argv: NODE_REPORT,
        keys: entry(limit - 1),
      });
      expect(under.code).toBe(0);
      expect(JSON.parse(under.stdout).keyLength).toBe(
        limit - 1 - 'TALE_TEST_KEY='.length - 1,
      );
      const over = await runGuarded({ argv: NODE_REPORT, keys: entry(limit) });
      expect(over.code).toBe(126);
      expect(over.stderr).toContain('the keys are too large');
    },
  );

  real(
    'closes the descriptor in a program it does not name: neither it nor its children read the keys',
    async () => {
      // The program, and a child it starts, each try to read fd 4. Node reuses
      // the number for a pipe of its own once the guard closed it, and reading
      // that pipe never ends: only a socket is the handover.
      const read = `(() => {
        const fs = require("node:fs");
        try {
          if (!fs.fstatSync(4).isSocket()) return "none";
          return String(fs.readFileSync(4)).includes("secret") ? "key" : "none";
        } catch { return "none"; }
      })()`;
      const childProbe = JSON.stringify(`process.stdout.write(${read})`);
      const probe = `
        const child = require("node:child_process").spawnSync(process.execPath, ["-e", ${childProbe}], { stdio: ["ignore", "pipe", "ignore", "inherit", "inherit"], encoding: "utf8" });
        ${REPORT.replace('console.log(JSON.stringify({', `console.log(JSON.stringify({ own: ${read}, child: child.stdout,`)}
      `;
      // Without the guard the same probes find the key, so they do look.
      const ownUnguarded = await runGuarded({
        argv: ['node', '-e', `console.log(${read})`],
        keys: KEY,
        guard: '',
      });
      expect(ownUnguarded.stdout.trim()).toBe('key');
      const childUnguarded = await runGuarded({
        argv: ['node', '-e', probe],
        keys: KEY,
        guard: '',
      });
      expect(JSON.parse(childUnguarded.stdout).child).toBe('key');
      const run = await runGuarded({
        argv: ['node', '-e', probe],
        keys: KEY,
        env: { [HARNESS_KEYS_EXE_ENV]: 'claude.exe,opencode' },
      });
      expect(run.code).toBe(0);
      expect(run.acked).toBe(false);
      const seen = JSON.parse(run.stdout);
      expect(seen).toMatchObject({
        own: 'none',
        child: 'none',
        key: null,
        fd: null,
        exe: null,
        via: null,
        preload: null,
      });
    },
  );

  real(
    'keeps the descriptor in a carrier it names, made non-dumpable, for the program that takes the keys',
    async () => {
      // The carrier asks a separate process to read its environment, then
      // becomes node, which takes the keys.
      const carrier = `${ROOT}/carrier`;
      writeFileSync(`${ROOT}/report.js`, REPORT);
      writeFileSync(
        carrier,
        `#!/bin/sh\nif cat /proc/$$/environ >/dev/null 2>&1; then echo dumpable >&2; else echo non-dumpable >&2; fi\nexec node ${ROOT}/report.js\n`,
        { mode: 0o755 },
      );
      const run = await runGuarded({
        argv: [carrier],
        keys: KEY,
        env: { [HARNESS_KEYS_VIA_ENV]: 'carrier' },
      });
      expect(run.code).toBe(0);
      expect(run.stderr).toContain('non-dumpable');
      expect(run.acked).toBe(true);
      expect(JSON.parse(run.stdout)).toMatchObject({
        key: 'secret',
        fd: null,
        via: null,
      });
    },
  );

  const PYTHON = spawnSync(
    'python3',
    ['-c', 'import sys; print(sys.executable)'],
    { encoding: 'utf8' },
  );
  (REAL && PYTHON.status === 0 ? test : test.skip)(
    'keeps the descriptor in a Python carrier run isolated (`-I` on its shebang), and in no other option',
    async () => {
      // As tale-pi-run runs: the kernel hands Python `-I <script>`.
      const carrier = `${ROOT}/py-carrier`;
      writeFileSync(`${ROOT}/report.js`, REPORT);
      writeFileSync(
        carrier,
        [
          `#!${PYTHON.stdout.trim()} -I`,
          'import os, subprocess, sys',
          "read = subprocess.run(['cat', f'/proc/{os.getpid()}/environ'], capture_output=True)",
          "print('dumpable' if read.returncode == 0 else 'non-dumpable', file=sys.stderr)",
          `os.execv(${JSON.stringify(NODE.stdout)}, ['node', ${JSON.stringify(`${ROOT}/report.js`)}])`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const env = { [HARNESS_KEYS_VIA_ENV]: 'py-carrier' };
      const run = await runGuarded({ argv: [carrier], keys: KEY, env });
      expect(run.code).toBe(0);
      expect(run.stderr).toContain('non-dumpable');
      expect(run.acked).toBe(true);
      expect(JSON.parse(run.stdout)).toMatchObject({
        key: 'secret',
        fd: null,
        via: null,
      });
      // Any other option before the script: not the carrier.
      const other = await runGuarded({
        argv: [PYTHON.stdout.trim(), '-E', carrier],
        keys: KEY,
        env,
      });
      expect(other.code).toBe(0);
      expect(other.acked).toBe(false);
      expect(JSON.parse(other.stdout)).toMatchObject({ key: null, fd: null });
    },
  );

  (REAL && PYTHON.status === 0 ? test : test.skip).each([
    [
      'gemini',
      '@google/gemini-cli/bundle/gemini.js',
      ['GEMINI_CLI_NO_RELAUNCH'],
    ],
    ['qwen', '@qwen-code/qwen-code/cli-entry.js', ['QWEN_CODE_NO_RELAUNCH']],
    [
      'openclaw',
      'openclaw/openclaw.mjs',
      [
        'OPENCLAW_NO_RESPAWN',
        'OPENCLAW_PACKAGED_COMPILE_CACHE_RESPAWNED',
        'OPENCLAW_NODE_UPDATE_RESPAWNED',
      ],
    ],
  ])(
    "tale-%s-run carries the keys to its CLI's own script, on no argv and in no file it stages",
    async (cli, script, noRespawn) => {
      const root = `${ROOT}/wrapper-${cli}`;
      const path = `${root}/lib/node_modules/${script}`;
      for (const dir of ['bin', 'home', 'tmp', 'state', 'workspace'])
        mkdirSync(`${root}/${dir}`, { recursive: true });
      mkdirSync(dirname(path), { recursive: true });
      // The CLI as npm installs it. It looks for the key itself, while the
      // wrapper's files are staged, and reports only what it found.
      writeFileSync(
        path,
        `#!/usr/bin/env node
const fs = process.getBuiltinModule('node:fs');
const { spawnSync } = process.getBuiltinModule('node:child_process');
const key = process.env.TALE_TEST_KEY ?? null;
const holds = (file) => key !== null && fs.readFileSync(file).includes(key);
const files = fs.readdirSync(${JSON.stringify(root)}, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => e.parentPath + '/' + e.name);
fs.writeFileSync(${JSON.stringify(`${root}/report.json`)}, JSON.stringify({
  key,
  files: files.length,
  leaks: [...files, '/proc/self/cmdline', '/proc/' + process.ppid + '/cmdline'].filter(holds),
  readable: spawnSync('cat', ['/proc/' + process.pid + '/environ']).status === 0,
  fd: process.env.TALE_HARNESS_KEYS_FD ?? null,
  noRespawn: ${JSON.stringify(noRespawn)}.every((name) => process.env[name]),
  options: process.execArgv,
}));
console.log(JSON.stringify({ payloads: [{ text: 'hi' }], meta: {} }));
`,
        { mode: 0o755 },
      );
      // Qwen Code's launcher as the image writes it, on this run's script.
      const launcher = cli === 'qwen' ? qwenLauncher(path) : undefined;
      if (launcher === undefined) symlinkSync(path, `${root}/bin/${cli}`);
      else writeFileSync(`${root}/bin/${cli}`, launcher.text, { mode: 0o755 });
      const wrapper =
        cli === 'gemini'
          ? installGeminiWrapper(root)
          : resolve(import.meta.dir, '../..', `tale-${cli}-run`);
      const reference = '${TALE_TEST_KEY}';
      const stdin =
        cli === 'gemini'
          ? geminiPayload(root, { prompt: 'p', instructions: 's' })
          : JSON.stringify({
              prompt: 'p',
              system_prompt: 's',
              settings: { mcpServers: { c: { env: { K: reference } } } },
              config: { mcp: { servers: { c: { env: { K: reference } } } } },
            });
      const run = await runGuarded({
        argv: [
          PYTHON.stdout.trim(),
          '-I',
          wrapper,
          '--workdir',
          `${root}/workspace`,
        ],
        keys: Buffer.from('TALE_TEST_KEY=wrapper-secret-5552\0'),
        env: {
          PATH: `${root}/bin:${dirname(NODE.stdout)}:/usr/bin:/bin`,
          HOME: `${root}/home`,
          TMPDIR: `${root}/tmp`,
          OPENCLAW_STATE_DIR: `${root}/state`,
          [HARNESS_KEYS_SCRIPT_ENV]: script,
          [HARNESS_KEYS_VIA_ENV]: `tale-${cli}-run`,
        },
        stdin,
      });
      expect({ code: run.code, acked: run.acked }).toEqual({
        code: 0,
        acked: true,
      });
      const report = JSON.parse(readFileSync(`${root}/report.json`, 'utf8'));
      expect(report.files).toBeGreaterThan(1);
      expect(report).toMatchObject({
        key: 'wrapper-secret-5552',
        leaks: [],
        readable: false,
        fd: null,
        noRespawn: true,
        // No inspector on a signal from another process of the uid.
        // Qwen Code's node keeps its launcher's memory options too.
        options: ['--disable-sigusr1', ...(launcher?.options ?? [])],
      });
    },
    20_000,
  );

  (REAL && PYTHON.status === 0 ? test : test.skip)(
    "hands Hermes's keys to its isolated Python wrapper (`-I <script>`), and to no other program of that Python",
    async () => {
      const python = PYTHON.stdout.trim();
      const bin = `${ROOT}/py/bin`;
      mkdirSync(bin, { recursive: true });
      const report = [
        `#!${python} -I`,
        'import json, os, subprocess',
        "read = subprocess.run(['cat', f'/proc/{os.getpid()}/environ'], capture_output=True)",
        "print(json.dumps({'key': os.environ.get('TALE_TEST_KEY'), 'fd': os.environ.get('TALE_HARNESS_KEYS_FD'), 'readable': read.returncode == 0}))",
        '',
      ].join('\n');
      for (const name of ['tale-hermes-run', 'other'])
        writeFileSync(`${bin}/${name}`, report, { mode: 0o755 });
      const env = {
        [HARNESS_KEYS_EXE_ENV]: basename(realpathSync(python)),
        [HARNESS_KEYS_SCRIPT_ENV]: 'bin/tale-hermes-run',
      };
      const taker = await runGuarded({
        argv: [`${bin}/tale-hermes-run`],
        keys: KEY,
        env,
      });
      expect(taker.code).toBe(0);
      expect(taker.acked).toBe(true);
      expect(JSON.parse(taker.stdout)).toEqual({
        key: 'secret',
        fd: null,
        readable: false,
      });
      // Another script, and any other option before the script.
      for (const argv of [
        [`${bin}/other`],
        [python, '-E', `${bin}/tale-hermes-run`],
      ]) {
        const other = await runGuarded({ argv, keys: KEY, env });
        expect(other.code).toBe(0);
        expect(other.acked).toBe(false);
        expect(JSON.parse(other.stdout)).toMatchObject({ key: null, fd: null });
      }
    },
  );

  real(
    'keeps the keys a launcher takes (Codex, Cursor) from other processes once it becomes an execute-only program',
    async () => {
      // The image's CLI is root's, so its user cannot make it readable
      // again; the kernel's rule under test is the same for this owner.
      const bin = `${ROOT}/agents/bin`;
      mkdirSync(bin, { recursive: true });
      const sleeps = spawnSync(
        'sh',
        ['-c', 'readlink -f "$(command -v sleep)"'],
        {
          encoding: 'utf8',
        },
      ).stdout.trim();
      const environOf = async (mode: number) => {
        const cli = `${ROOT}/cli-${mode.toString(8)}`;
        copyFileSync(sleeps, cli);
        chmodSync(cli, mode);
        const pidFile = `${ROOT}/launcher.pid`;
        rmSync(pidFile, { force: true });
        writeFileSync(
          `${bin}/codex`,
          `#!/bin/sh\necho $$ > '${pidFile}'\nexec '${cli}' "$@"\n`,
          { mode: 0o755 },
        );
        const run = runGuarded({
          argv: [`${bin}/codex`, '2'],
          keys: KEY,
          env: {
            [HARNESS_KEYS_EXE_ENV]: basename(realpathSync('/bin/sh')),
            [HARNESS_KEYS_SCRIPT_ENV]: 'agents/bin/codex',
          },
        });
        const since = Date.now();
        let pid = 0;
        // Until the launcher became the program: its argv is then the CLI's.
        while (Date.now() - since < 3_000) {
          if (pid === 0 && existsSync(pidFile))
            pid = Number(readFileSync(pidFile, 'utf8'));
          if (
            pid > 0 &&
            readFileSync(`/proc/${pid}/cmdline`, 'latin1').startsWith(cli)
          )
            break;
          await new Promise((r) => setTimeout(r, 10));
        }
        const seen = readAsSibling(pid, 'environ');
        const { acked } = await run;
        return { ...seen, acked };
      };
      const readable = await environOf(0o755);
      expect(readable.acked).toBe(true);
      // A readable program would show the key: the mode is what protects it.
      expect(readable.text).toContain('TALE_TEST_KEY=secret');
      const executeOnly = await environOf(0o111);
      expect(executeOnly.acked).toBe(true);
      expect(executeOnly.text).toBeUndefined();
      expect(executeOnly.refused).toContain('Permission denied');
    },
    15_000,
  );

  real(
    "hands Pi's keys to node running Pi's script alone, through its launcher's link",
    async () => {
      const pkg = `${ROOT}/lib/@vendor/pi-agent/dist`;
      mkdirSync(pkg, { recursive: true });
      mkdirSync(`${ROOT}/bin`, { recursive: true });
      writeFileSync(`${pkg}/cli.js`, `#!/usr/bin/env node\n${REPORT}`, {
        mode: 0o755,
      });
      writeFileSync(`${pkg}/other.js`, REPORT);
      symlinkSync(`${pkg}/cli.js`, `${ROOT}/bin/pi`);
      const env = { [HARNESS_KEYS_SCRIPT_ENV]: '@vendor/pi-agent/dist/cli.js' };
      // As tale-pi-run runs it: node itself, on the launcher's link.
      const pi = await runGuarded({
        argv: ['node', `${ROOT}/bin/pi`],
        keys: KEY,
        env,
      });
      expect(pi.code).toBe(0);
      expect(JSON.parse(pi.stdout)).toMatchObject({
        key: 'secret',
        script: null,
      });
      // With node's inspector shut to signals, as the wrapper asks.
      const shut = await runGuarded({
        argv: ['node', '--disable-sigusr1', `${ROOT}/bin/pi`],
        keys: KEY,
        env,
      });
      expect(shut.code).toBe(0);
      expect(shut.acked).toBe(true);
      expect(JSON.parse(shut.stdout)).toMatchObject({ key: 'secret' });
      // Another node, before or beside Pi, and the script's `env node`
      // shebang (env is no carrier): the descriptor is closed for each.
      for (const argv of [
        NODE_REPORT,
        ['node', `${pkg}/other.js`],
        ['node', '--disable-sigusr1', `${pkg}/other.js`],
        ['node', '--no-warnings', `${ROOT}/bin/pi`],
        ['node', '--disable-sigusr1', '--no-warnings', `${ROOT}/bin/pi`],
        ['node', '--no-wasm-tier-up', `${pkg}/other.js`],
        [`${ROOT}/bin/pi`],
      ]) {
        const other = await runGuarded({ argv, keys: KEY, env });
        expect(other.code).toBe(0);
        expect(other.acked).toBe(false);
        expect(JSON.parse(other.stdout)).toMatchObject({ key: null, fd: null });
      }
    },
  );

  real(
    'hands over on a socket, which another process of the uid cannot reopen through /proc',
    async () => {
      // As runnerd spawns an exec: fd 4 is one end of a socket pair. Before
      // a program's guard runs, it is dumpable, and its fd 4 is listed, but
      // opening it answers ENXIO: the keys are not readable that way.
      const holder = spawn('sleep', ['5'], {
        stdio: ['ignore', 'ignore', 'ignore', 'ignore', 'pipe'],
      });
      try {
        const pid = holder.pid ?? 0;
        const read = spawnSync('cat', [`/proc/${pid}/fd/4`], {
          encoding: 'utf8',
        });
        expect(read.status).not.toBe(0);
        expect(read.stderr).toContain('No such device or address');
      } finally {
        holder.kill('SIGKILL');
      }
    },
  );

  real('refuses a harness a tracer is attached to', async () => {
    if (BUILT === null) return;
    // The tracer carries the descriptor to the node it traces.
    const run = await runGuarded({
      argv: [BUILT.tracer, ...NODE_REPORT],
      keys: KEY,
      env: { [HARNESS_KEYS_VIA_ENV]: 'tracer' },
    });
    expect(run.stderr).toContain('a tracer is attached to the harness');
    expect(run.code).toBe(126);
    expect(run.stdout).toBe('');
  });

  real.each([
    ['missing', null, undefined, 126],
    ['0', '0\n', undefined, 126],
    ['0, opted out', '0\n', '1', 0],
    ['missing, opted out', null, '1', 0],
    ['1', '1\n', undefined, 0],
    ['2', '2\n', undefined, 0],
  ] as const)(
    'judges a ptrace_scope that is %s',
    async (_label, scope, allow, code) => {
      if (BUILT === null) return;
      rmSync(`${BUILT.dir}/ptrace_scope`, { force: true });
      if (scope !== null) writeFileSync(`${BUILT.dir}/ptrace_scope`, scope);
      const run = await runGuarded({
        argv: NODE_REPORT,
        keys: KEY,
        guard: BUILT.guardScopeAt,
        env:
          allow === undefined
            ? {}
            : { [HARNESS_GUARD_ALLOW_PTRACE_ENV]: allow },
      });
      expect(run.code).toBe(code);
      if (code === 126) {
        expect(run.stderr).toContain('kernel.yama.ptrace_scope');
        expect(run.stdout).toBe('');
      } else {
        expect(JSON.parse(run.stdout)).toMatchObject({
          key: 'secret',
          allow: null,
        });
      }
    },
  );
});
