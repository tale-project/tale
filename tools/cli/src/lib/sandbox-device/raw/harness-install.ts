import { createReadStream } from 'node:fs';
import {
  chmod,
  chown,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { posix } from 'node:path';

import { RAW_HARNESS_VERSIONS } from '../../../generated/raw-runtime';
import { must, realHost, type RawHost } from './host';

// A raw device runs on Linux or macOS: its paths are POSIX wherever this
// module runs.
const { join } = posix;

/**
 * The harnesses Tale installs on a raw device itself, for a machine that has
 * none of its own (`tale sandbox connect … --install claude-code`, `tale
 * sandbox install claude-code`): the version this release's runtime image
 * carries (scripts/generate-raw-runtime.ts reads it from
 * services/sandbox-runtime/Dockerfile, the version the harness's definition is
 * checked against), from the package its vendor publishes for this platform,
 * refused unless the bytes are the ones the registry's integrity names, into
 * the device's own `agents/` directory. Every session's PATH searches
 * `agents/bin` before the machine's own directories (launch.ts), and every
 * slot account may run what is there. A device's start brings each harness it
 * installed to its release's version (`reconcileInstalledHarnesses`).
 */

/** The harnesses Tale can install, each one self-contained program. */
const INSTALLABLE: Readonly<
  Record<
    string,
    {
      name: string;
      program: string;
      /** The npm package that carries the program for a platform. */
      package: (platform: string) => string;
      /** Where the program is in that package's tarball. */
      member: string;
    }
  >
> = {
  'claude-code': {
    name: 'Claude Code',
    program: 'claude',
    package: (platform) => `@anthropic-ai/claude-code-${platform}`,
    member: 'package/claude',
  },
};

const REGISTRY = 'https://registry.npmjs.org';
/** How many installed versions of a harness stay (a running turn keeps the
 * program it started from either way). */
const KEEP_VERSIONS = 2;

export interface HarnessInstallDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  host: RawHost;
  now: () => number;
}

const defaultDeps: HarnessInstallDeps = {
  fetch: (url, init) => fetch(url, init),
  host: realHost,
  now: Date.now,
};

export function installableHarnesses(): string[] {
  return Object.keys(INSTALLABLE).sort();
}

export function isInstallableHarness(harness: string): boolean {
  return INSTALLABLE[harness] !== undefined;
}

/** The directory of the harnesses Tale installed, first on every session's
 * PATH. */
export function agentsBin(root: string): string {
  return join(root, 'agents', 'bin');
}

/** The vendor's name for this machine (`linux-x64`, `darwin-arm64`,
 * `linux-arm64-musl`, …). */
export function vendorPlatform(
  os: NodeJS.Platform,
  arch: string,
  musl: boolean,
): string {
  if (os !== 'linux' && os !== 'darwin') {
    throw new Error(`Tale installs no harness on ${os}`);
  }
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Tale installs no harness for ${arch} processors`);
  }
  return `${os}-${arch}${os === 'linux' && musl ? '-musl' : ''}`;
}

function isMusl(host: Pick<RawHost, 'exists'>, arch: string): boolean {
  const loader = arch === 'arm64' ? 'aarch64' : 'x86_64';
  return host.exists(`/lib/ld-musl-${loader}.so.1`);
}

interface Installed {
  version: string;
  installedAtMs: number;
}

function installedPath(root: string): string {
  return join(root, 'agents', 'installed.json');
}

/** The harnesses Tale installed on this device, and at which version. */
export async function readInstalled(
  root: string,
): Promise<Record<string, Installed>> {
  let text: string;
  try {
    text = await readFile(installedPath(root), 'utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      return {};
    }
    throw err;
  }
  const value: unknown = JSON.parse(text);
  const out: Record<string, Installed> = {};
  if (value === null || typeof value !== 'object') return out;
  for (const [harness, entry] of Object.entries(value)) {
    if (!isInstallableHarness(harness)) continue;
    const version: unknown =
      entry !== null && typeof entry === 'object'
        ? Reflect.get(entry, 'version')
        : undefined;
    const at: unknown =
      entry !== null && typeof entry === 'object'
        ? Reflect.get(entry, 'installedAtMs')
        : undefined;
    if (typeof version === 'string' && typeof at === 'number') {
      out[harness] = { version, installedAtMs: at };
    }
  }
  return out;
}

async function writeInstalled(
  root: string,
  installed: Record<string, Installed>,
): Promise<void> {
  const path = installedPath(root);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(installed, null, 2)}\n`, {
    mode: 0o644,
  });
  await rename(temporary, path);
}

/** `sha512-<base64>` of a file, the form npm's integrity takes. */
async function integrityOf(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha512');
  for await (const chunk of createReadStream(path)) {
    hasher.update(chunk as Uint8Array);
  }
  return `sha512-${hasher.digest('base64')}`;
}

/** What the registry says of a package version: where its tarball is and
 * what its bytes hash to. */
async function registryDist(
  pkg: string,
  version: string,
  deps: HarnessInstallDeps,
): Promise<{ tarball: string; integrity: string }> {
  const response = await deps.fetch(`${REGISTRY}/${pkg}/${version}`, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(
      `the registry has no ${pkg}@${version} (${response.status})`,
    );
  }
  const body: unknown = await response.json();
  const dist =
    body !== null && typeof body === 'object'
      ? Reflect.get(body, 'dist')
      : undefined;
  const tarball: unknown =
    dist !== null && typeof dist === 'object'
      ? Reflect.get(dist, 'tarball')
      : undefined;
  const integrity: unknown =
    dist !== null && typeof dist === 'object'
      ? Reflect.get(dist, 'integrity')
      : undefined;
  if (
    typeof tarball !== 'string' ||
    !tarball.startsWith('https://') ||
    typeof integrity !== 'string' ||
    !integrity.startsWith('sha512-')
  ) {
    throw new Error(`the registry names no tarball for ${pkg}@${version}`);
  }
  return { tarball, integrity };
}

async function download(
  url: string,
  path: string,
  deps: HarnessInstallDeps,
): Promise<void> {
  const response = await deps.fetch(url, {
    signal: AbortSignal.timeout(15 * 60_000),
  });
  if (!response.ok || response.body === null) {
    throw new Error(`downloading ${url} failed (${response.status})`);
  }
  await Bun.write(path, response);
}

/**
 * Install `harness` at the version this release carries (or `version`), or
 * leave it when that version is installed already. Resolves with the version
 * and where its program is. THROWS on anything short of a checked program in
 * place: a refused download leaves what was there.
 */
export async function installHarness(
  root: string,
  harness: string,
  deps: HarnessInstallDeps = defaultDeps,
  version: string | undefined = RAW_HARNESS_VERSIONS[harness],
): Promise<{ version: string; program: string; installed: boolean }> {
  const spec = INSTALLABLE[harness];
  if (spec === undefined) {
    throw new Error(
      `Tale installs ${installableHarnesses().join(', ')}; not ${harness}`,
    );
  }
  if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`this CLI names no version of ${harness} to install`);
  }
  const agents = join(root, 'agents');
  const home = join(agents, harness);
  const program = join(home, version, spec.program);
  const bin = agentsBin(root);
  const link = join(bin, spec.program);
  const installed = await readInstalled(root);
  if (installed[harness]?.version === version && (await isFile(program))) {
    await pointAt(link, program, bin);
    return { version, program, installed: false };
  }
  for (const dir of [agents, home, bin]) {
    await mkdir(dir, { recursive: true, mode: 0o755 });
    await chmod(dir, 0o755);
  }
  const host = deps.host;
  const pkg = spec.package(
    vendorPlatform(host.os(), process.arch, isMusl(host, process.arch)),
  );
  await dropStaleStaging(home);
  const staging = join(home, `.staging-${process.pid}`);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    const dist = await registryDist(pkg, version, deps);
    const tarball = join(staging, 'package.tgz');
    await download(dist.tarball, tarball, deps);
    const actual = await integrityOf(tarball);
    if (actual !== dist.integrity) {
      throw new Error(
        `${pkg}@${version} is not the package the registry lists (integrity ${actual}, expected ${dist.integrity})`,
      );
    }
    // The archive's owners are not taken over (tar as root would): the
    // program is this account's, root's on an isolated device, and no
    // slot's to change.
    await must(
      host,
      ['tar', '--no-same-owner', '-xzf', tarball, '-C', staging, spec.member],
      `unpacking ${pkg}@${version}`,
    );
    const unpacked = join(staging, spec.member);
    // A regular file and nothing else: never a link out of the directory.
    const info = await lstat(unpacked);
    if (!info.isFile()) {
      throw new Error(`${pkg}@${version} carries no program at ${spec.member}`);
    }
    await chown(
      unpacked,
      process.getuid?.() ?? info.uid,
      process.getgid?.() ?? info.gid,
    );
    await chmod(unpacked, 0o755);
    const answer = await host.run([unpacked, '--version'], {
      timeoutMs: 60_000,
    });
    if (answer.code !== 0 || !answer.stdout.includes(version)) {
      throw new Error(
        `${pkg}@${version} does not run here (--version: ${(answer.stderr || answer.stdout).trim().slice(0, 200)})`,
      );
    }
    await mkdir(join(home, version), { recursive: true, mode: 0o755 });
    await chmod(join(home, version), 0o755);
    await rename(unpacked, program);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await pointAt(link, program, bin);
  await writeInstalled(root, {
    ...installed,
    [harness]: { version, installedAtMs: deps.now() },
  });
  await pruneVersions(home, version);
  return { version, program, installed: true };
}

/** Remove what an install cut short left (its staging directory, named for
 * a process that no longer runs): a program's download is large. */
async function dropStaleStaging(home: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(home);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return;
    throw err;
  }
  for (const name of names) {
    const match = /^\.staging-(\d+)$/.exec(name);
    if (match === null) continue;
    const pid = Number(match[1]);
    if (pid !== process.pid && isRunning(pid)) continue;
    await rm(join(home, name), { recursive: true, force: true });
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it runs, as another account.
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Point `link` at `program`, replacing what it pointed at in one step. */
async function pointAt(
  link: string,
  program: string,
  bin: string,
): Promise<void> {
  const temporary = join(bin, `.${process.pid}.link`);
  await rm(temporary, { force: true });
  await symlink(program, temporary);
  await rename(temporary, link);
}

async function pruneVersions(home: string, current: string): Promise<void> {
  const versions: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of await readdir(home)) {
    if (name === current || name.startsWith('.')) continue;
    try {
      versions.push({ name, mtimeMs: (await stat(join(home, name))).mtimeMs });
    } catch (err) {
      console.warn(`[tale] cannot read ${join(home, name)}:`, err);
    }
  }
  versions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const old of versions.slice(KEEP_VERSIONS - 1)) {
    await rm(join(home, old.name), { recursive: true, force: true });
  }
}

/** Bring every harness Tale installed on the device to the version this
 * release carries: what a device does as it starts on a new release. A
 * failure keeps the version in place and is said, never fatal. */
export async function reconcileInstalledHarnesses(
  root: string,
  deps: HarnessInstallDeps = defaultDeps,
): Promise<void> {
  for (const [harness, entry] of Object.entries(await readInstalled(root))) {
    const version = RAW_HARNESS_VERSIONS[harness];
    if (version === undefined || entry.version === version) continue;
    try {
      await installHarness(root, harness, deps, version);
      console.log(
        `[tale] ${INSTALLABLE[harness]?.name ?? harness} ${version} is installed for this release (was ${entry.version})`,
      );
    } catch (err) {
      console.warn(
        `[tale] keeping ${harness} ${entry.version}: installing ${version} failed:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

/** The name a harness goes by. */
export function harnessName(harness: string): string {
  return INSTALLABLE[harness]?.name ?? harness;
}
