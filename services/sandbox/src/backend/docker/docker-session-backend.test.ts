// Create-conflict reconcile predicates. The safety-critical invariant is that
// only a TERMINAL (exited/dead) container is ever reaped on a name conflict —
// reaping a running/created/paused container would kill a concurrent winner's
// healthy session on another spawner replica. These pin that so a refactor
// can't loosen it to "anything that isn't running".

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionRoutes } from '../../session/session-routes.ts';
import { TEST_SESSION_CONFIG } from '../../session/session-test-config.ts';
import {
  WorkspaceTrash,
  workspaceTrash,
} from '../../session/workspace-trash.ts';
import {
  DOCKER_CLI_CONCURRENCY,
  dockerCliLoad,
  runDocker,
} from '../../spawn-util.ts';
import type { SpawnerConfig } from '../../types.ts';
import { SessionIncarnationChangedError } from '../types.ts';
import { DockerBackend, dockerHealth } from './docker-backend.ts';
import {
  DockerSessionBackend,
  isDockerNameConflict,
  isReapableContainerStatus,
} from './docker-session-backend.ts';

describe('isDockerNameConflict', () => {
  test('matches the daemon name-collision message (the observed failure)', () => {
    const stderr =
      'docker: Error response from daemon: Conflict. The container name ' +
      '"/tale-sbx-ses-usr-abc" is already in use by container "f751…". You ' +
      'have to remove (or rename) that container to be able to reuse that name.';
    expect(isDockerNameConflict(stderr)).toBe(true);
  });

  test('matches "already in use" and "Conflict" case-insensitively', () => {
    expect(isDockerNameConflict('name is already in use')).toBe(true);
    expect(isDockerNameConflict('CONFLICT: nope')).toBe(true);
  });

  test('does not match unrelated docker errors', () => {
    expect(isDockerNameConflict('no such image: tale-sandbox:test')).toBe(
      false,
    );
    expect(isDockerNameConflict('Cannot connect to the Docker daemon')).toBe(
      false,
    );
    expect(isDockerNameConflict('')).toBe(false);
  });
});

describe('isReapableContainerStatus', () => {
  test('only terminal states (exited/dead) are reapable', () => {
    expect(isReapableContainerStatus('exited')).toBe(true);
    expect(isReapableContainerStatus('dead')).toBe(true);
    // tolerate the trailing newline docker inspect emits
    expect(isReapableContainerStatus('exited\n')).toBe(true);
  });

  test('a possibly-live peer is NEVER reapable', () => {
    for (const status of [
      'running',
      'created',
      'restarting',
      'paused',
      'removing',
    ]) {
      expect(isReapableContainerStatus(status)).toBe(false);
    }
  });

  test('an unknown/garbage status is not reapable', () => {
    expect(isReapableContainerStatus('')).toBe(false);
    expect(isReapableContainerStatus('wat')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The stop/destroy contract against a FAKE docker CLI. `DOCKER_BIN` points at a
// bash script that reads its behaviour from a control file beside it (Bun.spawn
// snapshots the environment at startup, so per-test env vars would not reach
// the child), so the backend's real code path (inspect → rm → judge) runs end
// to end without a daemon. spawn-util reads DOCKER_BIN lazily per invocation,
// so the override works post-import.
// ---------------------------------------------------------------------------

const FAKE_DOCKER = `#!/usr/bin/env bash
# Fake docker CLI for tests. Reads nine lines from ./mode next to this script:
#   line 1: 1 when the container exists, else 0
#   line 2: rm outcome — ok | removes (ok, and the container is gone after) |
#           nosuch | busy
#   line 3: comma-separated session ids \`docker ps\` lists (may be empty)
#   line 4: ps outcome — ok | fail (a daemon hiccup: non-zero exit + stderr)
#   line 5: the host source of the container's /agent mount (may be empty)
#   line 6: the session's Docker-in-container capability (may be empty)
#   line 7: mount inspect outcome — ok | fail
#   line 8: creation stamp observed by the running-state probe
#   line 9: the egress address label \`docker ps\` lists (may be empty)
#   line 10: the running-state probe's State.Running and State.OOMKilled,
#           as "running oomKilled" (default: "true false")
here="$(cd "$(dirname "$0")" && pwd)"
present="$(sed -n 1p "$here/mode")"
rm_mode="$(sed -n 2p "$here/mode")"
listed="$(sed -n 3p "$here/mode")"
ps_mode="$(sed -n 4p "$here/mode")"
dind="$(sed -n 6p "$here/mode")"
egress="$(sed -n 9p "$here/mode")"
cmd="$1"; shift
case "$cmd" in
  ps)
    if [ "$ps_mode" = "fail" ]; then
      echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" >&2
      exit 1
    fi
    IFS=',' read -ra ids <<< "$listed"
    for id in "\${ids[@]}"; do
      [ -n "$id" ] && printf '%s\torg_fake\tagent\t1700000000000\trunning\t\t%s\t%s\n' "$id" "$dind" "$egress"
    done
    exit 0 ;;
  inspect)
    printf '%s\\n' "$@" >> "$here/inspect-calls"
    fmt="$2"; name="$3"
    if [ "$present" = "1" ]; then
      case "$fmt" in
        *State.Running*tale.created*)
          read -r running oom <<< "$(sed -n 10p "$here/mode")"
          printf '%s\\t%s\\t%s\\n' "\${running:-true}" "$(sed -n 8p "$here/mode")" "\${oom:-false}" ;;
        *tale.created*) printf 'abcdef123456\\t1700000000000\\n' ;;
        *State.Running*) echo "true" ;;
        *State.Status*) echo "running" ;;
        *tale.docker*) printf 'abc123\\t%s\\t\\n' "$(cat "$here/docker-capability" 2>/dev/null || true)" ;;
        *Mounts*)
          if [ "$(sed -n 7p "$here/mode")" = "fail" ]; then
            echo "Cannot connect to the Docker daemon" >&2
            exit 1
          fi
          sed -n 5p "$here/mode" ;;
        *) echo "abc123" ;;
      esac
      exit 0
    fi
    echo "Error response from daemon: No such object: $name" >&2
    exit 1 ;;
  pull)
    sleep "$1"
    exit 0 ;;
  version)
    echo "29.0.0"
    exit 0 ;;
  stop)
    printf '%s\\n' "$@" > "$here/last-stop"
    if [ "$(cat "$here/stop-mode" 2>/dev/null)" = "fail" ]; then
      echo "Error response from daemon: cannot stop container: permission denied" >&2
      exit 1
    fi
    exit 0 ;;
  rm)
    printf '%s\\n' "$@" > "$here/last-rm"
    case "$rm_mode" in
      ok) exit 0 ;;
      removes)
        # Portable across BSD and GNU sed; do not acknowledge a failed update.
        sed '1s/.*/0/' "$here/mode" > "$here/mode.next" &&
          mv "$here/mode.next" "$here/mode"
        exit $? ;;
      nosuch)
        echo "Error response from daemon: No such container: $2" >&2
        exit 1 ;;
      busy)
        echo "Error response from daemon: cannot remove container: device or resource busy" >&2
        exit 1 ;;
      *) echo "fake docker: unexpected rm mode '$rm_mode'" >&2; exit 2 ;;
    esac ;;
  *)
    echo "fake docker: unhandled command $cmd" >&2
    exit 2 ;;
esac
`;

let fakeRoot = '';
let hostSessionRoot = '';
const ORIGINAL_DOCKER_BIN = process.env.DOCKER_BIN;

/** Point the fake docker at one scenario: does the container exist, and how
 * does `docker rm` answer. */
async function fakeDocker(scenario: {
  present: boolean;
  rm: 'ok' | 'removes' | 'nosuch' | 'busy';
  listed?: string[];
  ps?: 'ok' | 'fail';
  mount?: string;
  dind?: boolean;
  mountRead?: 'ok' | 'fail';
  createdStamp?: string;
  egress?: string;
  /** The container is stopped, and whether the OOM killer hit it. */
  exited?: { oomKilled: boolean };
}): Promise<void> {
  await writeFile(
    join(fakeRoot, 'mode'),
    `${scenario.present ? '1' : '0'}\n${scenario.rm}\n${(scenario.listed ?? []).join(',')}\n${scenario.ps ?? 'ok'}\n${scenario.mount ?? ''}\n${scenario.dind ?? ''}\n${scenario.mountRead ?? 'ok'}\n${scenario.createdStamp ?? '1700000000000'}\n${scenario.egress ?? ''}\n${scenario.exited ? `false ${scenario.exited.oomKilled}` : 'true false'}\n`,
  );
}

/** The rejection of a promise, or null when it resolved — bun:test's
 * `rejects` matchers type as void, which the await-thenable lint rejects. */
async function rejection(promise: Promise<unknown>): Promise<Error | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

beforeAll(async () => {
  fakeRoot = await mkdtemp(join(tmpdir(), 'tale-fake-docker-'));
  const bin = join(fakeRoot, 'docker');
  await writeFile(bin, FAKE_DOCKER);
  await chmod(bin, 0o755);
  hostSessionRoot = join(fakeRoot, 'sessions');
  await mkdir(hostSessionRoot, { recursive: true });
  process.env.DOCKER_BIN = bin;
});

afterAll(async () => {
  if (ORIGINAL_DOCKER_BIN === undefined) delete process.env.DOCKER_BIN;
  else process.env.DOCKER_BIN = ORIGINAL_DOCKER_BIN;
  await rm(fakeRoot, { recursive: true, force: true });
});

function backendConfig(): SpawnerConfig {
  return {
    backend: 'docker',
    instance: '',
    hub: null,
    deviceConfigPath: null,
    port: 8003,
    sandboxToken: 'test-token',
    runtimeImage: 'tale-sandbox-runtime:test',
    runtimeTier: 'runc',
    dockerInContainer: false,
    dockerBuildCache: false,
    buildkitdImage: 'tale-sandbox-buildkitd:test',
    buildkitdMirrorImage: 'registry:2',
    transparentEgress: false,
    k8s: {
      namespace: 'tale-sandbox',
      runtimeClassName: null,
      workspaceSizeLimit: '4Gi',
    },
    maxTimeoutMs: 300_000,
    hostSessionRoot,
    cacheVolumePrefix: { pip: 'pip', npm: 'npm', bun: 'bun' },
    egressNetwork: 'tale-sandbox-net',
    egressProxy: 'http://sandbox-egress:3128',
    stdoutMaxBytes: 5_242_880,
    stderrMaxBytes: 5_242_880,
    maxRequestBodyBytes: 262_144,
    session: TEST_SESSION_CONFIG,
  };
}

describe('Docker session observation incarnation', () => {
  test.each(['', ' ', 'unreadable'])(
    'stamp %j cannot be interpreted as a verified incarnation',
    async (createdStamp) => {
      await fakeDocker({ present: true, rm: 'busy', createdStamp });
      const backend = new DockerSessionBackend(backendConfig());
      expect(
        await rejection(backend.sessionExists('unknown', 0)),
      ).toBeInstanceOf(Error);
      expect(
        await rejection(backend.resolveEndpoint('unknown', 0)),
      ).toBeInstanceOf(Error);
      expect(await backend.sessionExists('unknown')).toBe(true);
    },
  );

  test.each([true, false])(
    'a stopped container the OOM killer hit (%p) is said so once, from the same inspect',
    async (oomKilled) => {
      await fakeDocker({ present: true, rm: 'busy', exited: { oomKilled } });
      await writeFile(join(fakeRoot, 'inspect-calls'), '');
      const backend = new DockerSessionBackend(backendConfig());
      expect(await backend.sessionExists('died', 1_700_000_000_000)).toBe(
        false,
      );
      // Another incarnation's question gets no answer meant for this one.
      expect(backend.takeOutOfMemory('died', 1_700_000_000_001)).toBe(false);
      await backend.sessionExists('died', 1_700_000_000_000);
      expect(backend.takeOutOfMemory('died', 1_700_000_000_000)).toBe(
        oomKilled,
      );
      expect(backend.takeOutOfMemory('died', 1_700_000_000_000)).toBe(false);
      const calls = await readFile(join(fakeRoot, 'inspect-calls'), 'utf8');
      expect(calls.match(/--format/g)).toHaveLength(2);
    },
  );

  test('checks running state and creation stamp in one inspect, preserving unscoped occupancy', async () => {
    await fakeDocker({ present: true, rm: 'busy' });
    await writeFile(join(fakeRoot, 'inspect-calls'), '');
    const backend = new DockerSessionBackend(backendConfig());
    expect(await backend.sessionExists('replaced', 1_700_000_000_001)).toBe(
      false,
    );
    expect(await backend.sessionExists('replaced', 1_700_000_000_000)).toBe(
      true,
    );
    expect(await backend.sessionExists('replaced')).toBe(true);
    const calls = await readFile(join(fakeRoot, 'inspect-calls'), 'utf8');
    expect(calls.match(/--format/g)).toHaveLength(3);
  });

  test('adoption cannot pair old metadata with a replacement Docker endpoint', async () => {
    await fakeDocker({ present: true, rm: 'busy' });
    const backend = new DockerSessionBackend(backendConfig());
    expect(
      await rejection(backend.resolveEndpoint('replaced', 1_700_000_000_001)),
    ).toBeInstanceOf(SessionIncarnationChangedError);
    expect(
      await backend.resolveEndpoint('replaced', 1_700_000_000_000),
    ).toContain(':8200');
    await fakeDocker({ present: false, rm: 'nosuch' });
    expect(
      await rejection(backend.resolveEndpoint('replaced', 1_700_000_000_000)),
    ).toBeInstanceOf(Error);
  });
});

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A session root of the test's own: its trash sees no other test's
 * destroys. */
async function freshRoot(): Promise<string> {
  return mkdtemp(join(fakeRoot, 'root-'));
}

function rootedConfig(root: string): SpawnerConfig {
  return { ...backendConfig(), hostSessionRoot: root };
}

/** A workspace of `dirs` × `files` small files, two levels down. Returns the
 * number of files. */
async function plantWorkspace(
  path: string,
  dirs: number,
  files: number,
): Promise<number> {
  for (let d = 0; d < dirs; d++) {
    const dir = join(path, `dir-${d}`, 'nested');
    await mkdir(dir, { recursive: true });
    await Promise.all(
      Array.from({ length: files }, (_, f) =>
        writeFile(join(dir, `file-${f}.txt`), `${d}/${f}`),
      ),
    );
  }
  return dirs * files;
}

async function countFiles(path: string): Promise<number> {
  return (await readdir(path, { recursive: true })).filter((entry) =>
    entry.endsWith('.txt'),
  ).length;
}

/** A trash whose deletions wait until the test lets them go, so the test
 * can look at what a destroy answered while the whole tree is still there. */
function heldTrash(root: string): {
  trash: WorkspaceTrash;
  release: () => void;
  removed: string[];
} {
  const gate = Promise.withResolvers<void>();
  const removed: string[] = [];
  const trash = new WorkspaceTrash(root, async (path) => {
    await gate.promise;
    await rm(path, { recursive: true, force: true });
    removed.push(path);
  });
  return { trash, release: () => gate.resolve(), removed };
}

/** Wait for what the background goes on to do, without starting a pass of
 * the test's own (which would empty the trash itself). The default fails
 * before bun's own 5 s test timeout, with this message. */
async function eventually(
  check: () => Promise<boolean>,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`still not so after ${timeoutMs} ms`);
    }
    await Bun.sleep(10);
  }
}

async function trashEntries(trash: WorkspaceTrash): Promise<string[]> {
  return (await readdir(trash.dir)).sort();
}

describe('short docker calls beside a burst', () => {
  test('the health probe and an identity check answer while long calls hold every shared slot', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const holders = Array.from({ length: DOCKER_CLI_CONCURRENCY }, () =>
      runDocker(['pull', '3'], { timeoutMs: 10_000 }),
    );
    expect(await new DockerBackend(backendConfig()).health()).toEqual({
      ok: true,
      detail: '29.0.0',
    });
    expect(
      await new DockerSessionBackend(backendConfig()).sessionExists('burst-1'),
    ).toBe(true);
    // Both answered while every shared slot was still held: neither waited
    // for one of the long calls to end.
    expect(dockerCliLoad()).toEqual({
      running: DOCKER_CLI_CONCURRENCY,
      waiting: 0,
    });
    await Promise.all(holders);
  }, 10_000);

  test('a health probe that found no docker CLI slot reads as transient', () => {
    const answer = {
      exitCode: 124,
      stdout: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    };
    expect(
      dockerHealth({
        ...answer,
        stderr: 'docker version: no docker CLI slot came free within 5000 ms',
        noSlot: true,
      }),
    ).toEqual({
      ok: false,
      error: 'docker version: no docker CLI slot came free within 5000 ms',
      transient: true,
    });
    // A daemon that answered (or timed out) is judged as before.
    expect(dockerHealth({ ...answer, stderr: 'Cannot connect' })).toEqual({
      ok: false,
      error: 'Cannot connect',
    });
  });
});

describe('DockerSessionBackend stop/destroy honour the rm result', () => {
  test('pressure stops the observed immutable container and preserves its workspace', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const workspace = join(hostSessionRoot, 'ses-pressure');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'keep.txt'), 'user data');
    const backend = new DockerSessionBackend(backendConfig());
    expect(await backend.stopSession('pressure', 1_700_000_000_000)).toBe(true);
    expect(await readFile(join(fakeRoot, 'last-rm'), 'utf8')).toContain(
      'abcdef123456',
    );
    expect(await readFile(join(fakeRoot, 'last-rm'), 'utf8')).not.toContain(
      'tale-sbx-ses-pressure',
    );
    expect(await readFile(join(workspace, 'keep.txt'), 'utf8')).toBe(
      'user data',
    );
  });

  test('an idle stop retry cannot remove a newer incarnation with the same name', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    await writeFile(join(fakeRoot, 'last-rm'), 'untouched');
    const backend = new DockerSessionBackend(backendConfig());
    const error = await rejection(
      backend.stopSession('replacement', 1_600_000_000_000),
    );
    expect(error?.message).toContain('incarnation changed');
    expect(await readFile(join(fakeRoot, 'last-rm'), 'utf8')).toBe('untouched');
  });

  test('stopSession THROWS when docker rm fails on a present container (never a silent orphan)', async () => {
    await fakeDocker({ present: true, rm: 'busy' });
    const backend = new DockerSessionBackend(backendConfig());
    // The reaper's contract: a throw keeps the registry entry for a retry; a
    // resolved "existed" would have dropped it while the container ran on.
    const err = await rejection(backend.stopSession('rm-busy'));
    expect(err?.message).toMatch(
      /docker rm tale-sbx-ses-rm-busy failed \(exit 1\)/,
    );
  });

  test('stopSession resolves true when rm succeeds on a present container', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const backend = new DockerSessionBackend(backendConfig());
    expect(await backend.stopSession('rm-ok')).toBe(true);
  });

  test('a stop with a grace asks the container to stop before it is removed; one without kills at once', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    await rm(join(fakeRoot, 'last-stop'), { force: true });
    const backend = new DockerSessionBackend(backendConfig());
    expect(await backend.stopSession('graceful', 1_700_000_000_000)).toBe(true);
    expect(await exists(join(fakeRoot, 'last-stop'))).toBe(false);
    expect(
      await backend.stopSession('graceful', 1_700_000_000_000, {
        graceMs: 20_000,
      }),
    ).toBe(true);
    // The grace goes to the same fenced container id the removal takes.
    expect(
      (await readFile(join(fakeRoot, 'last-stop'), 'utf8')).split('\n'),
    ).toEqual(['-t', '20', 'abcdef123456', '']);
    expect(await readFile(join(fakeRoot, 'last-rm'), 'utf8')).toBe(
      '--force\nabcdef123456\n',
    );
  });

  test('a graceful stop the daemon refuses still removes the container', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    await writeFile(join(fakeRoot, 'stop-mode'), 'fail');
    await writeFile(join(fakeRoot, 'last-rm'), 'untouched');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const backend = new DockerSessionBackend(backendConfig());
      expect(
        await backend.stopSession('stop-refused', undefined, {
          graceMs: 5_000,
        }),
      ).toBe(true);
      expect(await readFile(join(fakeRoot, 'last-rm'), 'utf8')).toBe(
        '--force\ntale-sbx-ses-stop-refused\n',
      );
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'graceful stop of tale-sbx-ses-stop-refused failed',
      );
    } finally {
      warn.mockRestore();
      await rm(join(fakeRoot, 'stop-mode'), { force: true });
    }
  });

  test('nothing to stop gracefully when the container is already gone', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    await rm(join(fakeRoot, 'last-stop'), { force: true });
    const backend = new DockerSessionBackend(backendConfig());
    expect(
      await backend.stopSession('stop-gone', undefined, { graceMs: 5_000 }),
    ).toBe(false);
    expect(await exists(join(fakeRoot, 'last-stop'))).toBe(false);
  });

  test('a failed removal of the inner image volume is reported, never silent', async () => {
    // The fake CLI answers `volume rm` with a non-zero exit.
    await fakeDocker({ present: true, rm: 'ok' });
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const backend = new DockerSessionBackend({
        ...backendConfig(),
        dockerInContainer: true,
      });
      expect(await backend.stopSession('dind-volume-kept')).toBe(true);
    } finally {
      console.warn = warn;
    }
    expect(
      warnings.some((line) =>
        line.includes(
          'dind volume rm tale-dind-dind-volume-kept failed (exit 2)',
        ),
      ),
    ).toBe(true);
  });

  test.each(['true', 'legacy-mount'])(
    'stopping an adopted DinD session cleans its store after Docker is disabled (%s)',
    async (capability) => {
      await fakeDocker({ present: true, rm: 'ok' });
      await writeFile(
        join(fakeRoot, 'docker-capability'),
        capability === 'legacy-mount' ? '\ttrue' : 'true',
      );
      const warn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      };
      try {
        expect(
          await new DockerSessionBackend(backendConfig()).stopSession(
            'old-dind',
          ),
        ).toBe(true);
        expect(
          warnings.some((line) =>
            line.includes('dind volume rm tale-dind-old-dind'),
          ),
        ).toBe(true);
      } finally {
        console.warn = warn;
        await rm(join(fakeRoot, 'docker-capability'));
      }
    },
  );

  test.each(['true', 'legacy-mount'])(
    'destroying an adopted DinD session reclaims every workspace copy after Docker is disabled (%s)',
    async (capability) => {
      const root = await freshRoot();
      const workspace = join(root, 'ses-adopted-dind');
      const legacy = join(root, 'blue', 'ses-adopted-dind');
      const mounted = join(await freshRoot(), 'ses-adopted-dind');
      for (const path of [workspace, legacy, mounted]) {
        await plantWorkspace(path, 1, 2);
      }
      await mkdir(join(root, '.owners'));
      const owner = join(root, '.owners', 'adopted-dind.org');
      await writeFile(owner, 'org_adopted\n');
      await fakeDocker({ present: true, rm: 'removes', mount: mounted });
      await writeFile(
        join(fakeRoot, 'docker-capability'),
        capability === 'legacy-mount' ? '\ttrue' : 'true',
      );
      const trash = new WorkspaceTrash(root);
      const backend = new DockerSessionBackend(rootedConfig(root), trash);
      await backend.setPinned('adopted-dind', true);
      const warnings: string[] = [];
      const warn = spyOn(console, 'warn').mockImplementation(
        (...args: unknown[]) => {
          warnings.push(args.map(String).join(' '));
        },
      );
      try {
        expect(await backend.destroySession('adopted-dind')).toBe(true);
        // The fake daemon refuses volume commands, making the attempted
        // store cleanup observable even though the current config is off.
        expect(
          warnings.some((line) =>
            line.includes('dind volume rm tale-dind-adopted-dind'),
          ),
        ).toBe(true);
        for (const path of [workspace, legacy, mounted]) {
          expect(await exists(path)).toBe(false);
        }
        expect(await exists(owner)).toBe(false);
        expect(await exists(join(root, '.pins', 'adopted-dind.pinned'))).toBe(
          false,
        );
      } finally {
        warn.mockRestore();
        await rm(join(fakeRoot, 'docker-capability'));
        await trash.empty();
      }
    },
  );

  test('stopSession is idempotent: an already-gone container resolves false without throwing', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const backend = new DockerSessionBackend(backendConfig());
    expect(await backend.stopSession('rm-gone')).toBe(false);
  });

  test("destroySession answers true for a stopped session's workspace alone", async () => {
    // What the workspace cleanup deletes: the reaper removed the container
    // long ago and kept the data, so the workspace IS the session — its
    // deletion must not read as "nothing existed".
    await fakeDocker({ present: false, rm: 'nosuch' });
    const workspace = join(hostSessionRoot, 'ses-destroy-stopped');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'left.txt'), 'what the last run left');
    const owner = join(hostSessionRoot, '.owners', 'destroy-stopped.org');
    await mkdir(join(hostSessionRoot, '.owners'), { recursive: true });
    await writeFile(owner, 'org_stopped\n');
    const backend = new DockerSessionBackend(backendConfig());
    expect(await backend.destroySession('destroy-stopped')).toBe(true);
    expect(await exists(workspace)).toBe(false);
    // The record of whose it was goes with it.
    expect(await exists(owner)).toBe(false);
    // Nothing left under the id: idempotent, and now truly nothing existed.
    expect(await backend.destroySession('destroy-stopped')).toBe(false);
  });

  test('destroys every flat and legacy copy before removing the owner marker', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const workspace = join(root, 'ses-duplicated');
    const legacy = join(root, 'blue', 'ses-duplicated');
    const older = join(root, 'green', 'ses-duplicated');
    const unrelated = join(root, 'ses-other', 'ses-duplicated');
    for (const path of [workspace, legacy, older, unrelated]) {
      await plantWorkspace(path, 1, 2);
    }
    await mkdir(join(root, '.owners'));
    const owner = join(root, '.owners', 'duplicated.org');
    await writeFile(owner, 'org_duplicates\n');
    const held = heldTrash(root);
    const backend = new DockerSessionBackend(rootedConfig(root), held.trash);

    try {
      expect(await backend.destroySession('duplicated')).toBe(true);
      expect(await backend.hasWorkspace('duplicated')).toBe(false);
      for (const path of [workspace, legacy, older]) {
        expect(await exists(path)).toBe(false);
      }
      expect(await exists(owner)).toBe(false);
      expect(await countFiles(unrelated)).toBe(2);
      expect(await trashEntries(held.trash)).toHaveLength(3);
    } finally {
      held.release();
      await held.trash.empty();
    }
  });

  test('keeps ownership after a partial destroy so the remaining copy can be retried', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const workspace = join(root, 'ses-partial');
    const legacy = join(root, 'blue', 'ses-partial');
    await plantWorkspace(workspace, 1, 2);
    await plantWorkspace(legacy, 1, 2);
    await mkdir(join(root, '.owners'));
    const owner = join(root, '.owners', 'partial.org');
    await writeFile(owner, 'org_partial\n');
    const trash = new WorkspaceTrash(root);
    let attempted = 0;
    const discard = spyOn(trash, 'discard').mockImplementation(async (path) => {
      attempted += 1;
      if (attempted === 2) throw new Error('EACCES: workspace is read-only');
      await WorkspaceTrash.prototype.discard.call(trash, path);
    });
    const backend = new DockerSessionBackend(rootedConfig(root), trash);
    try {
      const err = await rejection(backend.destroySession('partial'));
      expect(err?.message).toContain('could not be deleted');
      expect(await exists(owner)).toBe(true);
      expect(await backend.hasWorkspace('partial')).toBe(true);
    } finally {
      discard.mockRestore();
    }
    expect(await backend.destroySession('partial')).toBe(true);
    expect(await backend.hasWorkspace('partial')).toBe(false);
    expect(await exists(owner)).toBe(false);
    await trash.empty();
  });

  test('an unreadable legacy root defers the destroy and retains ownership', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const workspace = join(root, 'ses-unreadable');
    const legacyRoot = join(root, 'blue');
    await plantWorkspace(workspace, 1, 2);
    await plantWorkspace(join(legacyRoot, 'ses-unreadable'), 1, 2);
    await mkdir(join(root, '.owners'));
    const owner = join(root, '.owners', 'unreadable.org');
    await writeFile(owner, 'org_unreadable\n');
    await chmod(legacyRoot, 0o000);
    try {
      const backend = new DockerSessionBackend(rootedConfig(root));
      const err = await rejection(backend.destroySession('unreadable'));
      expect(err?.message).toContain('workspace inventory: cannot read');
      expect(await exists(workspace)).toBe(true);
      expect(await exists(owner)).toBe(true);
    } finally {
      await chmod(legacyRoot, 0o755);
    }
  });

  test('an unknown container mount leaves even an existing flat workspace intact', async () => {
    await fakeDocker({ present: true, rm: 'removes', mountRead: 'fail' });
    const root = await freshRoot();
    const workspace = join(root, 'ses-unknown-mount');
    await plantWorkspace(workspace, 1, 2);
    await mkdir(join(root, '.owners'));
    const owner = join(root, '.owners', 'unknown-mount.org');
    await writeFile(owner, 'org_unknown\n');
    const backend = new DockerSessionBackend(rootedConfig(root));
    const err = await rejection(backend.destroySession('unknown-mount'));
    expect(err?.message).toContain('cannot read session unknown-mount');
    expect(await exists(workspace)).toBe(true);
    expect(await exists(owner)).toBe(true);
    expect(await backend.sessionExists('unknown-mount')).toBe(true);
  });

  test('destroySession THROWS on a failed rm and leaves the workspace intact', async () => {
    await fakeDocker({ present: true, rm: 'busy' });
    const workspace = join(hostSessionRoot, 'ses-destroy-busy');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'keep.txt'), 'user data');
    const owner = join(hostSessionRoot, '.owners', 'destroy-busy.org');
    await mkdir(join(hostSessionRoot, '.owners'), { recursive: true });
    await writeFile(owner, 'org_busy\n');
    const backend = new DockerSessionBackend(backendConfig());
    const err = await rejection(backend.destroySession('destroy-busy'));
    expect(err?.message).toMatch(/docker rm tale-sbx-ses-destroy-busy failed/);
    // A container that may still be running keeps its bind-mounted data, and
    // the workspace still names its organization.
    expect(await exists(join(workspace, 'keep.txt'))).toBe(true);
    expect(await exists(owner)).toBe(true);
  });

  test('destroySession THROWS when the workspace can be neither moved aside nor deleted (never a laundered destroyed:true)', async () => {
    // The container half is already gone (idempotent); the data half fails:
    // the trash cannot take the dir (a read-only trash stands in for another
    // filesystem or a full disk), and deleting it in place hits EACCES on a
    // read-only parent. Before the fix this was warn + resolve, so the route
    // answered destroyed:true while the user's data lived on.
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const trash = new WorkspaceTrash(root);
    const workspace = join(root, 'ses-destroy-eacces');
    await mkdir(join(workspace, 'sub'), { recursive: true });
    await writeFile(join(workspace, 'sub', 'keep.txt'), 'user data');
    await mkdir(trash.dir, { mode: 0o555 });
    await chmod(join(workspace, 'sub'), 0o555);
    try {
      const backend = new DockerSessionBackend(rootedConfig(root), trash);
      const err = await rejection(backend.destroySession('destroy-eacces'));
      expect(err?.message).toMatch(
        /destroy destroy-eacces: container removed but workspace .* could not be deleted/,
      );
      expect(await exists(join(workspace, 'sub', 'keep.txt'))).toBe(true);
      expect(await trashEntries(trash)).toEqual([]);
    } finally {
      await chmod(join(workspace, 'sub'), 0o755);
      await chmod(trash.dir, 0o755);
    }
  });
});

// The platform gives a destroy 30 s, and deleting a workspace of tens of GB in
// over a million files on network block storage takes far longer: the destroy
// timed out, the platform kept its row while the spawner deleted on. So a
// destroy only renames the workspace into the session root's trash and
// answers; the trash is emptied in the background, and at the next start for
// whatever a restart cut short.
describe('DockerSessionBackend.destroySession hands the workspace to the trash', () => {
  test('answers before a large workspace is deleted, and the deletion follows in the background', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const held = heldTrash(root);
    const workspace = join(root, 'ses-large');
    const planted = await plantWorkspace(workspace, 40, 50);
    const backend = new DockerSessionBackend(rootedConfig(root), held.trash);
    const routes = new SessionRoutes(rootedConfig(root), backend);

    // `DELETE /v1/sessions/large`. The deletion is held, so a destroy that
    // waited for it could not answer at all.
    const answered = await Promise.race([
      routes.handleDestroy('large'),
      Bun.sleep(2_000).then(() => null),
    ]);
    expect(answered?.status).toBe(200);
    // Out of use, not yet deleted — and the answer says which.
    expect(await answered?.json()).toEqual({
      destroyed: true,
      busy: false,
      deletion: 'pending',
    });
    // Gone under its name, every file still on disk in the trash.
    expect(await exists(workspace)).toBe(false);
    const entries = await trashEntries(held.trash);
    expect(entries).toHaveLength(1);
    const entry = join(held.trash.dir, entries[0] ?? '');
    expect(entries[0]).toMatch(/^ses-large\./);
    expect(await countFiles(entry)).toBe(planted);

    held.release();
    await eventually(async () => !(await exists(entry)), 20_000);
    expect(held.removed).toEqual([entry]);
    expect(await trashEntries(held.trash)).toEqual([]);
  }, 30_000);

  test('a second destroy finds nothing left to do, while the first one is still being deleted and after', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const held = heldTrash(root);
    await plantWorkspace(join(root, 'ses-twice'), 2, 5);
    await mkdir(join(root, '.owners'));
    await writeFile(join(root, '.owners', 'twice.org'), 'org_twice\n');
    const backend = new DockerSessionBackend(rootedConfig(root), held.trash);
    await backend.setPinned('twice', true);

    expect(await backend.destroySession('twice')).toBe(true);
    const entries = await trashEntries(held.trash);
    expect(entries).toHaveLength(1);
    // The retry after a lost answer: nothing is under the id any more, and the
    // deletion under way is neither repeated nor disturbed.
    expect(await backend.destroySession('twice')).toBe(false);
    expect(await trashEntries(held.trash)).toEqual(entries);
    // Its pin and the record of whose it was went with the first destroy.
    expect(await exists(join(root, '.pins', 'twice.pinned'))).toBe(false);
    expect(await exists(join(root, '.owners', 'twice.org'))).toBe(false);

    held.release();
    await eventually(async () => (await trashEntries(held.trash)).length === 0);
    expect(held.removed).toHaveLength(1);
    expect(await backend.destroySession('twice')).toBe(false);
    expect(await trashEntries(held.trash)).toEqual([]);
  });

  test('the id is free at once: a new workspace under it is a fresh create, and destroying it too keeps the two apart', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const held = heldTrash(root);
    const workspace = join(root, 'ses-reborn');
    await mkdir(workspace);
    await writeFile(join(workspace, 'old.txt'), 'the destroyed session');
    const backend = new DockerSessionBackend(rootedConfig(root), held.trash);

    expect(await backend.destroySession('reborn')).toBe(true);
    // Nothing of the old workspace is under the name: the next create of the
    // id lays out a fresh one instead of resuming onto data being deleted.
    expect(await backend.hasWorkspace('reborn')).toBe(false);
    await mkdir(workspace);
    await writeFile(join(workspace, 'fresh.txt'), 'the new session');

    // Destroying the new session while the old one is still being deleted.
    expect(await backend.destroySession('reborn')).toBe(true);
    const entries = await trashEntries(held.trash);
    expect(entries).toHaveLength(2);
    const trees = await Promise.all(
      entries.map((entry) => readdir(join(held.trash.dir, entry))),
    );
    expect(trees.flat().sort()).toEqual(['fresh.txt', 'old.txt']);

    held.release();
    await eventually(async () => (await trashEntries(held.trash)).length === 0);
  });

  test('deleting the old workspace never touches a new one under the same id', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const held = heldTrash(root);
    const workspace = join(root, 'ses-kept');
    await plantWorkspace(workspace, 3, 10);
    const backend = new DockerSessionBackend(rootedConfig(root), held.trash);

    expect(await backend.destroySession('kept')).toBe(true);
    await mkdir(workspace);
    await writeFile(join(workspace, 'fresh.txt'), 'the new session');
    held.release();
    await eventually(async () => (await trashEntries(held.trash)).length === 0);

    expect(await readdir(workspace)).toEqual(['fresh.txt']);
    expect(await backend.hasWorkspace('kept')).toBe(true);
  });

  test('a destroy that awaits its deletion answers done once the bytes are gone', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const trash = new WorkspaceTrash(root);
    await plantWorkspace(join(root, 'ses-awaited'), 2, 5);
    const backend = new DockerSessionBackend(rootedConfig(root), trash);
    const routes = new SessionRoutes(rootedConfig(root), backend);

    const res = await routes.handleDestroy('awaited', { awaitDeletion: true });
    expect(await res.json()).toEqual({
      destroyed: true,
      busy: false,
      deletion: 'done',
    });
    expect(await trashEntries(trash)).toEqual([]);
  });

  test('a destroy awaiting its deletion holds nothing else of the id: the next request under it goes ahead', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const held = heldTrash(root);
    await plantWorkspace(join(root, 'ses-free'), 1, 2);
    const backend = new DockerSessionBackend(rootedConfig(root), held.trash);
    const routes = new SessionRoutes(rootedConfig(root), backend);

    const awaiting = routes.handleDestroy('free', { awaitDeletion: true });
    await eventually(
      async () => (await readdir(held.trash.dir).catch(() => [])).length === 1,
    );
    // The id is free once the workspace is out of use: what comes next under
    // it (a fresh session's create, another destroy) never queues behind the
    // bytes still being deleted.
    const next = await Promise.race([
      routes.handleDestroy('free'),
      Bun.sleep(2_000).then(() => null),
    ]);
    expect(await next?.json()).toEqual({
      destroyed: false,
      busy: false,
      deletion: 'pending',
    });
    held.release();
    expect(await (await awaiting).json()).toEqual({
      destroyed: true,
      busy: false,
      deletion: 'done',
    });
  });

  test('a deletion that keeps failing answers failed, keeps the bytes, and a later destroy has it tried again', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    let failing = true;
    let attempts = 0;
    const trash = new WorkspaceTrash(root, async (path) => {
      attempts += 1;
      if (failing) throw new Error('EIO: i/o error, rmdir');
      await rm(path, { recursive: true, force: true });
    });
    const planted = await plantWorkspace(join(root, 'ses-eio'), 2, 5);
    const backend = new DockerSessionBackend(rootedConfig(root), trash);
    const routes = new SessionRoutes(rootedConfig(root), backend);

    const first = await routes.handleDestroy('eio', { awaitDeletion: true });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      destroyed: true,
      busy: false,
      deletion: 'failed',
    });
    const [entry = ''] = await trashEntries(trash);
    expect(await countFiles(join(trash.dir, entry))).toBe(planted);

    // An erasure's Retry: nothing is under the id, and the stuck deletion is
    // tried again rather than read as nothing to do.
    const tried = attempts;
    const retry = await routes.handleDestroy('eio', { awaitDeletion: true });
    expect(await retry.json()).toEqual({
      destroyed: false,
      busy: false,
      deletion: 'failed',
    });
    expect(attempts).toBeGreaterThan(tried);

    failing = false;
    const recovered = await routes.handleDestroy('eio', {
      awaitDeletion: true,
    });
    expect(await recovered.json()).toEqual({
      destroyed: false,
      busy: false,
      deletion: 'done',
    });
    expect(await trashEntries(trash)).toEqual([]);
  });

  test('after a restart, a destroy that awaits the deletion finishes what the last process left, and a fresh workspace under the id never counts', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    // What a crash left: the destroyed workspace of `restarted` in the trash,
    // and a fresh workspace a later session laid out under the same id.
    await plantWorkspace(
      join(root, '.trash', `ses-restarted.${randomUUID()}`),
      2,
      5,
    );
    await mkdir(join(root, 'ses-restarted'));
    await writeFile(
      join(root, 'ses-restarted', 'fresh.txt'),
      'the new session',
    );
    const held = heldTrash(root);
    const backend = new DockerSessionBackend(rootedConfig(root), held.trash);

    // Never `done` while those bytes are on disk, whatever the new process
    // remembers.
    expect(await backend.workspaceDeletion('restarted')).toBe('pending');
    expect(await backend.workspaceDeletion('restarted', 100)).toBe('pending');
    held.release();
    expect(await backend.workspaceDeletion('restarted', 4_000)).toBe('done');
    expect(await readdir(join(root, 'ses-restarted'))).toEqual(['fresh.txt']);
  });

  test('a workspace the trash cannot take is deleted in place before the answer', async () => {
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const trash = new WorkspaceTrash(root);
    const workspace = join(root, 'ses-in-place');
    await plantWorkspace(workspace, 2, 5);
    // A read-only trash stands in for one on another filesystem, or a disk
    // too full for another directory entry.
    await mkdir(trash.dir, { mode: 0o555 });
    try {
      const backend = new DockerSessionBackend(rootedConfig(root), trash);
      expect(await backend.destroySession('in-place')).toBe(true);
      expect(await exists(workspace)).toBe(false);
      expect(await trashEntries(trash)).toEqual([]);
    } finally {
      await chmod(trash.dir, 0o755);
    }
  });

  test('the next start empties what a restart or crash left in the trash, and nothing beside it', async () => {
    // `docker ps` lists nothing: the boot sweep has no container to reap.
    await fakeDocker({ present: false, rm: 'nosuch' });
    const root = await freshRoot();
    const trashDir = join(root, '.trash');
    // A deletion cut short halfway, and one that never started.
    await plantWorkspace(join(trashDir, `ses-cut.${randomUUID()}`), 5, 20);
    await plantWorkspace(join(trashDir, `ses-queued.${randomUUID()}`), 1, 3);
    // What the start must keep: a stopped session's workspace and the
    // bookkeeping beside it.
    await plantWorkspace(join(root, 'ses-stopped'), 1, 3);
    await mkdir(join(root, '.pins'));
    await writeFile(join(root, '.pins', 'stopped.pinned'), '1\n');

    const host = new DockerBackend(rootedConfig(root), {
      fence: async () => {},
    });
    await host.init();
    try {
      // Nothing here starts a pass: the boot did.
      await eventually(async () => (await readdir(trashDir)).length === 0);
      expect(await countFiles(join(root, 'ses-stopped'))).toBe(3);
      expect(await exists(join(root, '.pins', 'stopped.pinned'))).toBe(true);
      // A destroy after the start hands its workspace to that same trash.
      const backend = new DockerSessionBackend(rootedConfig(root));
      expect(await backend.destroySession('stopped')).toBe(true);
      expect(await exists(join(root, 'ses-stopped'))).toBe(false);
      await workspaceTrash(root).empty();
      expect(await readdir(trashDir)).toEqual([]);
    } finally {
      await host.shutdown();
    }
  });
});

describe('DockerSessionBackend.destroySession after the session root moved', () => {
  test('a flat copy never masks the workspace still mounted from a previous root', async () => {
    const root = await freshRoot();
    const flat = join(root, 'ses-moved-twice');
    const oldRoot = await freshRoot();
    const mounted = join(oldRoot, 'ses-moved-twice');
    await plantWorkspace(flat, 1, 2);
    await plantWorkspace(mounted, 1, 3);
    await fakeDocker({ present: true, rm: 'removes', mount: mounted });
    const trash = new WorkspaceTrash(root);
    const backend = new DockerSessionBackend(rootedConfig(root), trash);
    expect(await backend.destroySession('moved-twice')).toBe(true);
    expect(await exists(flat)).toBe(false);
    expect(await exists(mounted)).toBe(false);
    await trash.empty();
  });

  test('deletes the workspace a live session still mounts from the old root', async () => {
    const oldRoot = await freshRoot();
    const mounted = join(oldRoot, 'ses-moved-root');
    expect(await plantWorkspace(mounted, 2, 3)).toBe(6);
    // The new root holds no colour directory.
    await fakeDocker({ present: true, rm: 'removes', mount: mounted });
    const backend = new DockerSessionBackend(rootedConfig(await freshRoot()));
    expect(await backend.destroySession('moved-root')).toBe(true);
    expect(await exists(mounted)).toBe(false);
  });
});

describe('DockerSessionBackend.listSessions', () => {
  test.each([true, false, undefined])(
    'reads the recorded Docker capability (%p)',
    async (dind) => {
      await fakeDocker({
        present: true,
        rm: 'ok',
        listed: ['capability'],
        dind,
      });
      const backend = new DockerSessionBackend({
        ...backendConfig(),
        dockerInContainer: true,
      });
      expect((await backend.listSessions())[0]?.docker).toBe(dind);
    },
  );

  test.each([
    ['172.30.0.3', '172.30.0.3'],
    ['', undefined],
    ['sandbox-egress', undefined],
  ])(
    'reads the egress address the session pinned from its label (%p)',
    async (label, expected) => {
      await fakeDocker({
        present: true,
        rm: 'ok',
        listed: ['egress'],
        egress: label,
      });
      const backend = new DockerSessionBackend(backendConfig());
      expect((await backend.listSessions())[0]?.egressAddress).toBe(expected);
    },
  );

  test('THROWS on a failed `docker ps` instead of reporting "no sessions"', async () => {
    // A daemon blip laundered into [] would leave every running session
    // unregistered (unroutable, never reaped) until the next successful list.
    await fakeDocker({ present: true, rm: 'ok', listed: ['a'], ps: 'fail' });
    const backend = new DockerSessionBackend(backendConfig());
    const err = await rejection(backend.listSessions());
    expect(err?.message).toMatch(/docker ps \(sessions\) failed \(exit 1\)/);
    expect(err?.message).toMatch(/Cannot connect to the Docker daemon/);
  });
});

describe('DockerSessionBackend durable pin (survives a spawner restart)', () => {
  test('setPinned records a marker under the host session root that listSessions reports back', async () => {
    await fakeDocker({ present: true, rm: 'ok', listed: ['pin-a', 'pin-b'] });
    const backend = new DockerSessionBackend(backendConfig());
    await backend.setPinned('pin-a', true);
    // Outside the workspace: the agent cannot pin itself from inside /agent.
    expect(await exists(join(hostSessionRoot, '.pins', 'pin-a.pinned'))).toBe(
      true,
    );
    expect(await exists(join(hostSessionRoot, 'ses-pin-a'))).toBe(false);

    // What a freshly restarted spawner would re-adopt.
    const listed = await backend.listSessions();
    expect(listed.find((s) => s.sessionId === 'pin-a')?.pinned).toBe(true);
    expect(listed.find((s) => s.sessionId === 'pin-b')?.pinned).toBe(false);

    await backend.setPinned('pin-a', false);
    expect(await exists(join(hostSessionRoot, '.pins', 'pin-a.pinned'))).toBe(
      false,
    );
  });

  test('a pin change refuses a replacement incarnation and preserves its marker', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const backend = new DockerSessionBackend(backendConfig());
    await backend.setPinned('pin-fenced', true, 1_700_000_000_000);
    const error = await rejection(
      backend.setPinned('pin-fenced', false, 1_699_999_999_999),
    );
    expect(error?.message).toContain('container creation stamp moved');
    expect(
      await exists(join(hostSessionRoot, '.pins', 'pin-fenced.pinned')),
    ).toBe(true);
    await backend.setPinned('pin-fenced', false, 1_700_000_000_000);
  });

  test('unpin rejects when durable removal fails', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const marker = join(hostSessionRoot, '.pins', 'pin-directory.pinned');
    await mkdir(marker, { recursive: true });
    const error = await rejection(
      new DockerSessionBackend(backendConfig()).setPinned(
        'pin-directory',
        false,
      ),
    );
    expect(error).not.toBeNull();
    expect(await exists(marker)).toBe(true);
    await rm(marker, { recursive: true });
  });

  test('stop and destroy clear the pin — a later incarnation starts unpinned', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const backend = new DockerSessionBackend(backendConfig());
    await backend.setPinned('pin-stop', true);
    await backend.stopSession('pin-stop');
    expect(
      await exists(join(hostSessionRoot, '.pins', 'pin-stop.pinned')),
    ).toBe(false);

    await backend.setPinned('pin-destroy', true);
    // destroySession confirms the container is gone via inspect State.Running.
    await fakeDocker({ present: false, rm: 'nosuch' });
    await backend.destroySession('pin-destroy');
    expect(
      await exists(join(hostSessionRoot, '.pins', 'pin-destroy.pinned')),
    ).toBe(false);
  });
});

describe('a stop retires the exec temp', () => {
  /** A workspace with exec temp (a replay spool, pip staging) beside the
   * session's own files. */
  async function workspaceWithTemp(root: string, id: string): Promise<string> {
    const workspace = join(root, `ses-${id}`);
    await mkdir(join(workspace, '.runtime', 'tmp', 'pip-staging'), {
      recursive: true,
    });
    await writeFile(
      join(workspace, '.runtime', 'tmp', 'runnerd-spool'),
      'replay',
    );
    await mkdir(join(workspace, '.runtime', 'home'), { recursive: true });
    await writeFile(join(workspace, '.runtime', 'home', '.gitconfig'), 'kept');
    await writeFile(join(workspace, 'keep.txt'), 'user data');
    return workspace;
  }

  test('once the container is gone, the temp goes to the trash and the rest of the workspace stays', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const root = await freshRoot();
    const workspace = await workspaceWithTemp(root, 'tmp-stop');
    const gate = Promise.withResolvers<void>();
    const trash = new WorkspaceTrash(root, async (path) => {
      await gate.promise;
      await rm(path, { recursive: true, force: true });
    });
    const backend = new DockerSessionBackend(rootedConfig(root), trash);
    expect(await backend.stopSession('tmp-stop', 1_700_000_000_000)).toBe(true);
    // The next start has nothing to delete before runnerd comes up.
    expect(await exists(join(workspace, '.runtime', 'tmp'))).toBe(false);
    expect(await readFile(join(workspace, 'keep.txt'), 'utf8')).toBe(
      'user data',
    );
    expect(
      await readFile(join(workspace, '.runtime', 'home', '.gitconfig'), 'utf8'),
    ).toBe('kept');
    const entries = await readdir(trash.dir);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^ses-tmp-stop\.tmp\./);
    gate.resolve();
    await trash.empty();
    expect(await readdir(trash.dir)).toEqual([]);
  });

  test('a stop that could not remove the container leaves the temp where it is', async () => {
    await fakeDocker({ present: true, rm: 'busy' });
    const root = await freshRoot();
    const workspace = await workspaceWithTemp(root, 'tmp-busy');
    const backend = new DockerSessionBackend(rootedConfig(root));
    expect(await rejection(backend.stopSession('tmp-busy'))).toBeInstanceOf(
      Error,
    );
    expect(
      await readFile(
        join(workspace, '.runtime', 'tmp', 'runnerd-spool'),
        'utf8',
      ),
    ).toBe('replay');
  });

  test('a planted symbolic link is never followed: what it points to stays, and so does the link', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const root = await freshRoot();
    // Another session's workspace, which a link in this one names.
    const victim = join(root, 'ses-victim');
    await mkdir(join(victim, 'tmp'), { recursive: true });
    await writeFile(join(victim, 'tmp', 'data.txt'), 'not yours');
    const runtimeLinked = join(root, 'ses-runtime-link');
    await mkdir(runtimeLinked);
    await symlink(victim, join(runtimeLinked, '.runtime'));
    const tmpLinked = join(root, 'ses-tmp-link');
    await mkdir(join(tmpLinked, '.runtime'), { recursive: true });
    await symlink(join(victim, 'tmp'), join(tmpLinked, '.runtime', 'tmp'));

    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const backend = new DockerSessionBackend(rootedConfig(root));
      await backend.stopSession('runtime-link');
      await backend.stopSession('tmp-link');
    } finally {
      console.warn = warn;
    }
    expect(await readFile(join(victim, 'tmp', 'data.txt'), 'utf8')).toBe(
      'not yours',
    );
    expect(
      (await lstat(join(tmpLinked, '.runtime', 'tmp'))).isSymbolicLink(),
    ).toBe(true);
    expect(await exists(join(root, '.trash'))).toBe(false);
    expect(
      warnings.filter((line) => line.includes('is a symbolic link')),
    ).toHaveLength(2);
  });

  test('a workspace without exec temp, or no workspace at all, is nothing to do', async () => {
    await fakeDocker({ present: true, rm: 'ok' });
    const root = await freshRoot();
    await mkdir(join(root, 'ses-no-temp', '.runtime'), { recursive: true });
    const warn = spyOn(console, 'warn');
    try {
      const backend = new DockerSessionBackend(rootedConfig(root));
      expect(await backend.stopSession('no-temp')).toBe(true);
      expect(await backend.stopSession('no-workspace')).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(await exists(join(root, '.trash'))).toBe(false);
  });
});
