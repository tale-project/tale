import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TEST_SESSION_CONFIG } from '../../session/session-test-config.ts';
import type { SpawnerConfig } from '../../types.ts';
import { SessionExistsError, SessionPlacementError } from '../types.ts';
import type { RawConfig, RawSlot } from './raw-config.ts';
import type {
  ProcessEntry,
  RawProcesses,
  RunnerdLaunch,
  RunOptions,
} from './raw-processes.ts';
import { RawRelayDirectory } from './raw-relays.ts';
import {
  buildResultsLimitMb,
  RawSessionBackend,
  type RawHostActs,
} from './raw-session-backend.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

/** What a promise rejected with, or null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

const ORIGINS = [
  ['http://backend-api:3005', 'http://127.0.0.1:41005'],
  ['http://sandbox-llm-gateway:8080', 'http://127.0.0.1:41080'],
] as const;

/** A host whose processes are a table the test owns: a launched runnerd
 * writes its ready file at once and runs until it is signalled. */
class FakeHost implements RawProcesses {
  table: ProcessEntry[] = [];
  launched: RunnerdLaunch[] = [];
  signals: Array<[number, NodeJS.Signals]> = [];
  private nextPid = 5000;
  /** Processes that ignore SIGTERM (a stop must SIGKILL them). */
  stubborn = new Set<number>();

  async list(): Promise<ProcessEntry[]> {
    return this.table.map((entry) => ({ ...entry }));
  }
  /** Start times by pid: a pid the table reuses for another process gets
   * another one. */
  starts = new Map<number, string>();
  /** Each process's environment tags. */
  tags = new Map<number, Record<string, string>>();
  async identity(pid: number): Promise<string | null> {
    return this.table.some(
      (entry) => entry.pid === pid && entry.zombie !== true,
    )
      ? (this.starts.get(pid) ?? `start-${pid}`)
      : null;
  }
  async tagged(
    pids: readonly number[],
    name: string,
    value: string,
  ): Promise<Set<number>> {
    return new Set(pids.filter((pid) => this.tags.get(pid)?.[name] === value));
  }
  signal(pid: number, signal: NodeJS.Signals): boolean {
    this.signals.push([pid, signal]);
    const had = this.table.some((entry) => entry.pid === pid);
    if (signal === 'SIGKILL' || !this.stubborn.has(pid)) {
      this.table = this.table.filter((entry) => entry.pid !== pid);
    }
    return had;
  }
  async launch(launch: RunnerdLaunch): Promise<number> {
    const pid = this.nextPid++;
    this.launched.push(launch);
    const uid = launch.uid ?? process.getuid?.() ?? 1000;
    this.table.push({ pid, ppid: 1, pgid: pid, uid });
    const session = launch.env.TALE_RAW_SESSION;
    if (session !== undefined)
      this.tags.set(pid, { TALE_RAW_SESSION: session });
    const ready = launch.env.TALE_RUNNERD_READY_FILE;
    if (ready !== undefined) {
      await writeFile(
        ready,
        JSON.stringify({ port: 40000 + (pid % 1000), pid }),
      );
    }
    return pid;
  }
  /** What the device's programs print, by name: `du` a session's build
   * results in KB, Node and Bun their version. */
  prints: Record<string, string> = {
    du: '1000\t/results\n',
    node: 'v22.1.0\n',
    bun: '1.4.2\n',
  };
  ran: Array<{ argv: string[]; options: RunOptions | undefined }> = [];
  async run(
    argv: string[],
    options?: RunOptions,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    this.ran.push({ argv, options });
    return { code: 0, stdout: this.prints[argv[0] ?? ''] ?? '', stderr: '' };
  }
  /** A process the session's exec left in a group of its own; it inherits
   * its parent's tags. */
  spawnChild(parent: number, uid: number): number {
    const pid = this.nextPid++;
    this.table.push({ pid, ppid: parent, pgid: pid, uid });
    const tags = this.tags.get(parent);
    if (tags !== undefined) this.tags.set(pid, { ...tags });
    return pid;
  }
}

class FakeActs implements RawHostActs {
  calls: string[] = [];
  async chownTree(path: string, uid: number, gid: number): Promise<void> {
    this.calls.push(`chownTree ${path} ${uid}:${gid}`);
  }
  async chown(path: string, uid: number, gid: number): Promise<void> {
    this.calls.push(`chown ${path} ${uid}:${gid}`);
  }
  async reclaimSlot(slot: RawSlot): Promise<void> {
    this.calls.push(`reclaim ${slot.user}`);
  }
}

async function setup(
  isolation: 'isolated' | 'shared',
  slotCount = 2,
): Promise<{
  backend: RawSessionBackend;
  host: FakeHost;
  acts: FakeActs;
  root: string;
  relays: RawRelayDirectory;
}> {
  // The backend names files by their real path, and macOS links its temporary
  // directory.
  const root = await mkdtemp(
    join(await realpath(tmpdir()), 'tale-raw-backend-'),
  );
  dirs.push(root);
  for (const dir of ['sessions', 'control', 'logs', 'bin']) {
    await mkdir(join(root, dir), { recursive: true });
  }
  await writeFile(join(root, 'bin', 'tale-git-credential'), '#!/bin/sh\n');
  await writeFile(join(root, 'claude.json'), '{"hooks":{}}');
  const slots: RawSlot[] =
    isolation === 'isolated'
      ? Array.from({ length: slotCount }, (_, i) => ({
          user: `tale-slot-0${i + 1}`,
          uid: 61001 + i,
          gid: 61001 + i,
          home: join(root, 'slots', `tale-slot-0${i + 1}`),
        }))
      : [];
  const raw: RawConfig = {
    root,
    isolation,
    slots,
    runnerd: ['/usr/local/lib/tale-sandbox/tale', join(root, 'runnerd.mjs')],
    runnerdEnv: { BUN_BE_BUN: '1' },
    bin: join(root, 'bin'),
    path: ['/opt/tale-agents/bin', '/usr/bin', '/bin'],
    claudeSettings: join(root, 'claude.json'),
  };
  const cfg: Pick<SpawnerConfig, 'backend' | 'sandboxToken' | 'session'> = {
    backend: 'raw',
    sandboxToken: 'local-token',
    session: { ...TEST_SESSION_CONFIG, createHealthTimeoutMs: 2_000 },
  };
  const host = new FakeHost();
  const acts = new FakeActs();
  const relays = new RawRelayDirectory();
  relays.publish(ORIGINS);
  const backend = new RawSessionBackend(cfg, raw, {
    processes: host,
    acts,
    relays,
    health: async () => ({
      ok: true,
      bootedAtMs: 0,
      lastActivityAtMs: 0,
      liveExecs: 0,
    }),
    envPatch: async () => [],
    diskSize: async () => 4 * 1024 ** 3,
  });
  return { backend, host, acts, root, relays };
}

function spec(sessionId: string) {
  return {
    sessionId,
    organizationId: 'org-1',
    profile: 'agent' as const,
    ttlMs: 60_000,
    idleTimeoutMs: 30_000,
    env: {},
    createdAtMs: 1_000,
  };
}

describe('RawSessionBackend create', () => {
  it('lays out the session and starts runnerd with the session view', async () => {
    const { backend, host, root } = await setup('shared');
    const result = await backend.createSession(spec('s1'));
    expect(result.resumed).toBe(false);
    expect(result.incarnation).toMatch(/^raw-/);
    const sessionRoot = join(root, 'sessions', 'ses-s1');
    for (const dir of [
      'workspace',
      'uploads',
      'output',
      '.runtime/home/.claude',
      '.runtime/tmp',
    ]) {
      expect(existsSync(join(sessionRoot, dir))).toBe(true);
    }
    expect(
      await readFile(
        join(sessionRoot, '.runtime/home/.claude/settings.json'),
        'utf8',
      ),
    ).toBe('{"hooks":{}}');
    const launch = host.launched[0];
    expect(launch?.argv).toEqual([
      '/usr/local/lib/tale-sandbox/tale',
      join(root, 'runnerd.mjs'),
    ]);
    expect(launch?.cwd).toBe(join(sessionRoot, 'workspace'));
    expect(launch?.uid).toBeUndefined();
    const env = launch?.env ?? {};
    expect(env.BUN_BE_BUN).toBe('1');
    expect(env.HOME).toBe(join(sessionRoot, '.runtime/home'));
    expect(env.TMPDIR).toBe(join(sessionRoot, '.runtime/tmp'));
    // Build results outlive the checkout they were made in, as in the image.
    expect(env.TURBO_CACHE_DIR).toBe(
      join(env.HOME ?? '', '.cache/turbo/node-v22.1.0-bun-1.4.2'),
    );
    expect((await stat(env.TURBO_CACHE_DIR ?? '')).isDirectory()).toBe(true);
    expect(env.TURBO_CACHE_MAX_SIZE).toBe('409MB');
    expect(env.TURBO_CACHE_MAX_AGE).toBe('14d');
    expect(env.TALE_WORKSPACE_ROOT).toBe(sessionRoot);
    expect(env.TALE_RUNNERD_LISTEN).toBe('127.0.0.1:0');
    expect(env.TALE_RUNNERD_TOKEN_FD).toBe('3');
    expect(env.TALE_RUNNERD_TOKEN).toBeUndefined();
    expect(env.PATH?.split(':')).toEqual([
      join(sessionRoot, '.runtime/deps/python/bin'),
      join(sessionRoot, '.runtime/deps/node/bin'),
      join(root, 'bin'),
      '/opt/tale-agents/bin',
      '/usr/bin',
      '/bin',
    ]);
    expect(JSON.parse(env.TALE_SESSION_VIEW ?? '{}')).toEqual({
      root: '/agent',
      real: sessionRoot,
      origins: ORIGINS.map((pair) => [...pair]),
      paths: [
        [
          '/usr/local/bin/tale-git-credential',
          join(root, 'bin', 'tale-git-credential'),
        ],
      ],
    });
    // The token never rides the environment; each incarnation has its own.
    expect(launch?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(backend.runnerdToken('s1')).toBe(launch?.token);
    expect(await backend.resolveEndpoint('s1', 1_000)).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+$/,
    );
  });

  it('keeps the session PATH in a login shell, and a session’s own profile', async () => {
    const { backend, host, root } = await setup('shared');
    await backend.createSession(spec('s1'));
    const home = join(root, 'sessions', 'ses-s1', '.runtime/home');
    const env = host.launched[0]?.env ?? {};
    expect(env.TALE_SESSION_PATH).toBe(env.PATH);
    // A login shell whose /etc/profile reset PATH (Debian's does) still finds
    // the sandbox's directories first.
    const shell = Bun.spawnSync(
      ['/bin/sh', '-c', `. "${home}/.profile"; printf %s "$PATH"`],
      { env: { PATH: '/usr/bin:/bin', TALE_SESSION_PATH: '/s/bin:/h/bin' } },
    );
    expect(shell.stdout.toString()).toBe('/s/bin:/h/bin:/usr/bin:/bin');
    // One that kept it (Ubuntu's does) is left as it is.
    const kept = Bun.spawnSync(
      ['/bin/sh', '-c', `. "${home}/.profile"; printf %s "$PATH"`],
      {
        env: {
          PATH: '/s/bin:/h/bin:/snap/bin',
          TALE_SESSION_PATH: '/s/bin:/h/bin',
        },
      },
    );
    expect(kept.stdout.toString()).toBe('/s/bin:/h/bin:/snap/bin');
    // zsh reads the same lines from its own profile.
    expect(await readFile(join(home, '.zprofile'), 'utf8')).toBe(
      await readFile(join(home, '.profile'), 'utf8'),
    );
    expect(existsSync(join(home, '.zprofile'))).toBe(true);
    // What the session wrote in its own profile stays across a restart.
    await writeFile(join(home, '.profile'), 'export MINE=1\n');
    await backend.stopSession('s1');
    await backend.createSession(spec('s1'));
    expect(await readFile(join(home, '.profile'), 'utf8')).toBe(
      'export MINE=1\n',
    );
  });

  it('refuses a second create while its runnerd runs', async () => {
    const { backend } = await setup('shared');
    await backend.createSession(spec('s1'));
    expect(await rejection(backend.createSession(spec('s1')))).toBeInstanceOf(
      SessionExistsError,
    );
  });

  it('gives each start a token of its own and resumes onto the kept files', async () => {
    const { backend, host } = await setup('shared');
    await backend.createSession(spec('s1'));
    const first = backend.runnerdToken('s1');
    await backend.stopSession('s1');
    expect(backend.runnerdToken('s1')).toBeUndefined();
    const again = await backend.createSession(spec('s1'));
    expect(again.resumed).toBe(true);
    expect(backend.runnerdToken('s1')).not.toBe(first);
    expect(host.launched).toHaveLength(2);
  });

  it('gives build results a tenth of the disk, between 64 MB and 2 GB', () => {
    const gib = 1024 ** 3;
    expect(buildResultsLimitMb(4 * gib)).toBe(409);
    expect(buildResultsLimitMb(500 * gib)).toBe(2048);
    expect(buildResultsLimitMb(gib / 4)).toBe(64);
  });

  it('empties build results far over their limit at a start, and keeps any others', async () => {
    const { backend, host, acts, root } = await setup('isolated');
    await backend.createSession(spec('s1'));
    const cache = host.launched[0]?.env.TURBO_CACHE_DIR ?? '';
    const result = join(cache, 'result.tar.zst');
    await writeFile(result, 'a result');
    const startAgain = async (kb: number) => {
      await backend.stopSession('s1');
      acts.calls = [];
      host.prints.du = `${kb}\t/results\n`;
      await backend.createSession(spec('s1'));
    };
    // The limit is 409 MB here, and a Turborepo that knows it may be over it
    // for the length of a run.
    await startAgain(2 * 409 * 1024);
    expect(existsSync(result)).toBe(true);
    await startAgain(2 * 409 * 1024 + 1);
    expect(existsSync(result)).toBe(false);
    expect((await stat(cache)).isDirectory()).toBe(true);
    expect(acts.calls.at(-1)).toBe(`chown ${cache} 61001:61001`);
    expect(existsSync(join(root, 'sessions/ses-s1/workspace'))).toBe(true);
  });

  it('keeps no build result of another Node or Bun', async () => {
    const { backend, host, root } = await setup('isolated');
    await backend.createSession(spec('s1'));
    const results = join(root, 'sessions/ses-s1/.runtime/home/.cache/turbo');
    const [before] = await readdir(results);
    expect(before).toBe('node-v22.1.0-bun-1.4.2');
    await writeFile(join(results, 'node-v22.1.0-bun-1.4.2/result'), 'a result');
    await backend.stopSession('s1');
    host.prints.node = 'v24.0.0\n';
    await backend.createSession(spec('s1'));
    // Turborepo gives a result the same hash under both.
    expect(await readdir(results)).toEqual(['node-v24.0.0-bun-1.4.2']);
    expect(await readdir(join(results, 'node-v24.0.0-bun-1.4.2'))).toEqual([]);
    expect(host.launched[1]?.env.TURBO_CACHE_DIR).toBe(
      join(results, 'node-v24.0.0-bun-1.4.2'),
    );
    // Never found through a directory the session writes, never run as root.
    const asked = host.ran.filter(({ argv }) => argv[1] === '--version');
    expect(asked).toHaveLength(4);
    for (const { options } of asked) {
      expect(options?.env?.PATH).toBe(
        `${join(root, 'bin')}:/opt/tale-agents/bin:/usr/bin:/bin`,
      );
      expect(options?.uid).toBe(61001);
    }
  });

  it('starts a session whose build results it cannot measure', async () => {
    const { backend, host } = await setup('shared');
    host.run = async () => {
      throw new Error('spawn du ENOENT');
    };
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await backend.createSession(spec('s1'));
      expect(host.launched).toHaveLength(1);
      expect(warn.mock.calls.flat().join(' ')).toContain('spawn du ENOENT');
    } finally {
      warn.mockRestore();
    }
  });

  it('waits for the relays before it starts a session', async () => {
    const { backend } = await setup('shared');
    const fresh = new RawRelayDirectory();
    Reflect.set(backend, 'relays', fresh);
    const create = backend.createSession(spec('s1'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    fresh.publish(ORIGINS);
    expect(await create).toMatchObject({ resumed: false });
  });
});

describe('RawSessionBackend on an isolated device', () => {
  it('runs each session as a slot and hands the files to it', async () => {
    const { backend, host, acts, root } = await setup('isolated');
    await backend.createSession(spec('s1'));
    await backend.createSession(spec('s2'));
    expect(host.launched.map((launch) => launch.uid)).toEqual([61001, 61002]);
    expect(acts.calls).toContain(
      `chownTree ${join(root, 'sessions', 'ses-s1')} 61001:61001`,
    );
    expect(host.launched[0]?.env.USER).toBe('tale-slot-01');
  });

  it('refuses a session when every slot runs one', async () => {
    const { backend } = await setup('isolated', 1);
    await backend.createSession(spec('s1'));
    expect(await rejection(backend.createSession(spec('s2')))).toBeInstanceOf(
      SessionPlacementError,
    );
  });

  it('ends every process of the slot, takes it back and closes the files on stop', async () => {
    const { backend, host, acts, root } = await setup('isolated');
    await backend.createSession(spec('s1'));
    const runnerd = host.launched.length > 0 ? (host.table[0]?.pid ?? 0) : 0;
    const leftover = host.spawnChild(1, 61001);
    host.stubborn.add(leftover);
    // A process of the other slot is not this session's.
    const other = host.spawnChild(1, 61002);
    expect(await backend.stopSession('s1')).toBe(true);
    const left = host.table.map((entry) => entry.pid);
    expect(left).not.toContain(runnerd);
    expect(left).not.toContain(leftover);
    expect(left).toContain(other);
    expect(host.signals).toContainEqual([leftover, 'SIGKILL']);
    expect(acts.calls).toContain('reclaim tale-slot-01');
    expect(acts.calls).toContain(
      `chown ${join(root, 'sessions', 'ses-s1')} 0:0`,
    );
    expect((await stat(join(root, 'sessions', 'ses-s1'))).mode & 0o777).toBe(
      0o700,
    );
    // The slot is free again: a second session takes it.
    await backend.createSession(spec('s2'));
    expect(host.launched[1]?.uid).toBe(61001);
  });

  it('resumes a session on the slot its files belong to', async () => {
    const { backend, host, acts } = await setup('isolated');
    await backend.createSession(spec('s1'));
    await backend.createSession(spec('s2'));
    await backend.stopSession('s1');
    await backend.stopSession('s2');
    acts.calls = [];
    await backend.createSession(spec('s2'));
    expect(host.launched.at(-1)?.uid).toBe(61002);
    // Its files are that slot's already: no recursive chown.
    expect(acts.calls.some((call) => call.startsWith('chownTree'))).toBe(false);
  });

  it('ignores a zombie when it ends a slot', async () => {
    const { backend, host } = await setup('isolated');
    await backend.createSession(spec('s1'));
    host.table.push({
      pid: 9999,
      ppid: 1,
      pgid: 9999,
      uid: 61001,
      zombie: true,
    });
    expect(await backend.stopSession('s1')).toBe(true);
  });
});

describe('RawSessionBackend reading and destroying', () => {
  it('lists running sessions and a dead runnerd as ended', async () => {
    const { backend, host } = await setup('shared');
    await backend.createSession(spec('s1'));
    await backend.createSession(spec('s2'));
    const second = host.launched.length;
    expect(second).toBe(2);
    // s2's runnerd died (a reboot).
    host.table = host.table.slice(0, 1);
    const sessions = await backend.listSessions();
    const rows = sessions
      .map((s) => [s.sessionId, s.state, s.ended === true])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(rows).toEqual([
      ['s1', 'ready', false],
      ['s2', 'degraded', true],
    ]);
    expect(await backend.sessionExists('s1', 1_000)).toBe(true);
    expect(await backend.sessionExists('s1', 2_000)).toBe(false);
    expect(await backend.sessionExists('s2')).toBe(false);
  });

  it('records a pin and reports it with the workspaces', async () => {
    const { backend } = await setup('shared');
    await backend.createSession(spec('s1'));
    await backend.setPinned('s1', true, 1_000);
    expect((await backend.listSessions())[0]?.pinned).toBe(true);
    const workspaces = await backend.listWorkspaces();
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toMatchObject({
      sessionId: 's1',
      active: true,
      pinned: true,
      organizationId: 'org-1',
    });
  });

  it('destroys the compute, the record and the workspace', async () => {
    const { backend, host, root } = await setup('shared');
    await backend.createSession(spec('s1'));
    expect(await backend.destroySession('s1')).toBe(true);
    expect(host.table).toHaveLength(0);
    expect(existsSync(join(root, 'sessions', 'ses-s1'))).toBe(false);
    expect(existsSync(join(root, 'control', 's1.json'))).toBe(false);
    expect(await backend.workspaceDeletion('s1', 2_000)).toBe('done');
    expect(await backend.destroySession('s1')).toBe(false);
  });
});

describe('RawSessionBackend ending a shared session', () => {
  const account = process.getuid?.() ?? 1000;

  it('never signals a process that took over a dead runnerd pid', async () => {
    const { backend, host } = await setup('shared');
    await backend.createSession(spec('s1'));
    const runnerd = host.table[0]?.pid ?? 0;
    // A reboot: runnerd is gone and its pid now belongs to one of the
    // owner's own programs, which leads a group with a child of its own.
    host.table = [{ pid: runnerd, ppid: 1, pgid: runnerd, uid: account }];
    host.starts.set(runnerd, 'start-after-reboot');
    host.tags.delete(runnerd);
    const child = host.spawnChild(runnerd, account);
    host.table.push({ pid: child + 1, ppid: 1, pgid: runnerd, uid: account });
    host.signals = [];
    expect(await backend.stopSession('s1', 1_000)).toBe(true);
    expect(host.signals).toEqual([]);
    expect(host.table.map((entry) => entry.pid)).toEqual([
      runnerd,
      child,
      child + 1,
    ]);
  });

  it('ends what a dead runnerd left running by the session tag', async () => {
    const { backend, host } = await setup('shared');
    await backend.createSession(spec('s1'));
    await backend.createSession(spec('s2'));
    const [first = 0, second = 0] = host.table.map((entry) => entry.pid);
    // s1's exec left a server running in a group of its own; then s1's
    // runnerd died, and init adopted the server.
    const server = host.spawnChild(first, account);
    const below = host.spawnChild(server, account);
    host.table = host.table.filter((entry) => entry.pid !== first);
    const adopted = host.table.find((entry) => entry.pid === server);
    if (adopted !== undefined) adopted.ppid = 1;
    const unrelated = host.spawnChild(1, account);
    expect(await backend.stopSession('s1', 1_000)).toBe(true);
    const left = host.table.map((entry) => entry.pid);
    expect(left).not.toContain(server);
    expect(left).not.toContain(below);
    // The other session and the owner's own processes stay.
    expect(left).toContain(second);
    expect(left).toContain(unrelated);
  });

  it('leaves another account’s processes alone', async () => {
    const { backend, host } = await setup('shared');
    await backend.createSession(spec('s1'));
    const runnerd = host.table[0]?.pid ?? 0;
    const exec = host.spawnChild(runnerd, account);
    // A program the exec ran that changed its account (a setuid helper).
    const foreign = host.spawnChild(exec, account + 1);
    expect(await backend.destroySession('s1')).toBe(true);
    const left = host.table.map((entry) => entry.pid);
    expect(left).toEqual([foreign]);
    expect(host.signals.some(([pid]) => pid === foreign)).toBe(false);
  });
});

describe('RawSessionBackend ending the whole device', () => {
  it('stops every session and leaves no slot a process or a leftover', async () => {
    const { backend, host, acts } = await setup('isolated', 3);
    await backend.createSession(spec('s1'));
    await backend.createSession(spec('s2'));
    await backend.stopSession('s2');
    // A process the third slot kept after a crash, with no session on it.
    const stray = host.spawnChild(1, 61003);
    acts.calls = [];
    expect(await backend.endAll(0)).toBe(1);
    expect(host.table.map((entry) => entry.pid)).not.toContain(stray);
    expect(host.table.filter((entry) => entry.uid >= 61001)).toEqual([]);
    for (const user of ['tale-slot-01', 'tale-slot-02', 'tale-slot-03']) {
      expect(acts.calls).toContain(`reclaim ${user}`);
    }
    expect((await backend.listSessions()).length).toBe(0);
  });

  it('ends a shared device’s sessions and nothing of the owner’s', async () => {
    const { backend, host } = await setup('shared');
    const account = process.getuid?.() ?? 1000;
    await backend.createSession(spec('s1'));
    const exec = host.spawnChild(host.table[0]?.pid ?? 0, account);
    const owner = host.spawnChild(1, account);
    expect(await backend.endAll(0)).toBe(1);
    const left = host.table.map((entry) => entry.pid);
    expect(left).not.toContain(exec);
    expect(left).toEqual([owner]);
  });
});

describe('RawSessionBackend stopping a shared session gracefully', () => {
  it('still kills an exec that outlives the SIGTERM once its runnerd is gone', async () => {
    const { backend, host } = await setup('shared');
    const account = process.getuid?.() ?? 1000;
    await backend.createSession(spec('s1'));
    const runnerd = host.table[0]?.pid ?? 0;
    const exec = host.spawnChild(runnerd, account);
    host.stubborn.add(exec);
    // A system that tells no tags (macOS), and a runnerd that ends on its
    // SIGTERM, leaving its exec to init.
    host.tags.clear();
    const signal = host.signal.bind(host);
    host.signal = (pid, name) => {
      const had = signal(pid, name);
      if (pid === runnerd) {
        for (const entry of host.table)
          if (entry.ppid === runnerd) entry.ppid = 1;
      }
      return had;
    };
    expect(await backend.stopSession('s1', 1_000, { graceMs: 200 })).toBe(true);
    expect(host.table.map((entry) => entry.pid)).not.toContain(exec);
    expect(host.signals).toContainEqual([exec, 'SIGKILL']);
  });
});

describe('RawSessionBackend laying out a session it resumes', () => {
  it('never follows a link the session left where a directory was', async () => {
    const { backend, root } = await setup('isolated');
    await backend.createSession(spec('s1'));
    await backend.stopSession('s1');
    const outside = join(root, 'someone-elses-home');
    await mkdir(outside);
    const home = join(root, 'sessions', 'ses-s1', '.runtime/home');
    await rm(home, { recursive: true, force: true });
    await symlink(outside, home);
    const tmp = join(root, 'sessions', 'ses-s1', '.runtime/tmp');
    await rm(tmp, { recursive: true, force: true });
    await symlink(outside, tmp);
    await writeFile(join(outside, 'keep.txt'), 'mine');
    await backend.createSession(spec('s1'));
    expect((await lstat(home)).isDirectory()).toBe(true);
    expect((await lstat(tmp)).isDirectory()).toBe(true);
    expect(existsSync(join(home, '.profile'))).toBe(true);
    // Nothing was written, cleared or handed over outside the session.
    expect(existsSync(join(outside, '.profile'))).toBe(false);
    expect(existsSync(join(outside, '.claude'))).toBe(false);
    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('mine');
  });

  it.each([
    ['within', 0],
    ['far over', 100 * 1024 ** 2],
  ])(
    'never follows a link the session left for its build results, %s their limit',
    async (_, kb) => {
      const { backend, host, root } = await setup('isolated');
      await backend.createSession(spec('s1'));
      const cache = host.launched[0]?.env.TURBO_CACHE_DIR ?? '';
      await backend.stopSession('s1');
      const outside = join(root, 'someone-elses-home');
      await mkdir(outside);
      await writeFile(join(outside, 'keep.txt'), 'mine');
      // In the place of the results, and of those another Node made.
      await rm(cache, { recursive: true, force: true });
      await symlink(outside, cache);
      await symlink(outside, `${cache}-older`);
      host.prints.du = `${kb}\t/results\n`;
      await backend.createSession(spec('s1'));
      expect((await lstat(cache)).isDirectory()).toBe(true);
      expect(existsSync(`${cache}-older`)).toBe(false);
      expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('mine');
    },
  );

  it('replaces a settings file the session turned into a link', async () => {
    const { backend, root } = await setup('shared');
    await backend.createSession(spec('s1'));
    await backend.stopSession('s1');
    const target = join(root, 'target.json');
    await writeFile(target, 'untouched');
    const settings = join(
      root,
      'sessions',
      'ses-s1',
      '.runtime/home/.claude/settings.json',
    );
    await rm(settings, { force: true });
    await symlink(target, settings);
    await backend.createSession(spec('s1'));
    expect((await lstat(settings)).isSymbolicLink()).toBe(false);
    expect(await readFile(target, 'utf8')).toBe('untouched');
  });
});
