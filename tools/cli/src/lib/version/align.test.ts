import { afterEach, describe, expect, mock, test } from 'bun:test';

import { type AlignDeps, ALIGN_GUARD_ENV, ensureAligned } from './align';
import {
  REFUSED_CHECKSUMS,
  serveReleaseBinary,
} from './release-binary-fixture';
import {
  type InstallHandle,
  type ReleaseInfo,
  installBinary,
} from './self-update';

const RELEASE: ReleaseInfo = {
  tag: 'v0.9.0',
  version: '0.9.0',
  assetNames: ['tale_macos'],
};
const HANDLE: InstallHandle = {
  installPath: '/usr/local/bin/tale',
  backupPath: '/usr/local/bin/tale.bak',
};

/** Build a fully-mocked AlignDeps; every field is a bun mock for assertions. */
function makeDeps(overrides: Partial<AlignDeps> = {}): AlignDeps {
  return {
    currentVersion: '0.8.0',
    isDevBuild: mock(() => false),
    findProject: mock(() => '/project'),
    readWorkspaceVersion: mock(async () => '0.9.0'),
    resolveRelease: mock(async () => ({ release: RELEASE })),
    installBinary: mock(async () => HANDLE),
    commitInstall: mock(async () => {}),
    reExec: mock(() => {}),
    ...overrides,
  };
}

afterEach(() => {
  delete process.env[ALIGN_GUARD_ENV];
});

describe('ensureAligned', () => {
  test('doctor is read-only even inside a project pinned to another version', async () => {
    const deps = makeDeps();
    await ensureAligned('doctor', deps);
    expect(deps.findProject).not.toHaveBeenCalled();
    expect(deps.resolveRelease).not.toHaveBeenCalled();
    expect(deps.installBinary).not.toHaveBeenCalled();
  });
  test('mismatch: installs the workspace version and re-execs', async () => {
    const deps = makeDeps({ currentVersion: '0.8.0' }); // workspace = 0.9.0
    await ensureAligned('status', deps);

    expect(deps.resolveRelease).toHaveBeenCalledWith({ version: '0.9.0' });
    expect(deps.installBinary).toHaveBeenCalledWith(RELEASE);
    expect(deps.commitInstall).toHaveBeenCalledTimes(1);
    expect(deps.reExec).toHaveBeenCalledTimes(1);
  });

  test('downgrade mismatch also aligns (workspace older than binary)', async () => {
    const deps = makeDeps({
      currentVersion: '0.9.0',
      readWorkspaceVersion: mock(async () => '0.8.0'),
      resolveRelease: mock(async () => ({
        release: { tag: 'v0.8.0', version: '0.8.0', assetNames: [] },
      })),
    });
    await ensureAligned('status', deps);

    expect(deps.resolveRelease).toHaveBeenCalledWith({ version: '0.8.0' });
    expect(deps.installBinary).toHaveBeenCalledTimes(1);
    expect(deps.reExec).toHaveBeenCalledTimes(1);
  });

  test('already aligned: no install, no re-exec, no network', async () => {
    const deps = makeDeps({
      currentVersion: '0.9.0',
      readWorkspaceVersion: mock(async () => '0.9.0'),
    });
    await ensureAligned('status', deps);

    expect(deps.resolveRelease).not.toHaveBeenCalled();
    expect(deps.installBinary).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
  });

  test('dev build: skips before touching the filesystem', async () => {
    const deps = makeDeps({ isDevBuild: mock(() => true) });
    await ensureAligned('status', deps);

    expect(deps.findProject).not.toHaveBeenCalled();
    expect(deps.installBinary).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
  });

  test('no project: nothing to align to', async () => {
    const deps = makeDeps({ findProject: mock(() => null) });
    await ensureAligned('status', deps);

    expect(deps.readWorkspaceVersion).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
  });

  test('self-managing commands (update/init) never align', async () => {
    const deps = makeDeps();
    await ensureAligned('update', deps);
    await ensureAligned('init', deps);

    expect(deps.findProject).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
  });

  test('the password hash helper never hands its stdin to another binary', async () => {
    const deps = makeDeps();
    await ensureAligned('auth hash-password', deps);

    expect(deps.findProject).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
    // Owner recovery manages the instance and keeps its alignment.
    await ensureAligned('auth reset-owner', deps);
    expect(deps.reExec).toHaveBeenCalled();
  });

  test('guard env set (re-exec child): skips to avoid an align loop', async () => {
    process.env[ALIGN_GUARD_ENV] = '1';
    const deps = makeDeps();
    await ensureAligned('status', deps);

    expect(deps.findProject).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
  });

  test('offline (resolveRelease throws): warns and proceeds, no re-exec', async () => {
    const deps = makeDeps({
      resolveRelease: mock(async () => {
        throw new Error('network down');
      }),
    });
    await ensureAligned('status', deps);

    expect(deps.installBinary).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
  });

  test('install failure: does not re-exec', async () => {
    const deps = makeDeps({
      installBinary: mock(async () => {
        throw new Error('permission denied');
      }),
    });
    await ensureAligned('status', deps);

    expect(deps.commitInstall).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
  });

  test('unreadable tale.json: skips quietly', async () => {
    const deps = makeDeps({
      readWorkspaceVersion: mock(async () => {
        throw new Error('invalid tale.json');
      }),
    });
    await ensureAligned('status', deps);

    expect(deps.resolveRelease).not.toHaveBeenCalled();
    expect(deps.reExec).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === 'win32')(
  'ensureAligned verifies the downloaded binary',
  () => {
    test.each(REFUSED_CHECKSUMS)(
      'checksums %s: continues with the current binary, never running the download',
      async (checksums) => {
        const served = await serveReleaseBinary(checksums);
        try {
          const deps = makeDeps({
            resolveRelease: mock(async () => ({ release: served.release })),
            installBinary,
          });
          await ensureAligned('status', deps);

          expect(served.wasRun()).toBe(false);
          expect(served.keptInstalled()).toBe(true);
          expect(deps.commitInstall).not.toHaveBeenCalled();
          expect(deps.reExec).not.toHaveBeenCalled();
        } finally {
          await served.restore();
        }
      },
    );

    test('checksums matching: installs the download and re-execs', async () => {
      const served = await serveReleaseBinary('matching');
      try {
        const deps = makeDeps({
          resolveRelease: mock(async () => ({ release: served.release })),
          installBinary,
        });
        await ensureAligned('status', deps);

        expect(served.wasRun()).toBe(true);
        expect(served.keptInstalled()).toBe(false);
        expect(deps.reExec).toHaveBeenCalledTimes(1);
      } finally {
        await served.restore();
      }
    });
  },
);

// Artifact and explicit remote-target operations never inherit a local server
// project's desired CLI version. Root deploy still uses the existing policy.
test('qualified config release commands skip project version alignment', async () => {
  const deps = makeDeps();
  for (const command of ['build', 'verify', 'stage', 'deploy', 'verify-native'])
    await ensureAligned(`config ${command}`, deps);
  expect(deps.findProject).not.toHaveBeenCalled();
  await ensureAligned('deploy', deps);
  expect(deps.findProject).toHaveBeenCalled();
});

test('managed bundle commands keep the selected executable while workspace deploy still aligns', async () => {
  const deps = makeDeps();
  for (const command of ['bundle', 'prepare', 'verify-bundle', 'provision'])
    await ensureAligned(`deploy ${command}`, deps);
  expect(deps.findProject).not.toHaveBeenCalled();
  await ensureAligned('deploy', deps);
  expect(deps.resolveRelease).toHaveBeenCalledWith({ version: '0.9.0' });
  expect(deps.reExec).toHaveBeenCalledTimes(1);
});
