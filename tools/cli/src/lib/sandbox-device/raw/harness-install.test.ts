import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RAW_HARNESS_VERSIONS } from '../../../generated/raw-runtime';
import {
  agentsBin,
  installHarness,
  readInstalled,
  reconcileInstalledHarnesses,
  vendorPlatform,
  type HarnessInstallDeps,
} from './harness-install';
import { realHost } from './host';

// A raw device runs on Linux or macOS, and so does what it installs.
const testPosix = test.skipIf(process.platform === 'win32');

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tale-harness-install-'));
  dirs.push(dir);
  return dir;
}

/** An npm tarball whose `package/claude` prints `version`, and its
 * integrity; `link` makes the member a link instead of a program. */
async function tarball(
  version: string,
  link = false,
): Promise<{ bytes: Uint8Array; integrity: string }> {
  const dir = await scratch();
  await mkdir(join(dir, 'package'));
  if (link) {
    await symlink('/bin/sh', join(dir, 'package', 'claude'));
  } else {
    await writeFile(
      join(dir, 'package', 'claude'),
      `#!/bin/sh\necho "${version} (Claude Code)"\n`,
    );
    await chmod(join(dir, 'package', 'claude'), 0o755);
  }
  const archive = join(dir, 'package.tgz');
  const packed = Bun.spawnSync(['tar', '-czf', archive, '-C', dir, 'package']);
  expect(packed.exitCode).toBe(0);
  const bytes = new Uint8Array(await readFile(archive));
  return {
    bytes,
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

/** A registry serving one package version; records what was asked. */
function registry(
  pkg: string,
  version: string,
  served: { bytes: Uint8Array; integrity: string },
  listed = served.integrity,
): HarnessInstallDeps & { asked: string[] } {
  const asked: string[] = [];
  const tarballUrl = `https://registry.npmjs.org/${pkg}/-/claude-${version}.tgz`;
  return {
    asked,
    fetch: async (url) => {
      asked.push(url);
      if (url === `https://registry.npmjs.org/${pkg}/${version}`) {
        return Response.json({
          name: pkg,
          version,
          dist: { tarball: tarballUrl, integrity: listed },
        });
      }
      if (url === tarballUrl) return new Response(served.bytes);
      return new Response('not found', { status: 404 });
    },
    host: realHost,
    now: () => 1_000,
  };
}

// Where no harness installs (Windows), the POSIX tests are skipped.
const platform =
  process.platform === 'win32'
    ? 'linux-x64'
    : vendorPlatform(process.platform, process.arch, false);
const pkg = `@anthropic-ai/claude-code-${platform}`;

describe('a harness Tale installs', () => {
  test("is the vendor's own package for this machine", () => {
    expect(vendorPlatform('linux', 'x64', false)).toBe('linux-x64');
    expect(vendorPlatform('linux', 'arm64', true)).toBe('linux-arm64-musl');
    expect(vendorPlatform('darwin', 'arm64', false)).toBe('darwin-arm64');
    expect(() => vendorPlatform('win32', 'x64', false)).toThrow(/win32/);
  });

  test("is the version the release's runtime image pins", () => {
    expect(RAW_HARNESS_VERSIONS['claude-code']).toMatch(/^\d+\.\d+\.\d+$/);
  });

  testPosix(
    'lands checked in the device directory and on the sessions’ PATH',
    async () => {
      const root = await scratch();
      const served = await tarball('9.1.2');
      const deps = registry(pkg, '9.1.2', served);
      const result = await installHarness(root, 'claude-code', deps, '9.1.2');
      expect(result).toEqual({
        version: '9.1.2',
        program: join(root, 'agents', 'claude-code', '9.1.2', 'claude'),
        installed: true,
      });
      const link = join(agentsBin(root), 'claude');
      expect(await readlink(link)).toBe(result.program);
      const run = Bun.spawnSync([link, '--version']);
      expect(run.stdout.toString()).toBe('9.1.2 (Claude Code)\n');
      expect((await lstat(result.program)).mode & 0o777).toBe(0o755);
      expect(await readInstalled(root)).toEqual({
        'claude-code': { version: '9.1.2', installedAtMs: 1_000 },
      });
      // Asked again, it is there already: nothing is downloaded.
      deps.asked.length = 0;
      expect(
        (await installHarness(root, 'claude-code', deps, '9.1.2')).installed,
      ).toBe(false);
      expect(deps.asked).toEqual([]);
    },
  );

  testPosix('clears what an install cut short left behind', async () => {
    const root = await scratch();
    const stale = join(root, 'agents', 'claude-code', '.staging-999999999');
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, 'package.tgz'), 'half a download');
    const served = await tarball('9.1.2');
    await installHarness(
      root,
      'claude-code',
      registry(pkg, '9.1.2', served),
      '9.1.2',
    );
    expect(await lstat(stale).catch(() => null)).toBeNull();
  });

  testPosix(
    'is refused unless its bytes are the ones the registry lists',
    async () => {
      const root = await scratch();
      const served = await tarball('9.1.2');
      const other = await tarball('6.6.6');
      const deps = registry(pkg, '9.1.2', served, other.integrity);
      await expect(
        installHarness(root, 'claude-code', deps, '9.1.2'),
      ).rejects.toThrow(/not the package the registry lists/);
      expect(await readInstalled(root)).toEqual({});
      expect(
        await lstat(join(agentsBin(root), 'claude')).catch(() => null),
      ).toBeNull();
    },
  );

  testPosix('is refused when the package carries no program', async () => {
    const root = await scratch();
    const served = await tarball('9.1.2', true);
    await expect(
      installHarness(
        root,
        'claude-code',
        registry(pkg, '9.1.2', served),
        '9.1.2',
      ),
    ).rejects.toThrow(/carries no program/);
  });

  testPosix(
    'follows the release, keeping what runs when that fails',
    async () => {
      const root = await scratch();
      const old = await tarball('9.1.1');
      await installHarness(
        root,
        'claude-code',
        registry(pkg, '9.1.1', old),
        '9.1.1',
      );
      const pinned = RAW_HARNESS_VERSIONS['claude-code'] ?? '';
      // The registry refuses the release's version: the device keeps 9.1.1.
      await reconcileInstalledHarnesses(root, registry(pkg, '0.0.0', old));
      expect((await readInstalled(root))['claude-code']?.version).toBe('9.1.1');
      const next = await tarball(pinned);
      await reconcileInstalledHarnesses(root, registry(pkg, pinned, next));
      expect((await readInstalled(root))['claude-code']?.version).toBe(pinned);
      expect(await readlink(join(agentsBin(root), 'claude'))).toBe(
        join(root, 'agents', 'claude-code', pinned, 'claude'),
      );
    },
  );

  test('is one of the ones Tale installs', async () => {
    await expect(
      installHarness(
        '/nowhere',
        'codex',
        registry(pkg, '1.0.0', {
          bytes: new Uint8Array(),
          integrity: 'sha512-',
        }),
      ),
    ).rejects.toThrow(/Tale installs claude-code; not codex/);
  });
});
