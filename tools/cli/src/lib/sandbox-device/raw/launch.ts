import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import pkg from '../../../../package.json';
import { isDevBuild } from '../../version/self-update';
import {
  deviceRuntime,
  readSandboxDeviceConfig,
  type SandboxDeviceConfig,
  type SandboxDeviceRaw,
} from '../config';
import { agentsBin, reconcileInstalledHarnesses } from './harness-install';
import { realHost, type RawHost } from './host';
import { bunRuntimeArgs, layOutRawRuntime, type RawRuntime } from './runtime';

/**
 * `tale sandbox device run` — a raw device itself, what its service runs: lay
 * out this release's runtime under the device's root and run the sandbox
 * spawner in device mode with the raw backend, in this process
 * (services/sandbox/docs/raw.md). The spawner bundle is imported, not
 * spawned: one process is the device, and its service manager signals it.
 */

/** The system's own program directories, after the harnesses' and the
 * device's: where `bash`, `jq`, `python3` and `git` are. */
export function systemPath(os: NodeJS.Platform): string[] {
  return os === 'darwin'
    ? [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
      ]
    : [
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
        '/usr/local/sbin',
        '/usr/sbin',
        '/sbin',
      ];
}

/** The release this CLI is, as the hub compares it (`dev` for a build that
 * is no release). */
export function deviceVersion(version: string = pkg.version): string {
  return isDevBuild(version) ? 'dev' : version;
}

/** The raw backend's settings for a device (`SANDBOX_RAW`, parsed by
 * services/sandbox/src/backend/raw/raw-config.ts): what its spawner runs
 * with, and what the CLI hands the backend's own tools. */
export function rawBackendConfig(
  raw: Pick<SandboxDeviceRaw, 'root' | 'isolation' | 'slots' | 'path'>,
  runtime: RawRuntime,
  host: Pick<RawHost, 'os' | 'execPath'>,
): string {
  // What Tale installed for the device first (harness-install.ts), then
  // where its owner installed harnesses, then the system's own.
  const path = [
    agentsBin(raw.root),
    ...raw.path,
    ...systemPath(host.os()),
  ].filter((dir, index, all) => all.indexOf(dir) === index);
  return JSON.stringify({
    root: raw.root,
    isolation: raw.isolation,
    slots: raw.slots,
    // runnerd runs as this very binary told to be Bun, with no settings of
    // the workspace it starts in.
    runnerd: [
      host.execPath(),
      ...bunRuntimeArgs(runtime.bunfig),
      runtime.runnerd,
    ],
    runnerdEnv: { BUN_BE_BUN: '1' },
    bin: runtime.bin,
    path,
    claudeSettings: runtime.claudeSettings,
  });
}

/** The spawner's environment for a raw device. */
export function rawSpawnerEnv(
  config: SandboxDeviceConfig,
  configPath: string,
  runtime: RawRuntime,
  host: Pick<RawHost, 'os' | 'execPath'>,
  version: string,
): Record<string, string> {
  const raw = config.raw;
  if (raw === undefined) throw new Error('not a raw device');
  return {
    SANDBOX_BACKEND: 'raw',
    SANDBOX_DEVICE_CONFIG: configPath,
    SANDBOX_TOKEN: config.localToken,
    SANDBOX_MAX_SESSIONS: String(config.maxSessions),
    // Its API answers only its tunnel (in-process); a port the kernel picks
    // never collides with the owner's programs.
    SANDBOX_PORT: '0',
    SANDBOX_SKIP_IMAGE_WARMUP: '1',
    TALE_VERSION: version,
    SANDBOX_RAW: rawBackendConfig(raw, runtime, host),
  };
}

/** One export of a bundle this CLI laid out, as the function it must be. */
async function bundleExport(
  path: string,
  name: string,
): Promise<(...args: unknown[]) => unknown> {
  const module: unknown = await import(path);
  const value =
    module !== null && typeof module === 'object'
      ? Reflect.get(module, name)
      : undefined;
  if (typeof value !== 'function') {
    throw new Error(`${path} has no ${name}: it is not this CLI's runtime`);
  }
  return value as (...args: unknown[]) => unknown;
}

/** The raw backend's own tools (raw-device-tools.ts), from this CLI's
 * runtime laid out under the device's root. */
export interface RawDeviceTools {
  /** End every session of the device and take its slots back. */
  teardown(): Promise<{ sessions: number }>;
  /** The harnesses the device's sessions find. */
  harnesses(): Promise<Array<{ id: string; version: string | null }>>;
}

export async function rawDeviceTools(
  raw: Pick<SandboxDeviceRaw, 'root' | 'isolation' | 'slots' | 'path'>,
  host: Pick<RawHost, 'os' | 'execPath'> = realHost,
): Promise<RawDeviceTools> {
  const runtime = await layOutRawRuntime(
    raw.root,
    deviceVersion(),
    host.execPath(),
  );
  const settings = rawBackendConfig(raw, runtime, host);
  const teardown = await bundleExport(runtime.tools, 'teardownRawDevice');
  const harnesses = await bundleExport(runtime.tools, 'findRawHarnesses');
  return {
    teardown: async () => {
      const result: unknown = await teardown(settings);
      const sessions =
        result !== null && typeof result === 'object'
          ? Reflect.get(result, 'sessions')
          : undefined;
      return { sessions: typeof sessions === 'number' ? sessions : 0 };
    },
    harnesses: async () => {
      const found: unknown = await harnesses(settings);
      if (!Array.isArray(found)) return [];
      return found.flatMap((entry: unknown) => {
        if (entry === null || typeof entry !== 'object') return [];
        const id = Reflect.get(entry, 'id');
        const version = Reflect.get(entry, 'version');
        return typeof id === 'string'
          ? [{ id, version: typeof version === 'string' ? version : null }]
          : [];
      });
    },
  };
}

export async function runRawDevice(
  configPath: string,
  host: RawHost = realHost,
): Promise<void> {
  const config = await readSandboxDeviceConfig(configPath);
  if (config === null) {
    throw new Error(
      `${configPath} holds no device; connect this machine first`,
    );
  }
  if (deviceRuntime(config) !== 'raw' || config.raw === undefined) {
    throw new Error(
      `${configPath} is a Docker device: its spawner runs in a container, not here`,
    );
  }
  if (config.raw.isolation === 'isolated' && !host.isRoot()) {
    throw new Error(
      'this isolated device runs its sessions as its slot accounts, so its service runs as root',
    );
  }
  await mkdir(join(config.raw.root, 'logs'), { recursive: true, mode: 0o700 });
  const version = deviceVersion();
  const runtime = await layOutRawRuntime(
    config.raw.root,
    version,
    host.execPath(),
  );
  // A harness Tale installed follows the release, beside the device's
  // start: the device reports the new version once it is in place.
  void reconcileInstalledHarnesses(config.raw.root).catch((err: unknown) => {
    console.warn(
      '[tale] bringing the installed harnesses up to date failed:',
      err,
    );
  });
  const env = rawSpawnerEnv(config, configPath, runtime, host, version);
  for (const [name, value] of Object.entries(env)) process.env[name] = value;
  // The device reports nothing to an error tracker: the reporter's SDK is
  // not part of its runtime.
  delete process.env.SENTRY_DSN;
  delete process.env.BUN_BE_BUN;
  const run = await bundleExport(runtime.spawner, 'runSpawner');
  await Promise.resolve(run());
}
