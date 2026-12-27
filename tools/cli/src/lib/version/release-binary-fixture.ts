import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ReleaseInfo } from './self-update';

/** What the fixture's release serves as its `tale_checksums.txt`. */
export type ServedChecksums = 'matching' | 'wrong' | 'no-file' | 'no-entry';

/** The checksum files an install must refuse, with the reason it gives. */
export const REFUSED_CHECKSUMS: [ServedChecksums, RegExp][] = [
  ['wrong', /is not the one v0\.9\.0 lists/],
  ['no-file', /Failed to download tale_checksums\.txt of v0\.9\.0/],
  ['no-entry', /tale_checksums\.txt of v0\.9\.0 lists no tale_/],
];

const INSTALLED = 'the binary installed before\n';

/** Every platform's asset name, so that the fixture serves any POSIX host. */
const ASSETS = [
  'tale_linux',
  'tale_linux_arm64',
  'tale_macos',
  'tale_macos_x64',
];

/**
 * A downloadable release for the real `installBinary`: its binary is a script
 * that leaves a trace when it is run, and `process.execPath` is a scratch file,
 * so that an install never touches the Bun that runs the tests. POSIX only.
 * Call `restore` when the test ends.
 */
export async function serveReleaseBinary(checksums: ServedChecksums) {
  const dir = await mkdtemp(join(tmpdir(), 'tale-release-binary-'));
  const installPath = join(dir, 'tale');
  const trace = join(dir, 'ran');
  await writeFile(installPath, INSTALLED);

  const binary = `#!/bin/sh\necho ran >> '${trace}'\necho 0.9.0\n`;
  const sha256 =
    checksums === 'wrong'
      ? '0'.repeat(64)
      : new Bun.CryptoHasher('sha256').update(binary).digest('hex');
  const listed = checksums === 'no-entry' ? ['another_file'] : ASSETS;
  const sums = listed.map((asset) => `${sha256}  ${asset}\n`).join('');

  const base = 'https://github.com/tale-project/tale/releases/download/v0.9.0/';
  const realFetch = globalThis.fetch;
  const realExecPath = process.execPath;
  const serve = async (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${base}tale_checksums.txt`) {
      return checksums === 'no-file'
        ? new Response('Not Found', { status: 404 })
        : new Response(sums);
    }
    if (ASSETS.some((asset) => url === `${base}${asset}`)) {
      return new Response(binary);
    }
    throw new Error(`unexpected request: ${url}`);
  };
  globalThis.fetch = Object.assign(serve, { preconnect: realFetch.preconnect });
  process.execPath = installPath;

  const release: ReleaseInfo = {
    tag: 'v0.9.0',
    version: '0.9.0',
    assetNames: ASSETS,
  };
  return {
    release,
    /** Whether the downloaded binary was ever run. */
    wasRun: () => existsSync(trace),
    /** Whether the binary installed before is still the one in place. */
    keptInstalled: () => readFileSync(installPath, 'utf8') === INSTALLED,
    restore: async () => {
      globalThis.fetch = realFetch;
      process.execPath = realExecPath;
      await rm(dir, { recursive: true, force: true });
    },
  };
}
