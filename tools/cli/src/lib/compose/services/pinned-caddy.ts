import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { z } from 'zod';

/**
 * The Caddy the proxy image ships, for suites that run its configuration: the
 * binary inside the base image `services/proxy/Dockerfile` pins. It is read
 * from the registry without Docker, and every byte is checked against the
 * pinned digest. Kept under `node_modules/.cache`, one file per digest.
 */

const REPOSITORY = 'library/caddy';
/** Google's copy of Docker Hub first, as the image builds in CI do. */
const HOSTS = ['mirror.gcr.io', 'registry-1.docker.io'];
const INDEX = 'application/vnd.oci.image.index.v1+json';
const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const BINARY = 'usr/bin/caddy';

const indexSchema = z.object({
  manifests: z.array(
    z.object({
      digest: z.string(),
      platform: z.object({ os: z.string(), architecture: z.string() }),
    }),
  ),
});
const manifestSchema = z.object({
  layers: z.array(z.object({ digest: z.string(), size: z.number() })),
});

async function authorization(host: string): Promise<Record<string, string>> {
  if (host !== 'registry-1.docker.io') return {};
  const response = await fetch(
    `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${REPOSITORY}:pull`,
    { signal: AbortSignal.timeout(30_000) },
  );
  const { token } = z
    .object({ token: z.string() })
    .parse(await response.json());
  return { Authorization: `Bearer ${token}` };
}

async function download(
  host: string,
  pinned: string,
  directory: string,
): Promise<string> {
  const headers = await authorization(host);
  const read = async (kind: 'manifests' | 'blobs', digest: string) => {
    const response = await fetch(
      `https://${host}/v2/${REPOSITORY}/${kind}/${digest}`,
      {
        headers: { ...headers, Accept: `${INDEX}, ${MANIFEST}` },
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!response.ok)
      throw new Error(`${host} answered ${response.status} for ${digest}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (actual !== digest)
      throw new Error(`${host} served ${actual} for ${digest}`);
    return bytes;
  };
  const json = async (digest: string): Promise<unknown> =>
    JSON.parse((await read('manifests', digest)).toString('utf8'));

  const architecture = process.arch === 'x64' ? 'amd64' : process.arch;
  const image = indexSchema
    .parse(await json(pinned))
    .manifests.find(
      ({ platform }) =>
        platform.os === 'linux' && platform.architecture === architecture,
    );
  if (!image) throw new Error(`${pinned} has no linux/${architecture} image`);
  const { layers } = manifestSchema.parse(await json(image.digest));
  // The binary's layer is the largest one.
  for (const layer of layers.toSorted((a, b) => b.size - a.size)) {
    spawnSync('tar', ['-xzf', '-', '-C', directory, BINARY], {
      input: await read('blobs', layer.digest),
    });
    const binary = join(directory, BINARY);
    if (existsSync(binary)) return binary;
  }
  throw new Error(`no layer of ${image.digest} holds ${BINARY}`);
}

/** The path of the pinned Caddy, downloaded on first use. Linux only. */
export async function pinnedCaddy(repoRoot: string): Promise<string> {
  const pinned = /^FROM caddy:\S+@(sha256:[a-f0-9]{64})$/m.exec(
    readFileSync(resolve(repoRoot, 'services/proxy/Dockerfile'), 'utf8'),
  )?.[1];
  if (!pinned)
    throw new Error('services/proxy/Dockerfile pins no caddy image by digest');
  const cache = resolve(repoRoot, 'node_modules/.cache/tale-caddy');
  const kept = join(cache, `${pinned.slice('sha256:'.length)}-${process.arch}`);
  if (existsSync(kept)) return kept;

  mkdirSync(cache, { recursive: true });
  const failures: string[] = [];
  for (const host of HOSTS) {
    const directory = mkdtempSync(join(cache, `pending-${randomUUID()}-`));
    try {
      const binary = await download(host, pinned, directory);
      chmodSync(binary, 0o755);
      renameSync(binary, kept);
      return kept;
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  throw new Error(`Could not read the pinned Caddy: ${failures.join('; ')}`);
}
