import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SandboxDeviceConfig } from '../config';
import { makeSlotAccounts, removeSlotAccounts } from './accounts';
import {
  loginShellPath,
  planRawDevice,
  removeRawDevice,
  reportRawHarnesses,
  settleRawPath,
} from './device';
import type { RawHost } from './host';
import {
  assertServiceReady,
  installService,
  removeService,
  renderLaunchdPlist,
  renderSystemdUnit,
  servicedConfigPath,
} from './service';

// A raw device runs on Linux or macOS; what these lay out carries POSIX modes.
const testPosix = test.skipIf(process.platform === 'win32');

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tale-raw-lifecycle-'));
  dirs.push(dir);
  return dir;
}

type Answer = { code: number; stdout?: string; stderr?: string };

/** A machine whose programs answer as the test says, recording each run. */
function fakeHost(
  answers: (argv: string[]) => Answer | undefined,
  overrides: Partial<RawHost> = {},
): RawHost & { runs: string[] } {
  const runs: string[] = [];
  return {
    runs,
    run: async (argv) => {
      runs.push(argv.join(' '));
      // A unit the test does not speak of has stopped.
      const answer =
        answers(argv) ??
        (argv.includes('is-active')
          ? { code: 3, stdout: 'inactive\n' }
          : { code: 0 });
      return {
        code: answer.code,
        stdout: answer.stdout ?? '',
        stderr: answer.stderr ?? '',
      };
    },
    isRoot: () => true,
    uid: () => 0,
    os: () => 'linux',
    home: () => '/root',
    user: () => 'root',
    execPath: () => '/var/lib/tale-sandbox/bin/tale',
    exists: () => true,
    shell: () => '/bin/bash',
    ...overrides,
  };
}

function rawConfig(
  root: string,
  raw: Partial<NonNullable<SandboxDeviceConfig['raw']>> = {},
): SandboxDeviceConfig {
  return {
    version: 1,
    serverUrl: 'https://tale.example',
    deviceId: 'dev_1',
    deviceSecret: 'tsd_x',
    organizationId: 'org_1',
    name: 'box',
    localToken: 'f'.repeat(64),
    stateDir: root,
    maxSessions: 2,
    registry: 'ghcr.io/tale-project/tale',
    autoUpdate: true,
    relays: [],
    host: { os: 'linux', arch: 'x64', hostname: 'box' },
    runtime: 'raw',
    raw: {
      isolation: 'isolated',
      root,
      slots: [
        { user: 'tale-slot-01', uid: 61001, gid: 61001, home: `${root}/s/1` },
        { user: 'tale-slot-02', uid: 61002, gid: 61002, home: `${root}/s/2` },
      ],
      madeSlots: true,
      path: ['/opt/tale-agents/bin'],
      binary: `${root}/bin/tale`,
      service: 'systemd-system',
      ...raw,
    },
  };
}

/** A device's directory with everything a running device keeps in it. */
async function layOut(root: string): Promise<void> {
  for (const dir of [
    'sessions/ses-a/workspace',
    'sessions/.trash/ses-old',
    'control',
    'lib/0.5.200-abc',
    'bin',
    'logs',
    'logins',
    'slots/tale-slot-01',
  ]) {
    await mkdir(join(root, dir), { recursive: true });
  }
  await writeFile(join(root, 'device.json'), '{}');
  await writeFile(join(root, 'logins', 'claude-code.json'), '{"token":"x"}');
  await writeFile(join(root, 'update-status.json'), '{}');
  await writeFile(join(root, 'notes.txt'), 'not the device’s');
}

describe('a raw disconnect', () => {
  testPosix(
    'stops the service, ends the sessions, then removes the accounts and every file',
    async () => {
      const root = await scratch();
      await layOut(root);
      const order: string[] = [];
      const host = fakeHost((argv) => {
        order.push(
          argv[0] === 'systemctl' ? `systemctl ${argv[1]}` : (argv[0] ?? ''),
        );
        if (argv[0] === 'getent') return { code: 2 };
        return undefined;
      });
      await removeRawDevice(rawConfig(root), { keepData: false }, host, {
        tools: async () => ({
          teardown: async () => {
            order.push('teardown');
            return { sessions: 1 };
          },
          harnesses: async () => [],
        }),
      });
      expect(order.indexOf('systemctl disable')).toBeLessThan(
        order.indexOf('teardown'),
      );
      expect(order.indexOf('teardown')).toBeLessThan(order.indexOf('userdel'));
      expect(host.runs).toContain('userdel tale-slot-01');
      expect(host.runs).toContain('userdel tale-slot-02');
      // A file of someone else's in a directory given with --root stays,
      // and with it the directory.
      expect(await readdir(root)).toEqual(['notes.txt']);
      await rm(join(root, 'notes.txt'));
      await layOut(root);
      await rm(join(root, 'notes.txt'));
      await removeRawDevice(rawConfig(root), { keepData: false }, host, {
        tools: async () => ({
          teardown: async () => ({ sessions: 0 }),
          harnesses: async () => [],
        }),
      });
      expect(existsSync(root)).toBe(false);
    },
  );

  testPosix(
    'keeps only the workspaces, handed to root, with --keep-data',
    async () => {
      const root = await scratch();
      await layOut(root);
      const host = fakeHost((argv) =>
        argv[0] === 'getent' ? { code: 2 } : undefined,
      );
      await removeRawDevice(rawConfig(root), { keepData: true }, host, {
        tools: async () => ({
          teardown: async () => ({ sessions: 0 }),
          harnesses: async () => [],
        }),
      });
      // A file of someone else's in a directory given with --root stays.
      expect((await readdir(root)).sort()).toEqual(['notes.txt', 'sessions']);
      expect(await readdir(join(root, 'sessions'))).toEqual(['ses-a']);
      expect(host.runs).toContain(`chown -R -h 0:0 ${root}/sessions`);
    },
  );

  testPosix(
    'removes nothing more when a session process outlives the teardown',
    async () => {
      const root = await scratch();
      await layOut(root);
      const host = fakeHost(() => undefined);
      let error: unknown = null;
      try {
        await removeRawDevice(rawConfig(root), { keepData: false }, host, {
          tools: async () => ({
            teardown: async () => {
              throw new Error('1 process(es) of slot tale-slot-01 still run');
            },
            harnesses: async () => [],
          }),
        });
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toMatch(/not every sandbox process/);
      expect(host.runs.some((run) => run.startsWith('userdel'))).toBe(false);
      expect(existsSync(join(root, 'device.json'))).toBe(true);
    },
  );

  test('of a shared device refuses root before anything changes', async () => {
    const host = fakeHost(() => undefined, { isRoot: () => true });
    await expect(
      removeRawDevice(
        rawConfig('/home/ana/.tale/sandbox', {
          isolation: 'shared',
          slots: [],
          madeSlots: false,
          service: 'systemd-user',
        }),
        { keepData: false },
        host,
        { tools: () => Promise.reject(new Error('reached the teardown')) },
      ),
    ).rejects.toThrow(/not as root/);
    expect(host.runs).toEqual([]);
  });

  test('of an isolated device refuses an ordinary account before anything changes', async () => {
    const host = fakeHost(() => undefined, { isRoot: () => false });
    let error: unknown = null;
    try {
      await removeRawDevice(
        rawConfig('/var/lib/tale-sandbox'),
        { keepData: false },
        host,
        {
          tools: () => Promise.reject(new Error('reached the teardown')),
        },
      );
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toMatch(/only root can end them/);
    expect(host.runs).toEqual([]);
  });

  testPosix('turns lingering off again when connect turned it on', async () => {
    const root = await scratch();
    const host = fakeHost(() => undefined, {
      isRoot: () => false,
      user: () => 'ana',
      home: () => root,
    });
    await removeRawDevice(
      rawConfig(root, {
        isolation: 'shared',
        slots: [],
        madeSlots: false,
        service: 'systemd-user',
        linger: true,
      }),
      { keepData: false },
      host,
      {
        tools: async () => ({
          teardown: async () => ({ sessions: 0 }),
          harnesses: async () => [],
        }),
      },
    );
    expect(host.runs).toContain('loginctl disable-linger ana');
  });
});

describe('removing the device service', () => {
  test('stops there while the service still runs', async () => {
    const host = fakeHost((argv) =>
      argv.includes('is-active') ? { code: 0, stdout: 'active\n' } : undefined,
    );
    await expect(removeService('systemd-system', host)).rejects.toThrow(
      /still running \(systemctl says active\), so nothing else was removed/,
    );
    expect(host.runs).not.toContain('systemctl daemon-reload');
    // A user manager that does not answer (no user bus) is no stopped unit.
    const unanswered = fakeHost(
      (argv) =>
        argv.includes('is-active')
          ? { code: 1, stderr: 'Failed to connect to bus: No medium found' }
          : undefined,
      { home: () => '/home/ana' },
    );
    await expect(removeService('systemd-user', unanswered)).rejects.toThrow(
      /systemctl does not answer: Failed to connect to bus/,
    );
    const agent = fakeHost(
      (argv) => (argv[1] === 'print' ? { code: 0 } : undefined),
      { home: () => '/Users/ana', uid: () => 501, os: () => 'darwin' },
    );
    await expect(removeService('launchd-agent', agent)).rejects.toThrow(
      /launchctl still lists gui\/501\/dev\.tale\.sandbox-device/,
    );
  });
});

describe('slot accounts', () => {
  test('go with the group each was made with', async () => {
    const host = fakeHost((argv) =>
      argv[0] === 'getent'
        ? { code: 0, stdout: `${argv[2]}:x:61001:\n` }
        : undefined,
    );
    await removeSlotAccounts(host, [
      { user: 'tale-slot-01', uid: 61001, gid: 61001, home: '/h' },
    ]);
    expect(host.runs).toEqual([
      'userdel tale-slot-01',
      'getent group tale-slot-01',
      'groupdel tale-slot-01',
    ]);
  });

  test('never remove a group of the name that is not the slot’s', async () => {
    const host = fakeHost((argv) =>
      argv[0] === 'getent'
        ? { code: 0, stdout: 'tale-slot-01:x:5000:\n' }
        : undefined,
    );
    await removeSlotAccounts(host, [
      { user: 'tale-slot-01', uid: 61001, gid: 61001, home: '/h' },
    ]);
    expect(host.runs).not.toContain('groupdel tale-slot-01');
  });

  testPosix('join a group an earlier account of the name left', async () => {
    const root = await scratch();
    const host = fakeHost((argv) => {
      const key = argv.join(' ');
      if (key === 'id -u tale-slot-01') return { code: 1 };
      if (key === 'getent group tale-slot-01')
        return { code: 0, stdout: 'tale-slot-01:x:998:\n' };
      if (key === 'getent passwd tale-slot-01')
        return {
          code: 0,
          stdout: `tale-slot-01:x:${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}:Tale sandbox slot:${root}/slots/tale-slot-01:/usr/sbin/nologin\n`,
        };
      return undefined;
    });
    await makeSlotAccounts(host, root, 1);
    const useradd = host.runs.find((run) => run.startsWith('useradd'));
    expect(useradd).toContain('--gid tale-slot-01');
    expect(useradd).not.toContain('--user-group');
  });
});

describe('the device service', () => {
  test('is refused before the join where its manager cannot take it', async () => {
    const noUserManager = fakeHost((argv) =>
      argv.includes('show-environment')
        ? { code: 1, stderr: 'Failed to connect to bus: No medium found' }
        : undefined,
    );
    await expect(
      assertServiceReady('systemd-user', noUserManager),
    ).rejects.toThrow(/a shell from sudo or su has none.*Nothing changed/);
    const noSystemd = fakeHost(() => undefined, { exists: () => false });
    await expect(
      assertServiceReady('systemd-system', noSystemd),
    ).rejects.toThrow(/does not run systemd/);
    const noDesktop = fakeHost((argv) =>
      argv[0] === 'launchctl' ? { code: 113 } : undefined,
    );
    await expect(
      assertServiceReady('launchd-agent', noDesktop),
    ).rejects.toThrow(/No desktop session/);
    await assertServiceReady('none', noSystemd);
  });

  testPosix('names its device for the other verbs', async () => {
    const home = await scratch();
    const spec = {
      binary: '/srv/tale/bin/tale',
      configPath: '/srv/tale/device.json',
      stateDir: '/srv/tale',
    };
    const unit = join(home, '.config/systemd/user/tale-sandbox-device.service');
    await mkdir(join(home, '.config/systemd/user'), { recursive: true });
    await writeFile(unit, renderSystemdUnit({ ...spec, kind: 'systemd-user' }));
    expect(servicedConfigPath('systemd-user', home)).toBe(
      '/srv/tale/device.json',
    );
    const agent = join(
      home,
      'Library/LaunchAgents/dev.tale.sandbox-device.plist',
    );
    await mkdir(join(home, 'Library/LaunchAgents'), { recursive: true });
    await writeFile(
      agent,
      renderLaunchdPlist({ ...spec, kind: 'launchd-agent' }),
    );
    expect(servicedConfigPath('launchd-agent', home)).toBe(
      '/srv/tale/device.json',
    );
    expect(servicedConfigPath('systemd-user', join(home, 'nobody'))).toBeNull();
  });

  testPosix('records lingering only when it turned it on', async () => {
    const home = await scratch();
    const spec = {
      kind: 'systemd-user' as const,
      binary: '/srv/tale/bin/tale',
      configPath: join(home, 'state/device.json'),
      stateDir: join(home, 'state'),
    };
    const lingering = fakeHost(
      (argv) =>
        argv.includes('--property=Linger')
          ? { code: 0, stdout: 'yes\n' }
          : undefined,
      { home: () => home, user: () => 'ana' },
    );
    expect(await installService(spec, lingering)).toEqual({
      lingerEnabled: false,
    });
    expect(lingering.runs).not.toContain('loginctl enable-linger ana');
    const not = fakeHost(
      (argv) =>
        argv.includes('--property=Linger')
          ? { code: 0, stdout: 'no\n' }
          : undefined,
      { home: () => home, user: () => 'ana' },
    );
    expect(await installService(spec, not)).toEqual({ lingerEnabled: true });
    expect(not.runs).toContain('loginctl enable-linger ana');
  });
});

describe('where a shared device looks for harnesses', () => {
  test("is its owner's own login PATH, then the usual directories", async () => {
    const host = fakeHost(
      (argv) =>
        argv[0] === '/bin/zsh'
          ? {
              code: 0,
              stdout:
                'motd line\n__TALE_SESSION_PATH__/home/ana/.nvm/versions/node/v22/bin:/opt/homebrew/bin:relative:/usr/bin:/missing__TALE_SESSION_PATH__\n',
            }
          : undefined,
      {
        isRoot: () => false,
        os: () => 'darwin',
        shell: () => '/bin/zsh',
        exists: (path) => path !== '/missing',
      },
    );
    expect(await loginShellPath(host)).toEqual([
      '/home/ana/.nvm/versions/node/v22/bin',
      '/opt/homebrew/bin',
      '/usr/bin',
      '/missing',
    ]);
    expect(host.runs[0]).toStartWith('/bin/zsh -l -i -c');
    const plan = planRawDevice(
      { service: true },
      host,
      '/Users/ana/.tale/sandbox',
    );
    expect(await settleRawPath({ service: true }, plan, host)).toEqual([
      '/home/ana/.nvm/versions/node/v22/bin',
      '/opt/homebrew/bin',
      '/usr/bin',
      ...plan.path.filter(
        (dir) => dir !== '/opt/homebrew/bin' && dir !== '/usr/bin',
      ),
    ]);
  });

  test('keeps --path, and the usual directories when the shell says nothing', async () => {
    const silent = fakeHost(() => ({ code: 1 }), {
      isRoot: () => false,
      os: () => 'linux',
    });
    const plan = planRawDevice(
      { service: true },
      silent,
      '/home/ana/.tale/sandbox',
    );
    expect(await settleRawPath({ service: true }, plan, silent)).toEqual(
      plan.path,
    );
    expect(
      await settleRawPath({ service: true, path: ['/x/bin'] }, plan, silent),
    ).toEqual(plan.path);
  });
});

describe('the harnesses connect reports', () => {
  test('are the ones the device finds for its sessions', async () => {
    const raw = {
      root: '/r',
      isolation: 'shared' as const,
      slots: [],
      path: ['/usr/bin'],
    };
    expect(
      await reportRawHarnesses(raw, async () => ({
        harnesses: async () => [{ id: 'claude-code', version: '2.1.322' }],
      })),
    ).toEqual([{ id: 'claude-code', version: '2.1.322' }]);
    // Looking failed: connect goes on, as for a device with none.
    expect(
      await reportRawHarnesses(raw, () => Promise.reject(new Error('disk'))),
    ).toEqual([]);
  });
});
