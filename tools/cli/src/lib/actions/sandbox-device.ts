import { mkdir, readFile, rm } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';

import {
  CliError,
  ExitCode,
  preconditionError,
  usageError,
} from '../../utils/fail';
import { emitJson } from '../../utils/json-output';
import * as logger from '../../utils/logger';
import { getOutputMode } from '../../utils/output-mode';
import {
  confirm as promptConfirm,
  password as promptPassword,
} from '../../utils/prompt';
import { ensureDocker } from '../docker/ensure-docker';
import type { ExecResult } from '../docker/exec';
import { assertDockerEngineSupported } from '../docker/setup-checks';
import { assertDockerLoop } from '../project/declared-engine';
import { findProject } from '../project/find-project';
import {
  buildSandboxDeviceConfig,
  cliServerUrl,
  defaultMaxSessions,
  deviceRuntime,
  isReleaseVersion,
  readSandboxDeviceConfig,
  sandboxDeviceConfigPath,
  sandboxDeviceHome,
  type SandboxDeviceConfig,
  type SandboxDeviceRaw,
  writeSandboxDeviceConfig,
} from '../sandbox-device/config';
import {
  DEVICE_LOGIN_HARNESSES,
  isLoginHarness,
  listDeviceLogins,
  removeDeviceLogin,
  removeDeviceLogins,
  saveDeviceLogin,
} from '../sandbox-device/logins';
import {
  assertCompiledCli,
  assertRawRemovable,
  finishRawConnect,
  planRawDevice,
  rawJoinPlatform,
  rawLogs,
  rawMaxSessions,
  installRawHarnesses,
  rawStatus,
  removeRawDevice,
  reportRawHarnesses,
  settleBinary,
  settleRawPath,
  settleSlots,
  updateRawDevice,
  type RawConnectOptions,
  type RawPlan,
} from '../sandbox-device/raw/device';
import {
  harnessName,
  installableHarnesses,
  isInstallableHarness,
} from '../sandbox-device/raw/harness-install';
import { realHost, type RawHost } from '../sandbox-device/raw/host';
import {
  assertServiceReady,
  restartService,
} from '../sandbox-device/raw/service';
import {
  describeSandboxDevice,
  deviceWasRemoved,
  type FetchLike,
  joinSandboxDevice,
  leaveSandboxDevice,
  type SandboxDeviceSelf,
  SandboxDeviceServerError,
} from '../sandbox-device/server';
import {
  applyDeviceStack,
  defaultStackDeps,
  dockerReachable,
  readAppliedVersion,
  readStackState,
  readUpdateStatus,
  removeDeviceStack,
  showDeviceLogs,
  type StackDeps,
} from '../sandbox-device/stack';

/**
 * `tale sandbox` — turn this machine into a sandbox device of a Tale
 * organization, and look after it.
 *
 *   connect     trade the join token from Settings → Sandboxes for the
 *               device's own credential, then lay out and start the device's
 *               containers (the sandbox image's `device-apply` helper);
 *   status      the containers, the release, and the server's view;
 *   update      re-lay the stack out at the server's release (the device
 *               also does this by itself when the server is updated);
 *   disconnect  remove the device from its organization and this machine.
 *
 * A device runs on this machine's Docker: `connect` and `update` refuse in a
 * workspace that declares the Incus runtime (design D-35).
 */

export interface SandboxDeviceDeps extends StackDeps {
  home: () => string;
  fetch: FetchLike;
  ensureDocker: () => Promise<{ ok: boolean; detail: string }>;
  hostname: () => string;
  platform: () => { os: string; arch: string };
  sleep: (ms: number) => Promise<void>;
  confirm: (message: string) => Promise<boolean>;
  assumeYes: () => boolean;
  json: () => boolean;
  /** Refuse when the workspace this runs in declares Incus (design D-35). */
  assertDockerWorkspace: () => Promise<void>;
  /** The machine a raw device runs on (raw/host.ts). */
  rawHost: RawHost;
  /** Say which harnesses a raw device's sessions find (raw/device.ts). */
  rawHarnesses: (
    raw: Pick<SandboxDeviceRaw, 'root' | 'isolation' | 'slots' | 'path'>,
  ) => Promise<unknown>;
  /** Run another program with this terminal (the device's own binary);
   * resolves with its exit code. */
  runAttached: (argv: string[], env: Record<string, string>) => Promise<number>;
}

const defaultSandboxDeviceDeps: SandboxDeviceDeps = {
  ...defaultStackDeps,
  home: sandboxDeviceHome,
  fetch: (input, init) => fetch(input, init),
  ensureDocker: async () => {
    const result = await ensureDocker({ assumeYes: getOutputMode().assumeYes });
    return {
      ok: result.status === 'ready' || result.status === 'installed',
      detail: result.detail,
    };
  },
  hostname: osHostname,
  platform: () => ({ os: process.platform, arch: process.arch }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  confirm: (message) => promptConfirm({ message, default: false }),
  assumeYes: () => getOutputMode().assumeYes,
  json: () => getOutputMode().json,
  assertDockerWorkspace: () =>
    assertDockerLoop(findProject(), 'a sandbox device'),
  rawHost: realHost,
  rawHarnesses: (raw) => reportRawHarnesses(raw),
  runAttached: async (argv, env) =>
    await Bun.spawn(argv, {
      stdio: ['inherit', 'inherit', 'inherit'],
      env: { ...process.env, ...env },
    }).exited,
};

const CONNECT_TIMEOUT_MS = 120_000;

/** `studio-mac.local` → `studio-mac`; something printable and short. */
export function deviceNameFrom(hostname: string): string {
  const name = hostname
    .replace(/\.(local|lan|home)$/i, '')
    .replace(/[^\w.-]+/g, '-')
    .slice(0, 64);
  return name === '' ? 'tale-device' : name;
}

async function dockerMachine(
  docker: (args: string[]) => Promise<ExecResult>,
): Promise<{
  cpus: number | null;
  memoryBytes: number | null;
  version: string | null;
}> {
  const res = await docker([
    'info',
    '--format',
    '{{.NCPU}}|{{.MemTotal}}|{{.ServerVersion}}',
  ]);
  if (!res.success) return { cpus: null, memoryBytes: null, version: null };
  const [cpus = '', memory = '', version = ''] = res.stdout.trim().split('|');
  const n = Number(cpus);
  const m = Number(memory);
  return {
    cpus: Number.isFinite(n) && n > 0 ? n : null,
    memoryBytes: Number.isFinite(m) && m > 0 ? m : null,
    version: version === '' ? null : version,
  };
}

/** Refuse an engine that cannot pull Tale's images (zstd-compressed layers)
 * before anything is spent on it: a connect's one-time join token, or an
 * update's release. */
function assertDeviceEngine(
  docker: (args: string[]) => Promise<ExecResult>,
): Promise<void> {
  return assertDockerEngineSupported(async (args) => {
    const res = await docker(args);
    return res.success ? res.stdout : null;
  });
}

function serverFailure(err: unknown, what: string): CliError {
  if (err instanceof SandboxDeviceServerError) {
    if (err.code === 'JOIN_TOKEN_INVALID') {
      return preconditionError(
        'This connect command has expired or was already used.',
        'Copy a new one from Settings → Sandboxes → Add device.',
      );
    }
    return new CliError({
      summary: `${what}: ${err.message}`,
      code: err.status === 0 ? ExitCode.ExternalDep : ExitCode.Generic,
    });
  }
  return new CliError({
    summary: what,
    cause: err instanceof Error ? err : String(err),
  });
}

export interface ConnectOptions {
  url: string;
  token: string;
  /** `raw`: the sessions run directly on this machine, with no container
   * (services/sandbox/docs/raw.md). */
  runtime?: 'docker' | 'raw';
  raw?: RawConnectOptions;
  name?: string;
  maxSessions?: number;
  autoUpdate: boolean;
  dockerSocket?: string;
  /** Development: the URL the device's containers use to reach the site. */
  deviceServerUrl?: string;
  /** Development: explicit images (a local build) instead of a release. */
  images?: SandboxDeviceConfig['images'];
  /** Development: the image tag to run instead of the server's release. */
  imageTag?: string;
}

export async function connectSandboxDevice(
  options: ConnectOptions,
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw usageError(`"${options.url}" is not a URL`, [
      'tale sandbox connect https://your-tale-site --token tsdj_…',
    ]);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw usageError('The Tale site must be an http(s) URL');
  }
  if (!options.token.startsWith('tsdj_')) {
    throw usageError(
      'That is not a device connect token (it starts with tsdj_).',
      'Copy the command from Settings → Sandboxes → Add device.',
    );
  }
  if (options.runtime === 'raw') {
    await connectRawSandboxDevice(url, options, deps);
    return;
  }
  // Before the one-time join token is spent.
  await deps.assertDockerWorkspace();
  const home = deps.home();
  const existing = await readSandboxDeviceConfig(sandboxDeviceConfigPath(home));
  if (existing !== null) {
    throw preconditionError(
      `This machine is already connected as "${existing.name}" to ${cliServerUrl(existing)}.`,
      ['tale sandbox status', 'tale sandbox disconnect   # then connect again'],
    );
  }
  const host = deps.platform();
  if (host.os !== 'linux' && host.os !== 'darwin') {
    throw preconditionError(
      `Sandbox devices run on Linux and macOS; this machine runs ${host.os}.`,
    );
  }

  const docker = await deps.ensureDocker();
  if (!docker.ok) {
    throw preconditionError(`Docker is required: ${docker.detail}`, [
      'Install Docker (https://docs.docker.com/get-docker/), start it, and run the command again.',
    ]);
  }
  await assertDeviceEngine(deps.docker);
  const machine = await dockerMachine(deps.docker);
  const name = deviceNameFrom(options.name ?? deps.hostname());
  const maxSessions =
    options.maxSessions ??
    defaultMaxSessions(machine.cpus, machine.memoryBytes);
  const serverUrl = url.toString().replace(/\/+$/, '');

  logger.step(`Connecting this machine to ${serverUrl} as "${name}"…`);
  let joined;
  try {
    joined = await joinSandboxDevice(
      serverUrl,
      {
        token: options.token,
        name,
        maxSessions,
        platform: {
          os: host.os,
          arch: host.arch,
          cpus: machine.cpus,
          memoryBytes: machine.memoryBytes,
          dockerVersion: machine.version,
        },
      },
      deps.fetch,
    );
  } catch (err) {
    throw serverFailure(err, 'Could not connect this machine');
  }

  const version = options.imageTag ?? joined.serverVersion;
  const hasImages = options.images?.sandbox !== undefined;
  if (!isReleaseVersion(version) && !hasImages) {
    try {
      await leaveSandboxDevice(serverUrl, joined.deviceSecret, deps.fetch);
    } catch (cleanupError) {
      logger.warn(
        `Could not revoke the development device registration: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    throw preconditionError(
      `The server runs a development build (${version || 'unknown'}), which publishes no images to follow.`,
      [
        'tale sandbox update --image-tag <release>',
        'or run a released Tale server, then: tale sandbox update',
      ],
    );
  }
  const config = buildSandboxDeviceConfig(joined, {
    stateDir: home,
    maxSessions,
    host: { os: host.os, arch: host.arch, hostname: deps.hostname() },
    autoUpdate: options.autoUpdate,
    cliServerUrl: serverUrl,
    ...(options.deviceServerUrl !== undefined
      ? { deviceServerUrl: options.deviceServerUrl }
      : {}),
    ...(options.images !== undefined ? { images: options.images } : {}),
    ...(options.dockerSocket !== undefined
      ? { dockerSocket: options.dockerSocket }
      : {}),
  });
  await writeSandboxDeviceConfig(config, sandboxDeviceConfigPath(home));

  logger.step(
    `Starting the sandbox device (Tale ${version}). The first start downloads the sandbox images, which can take a few minutes…`,
  );
  try {
    await applyDeviceStack(
      config,
      sandboxDeviceConfigPath(home),
      version,
      deps,
    );
  } catch (err) {
    throw new CliError({
      summary:
        'The machine is registered, but its sandbox containers did not start.',
      cause: err instanceof Error ? err : String(err),
      next: [
        'tale sandbox update       # try again',
        'tale sandbox logs',
        'tale sandbox disconnect   # undo',
      ],
    });
  }

  await waitForDevice(serverUrl, config, name, maxSessions, deps, 'docker');
}

/** Wait until the device the server let join has dialled its hub. */
async function waitForDevice(
  serverUrl: string,
  config: SandboxDeviceConfig,
  name: string,
  maxSessions: number,
  deps: SandboxDeviceDeps,
  runtime: 'docker' | 'raw',
): Promise<void> {
  logger.step('Waiting for the device to reach the server…');
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  let self: SandboxDeviceSelf | null = null;
  while (Date.now() < deadline) {
    try {
      self = await describeSandboxDevice(
        serverUrl,
        config.deviceSecret,
        deps.fetch,
      );
      if (self.connected) break;
    } catch (err) {
      logger.debug(
        `device status not available yet: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await deps.sleep(2_000);
  }
  if (self?.connected !== true) {
    logger.warn(
      'The device started but has not reached the server yet. It keeps trying in the background.',
    );
    logger.info('See what it is doing: tale sandbox logs --follow');
    return;
  }
  logger.success(
    `"${name}" is connected${self.organizationName ? ` to ${self.organizationName}` : ''}. It runs up to ${maxSessions} sandbox${maxSessions === 1 ? '' : 'es'} at a time${runtime === 'raw' ? ' directly on this machine' : ''}, keeps running after restarts${config.autoUpdate ? ' and updates itself when Tale is updated' : ''}.`,
  );
  logger.info('Check it any time: tale sandbox status');
}

/**
 * `connect --runtime raw`: a device whose sessions run directly on this
 * machine. Settles everything that can fail before it spends the join token
 * (isolation, directory, slot accounts, the binary), joins, writes the
 * config and starts the device's service — or, with `--no-service`, leaves
 * running `tale sandbox device run` to whoever manages the machine.
 */
async function connectRawSandboxDevice(
  url: URL,
  options: ConnectOptions,
  deps: SandboxDeviceDeps,
): Promise<void> {
  const host = deps.rawHost;
  if (host.os() !== 'linux' && host.os() !== 'darwin') {
    throw preconditionError(
      `Sandbox devices run on Linux and macOS; this machine runs ${host.os()}.`,
    );
  }
  assertCompiledCli();
  const rawOptions: RawConnectOptions = options.raw ?? { service: true };
  const planned = planRawDevice(rawOptions, host, deps.home());
  const existing = await readSandboxDeviceConfig(
    sandboxDeviceConfigPath(planned.root),
  );
  if (existing !== null) {
    throw preconditionError(
      `This machine is already connected as "${existing.name}" to ${cliServerUrl(existing)}.`,
      ['tale sandbox status', 'tale sandbox disconnect   # then connect again'],
    );
  }
  // Before the one-time join token is spent, and before the machine changes.
  await assertServiceReady(planned.service, host);
  const plan: RawPlan = {
    ...planned,
    path: await settleRawPath(rawOptions, planned, host),
  };
  const requested = rawMaxSessions(
    options.maxSessions,
    plan,
    rawOptions.slots?.length ?? null,
  );
  await mkdir(plan.root, {
    recursive: true,
    mode: plan.isolation === 'isolated' ? 0o711 : 0o700,
  });
  const slots = await settleSlots(rawOptions, plan, requested, host);
  const maxSessions =
    plan.isolation === 'isolated'
      ? Math.min(requested, slots.slots.length)
      : requested;
  const binary = await settleBinary(rawOptions, plan.root, host);
  await installRawHarnesses(plan.root, rawOptions.install ?? [], {
    connecting: true,
  });
  await deps.rawHarnesses({
    root: plan.root,
    isolation: plan.isolation,
    slots: slots.slots,
    path: plan.path,
  });
  const name = deviceNameFrom(options.name ?? deps.hostname());
  const serverUrl = url.toString().replace(/\/+$/, '');
  logger.step(
    `Connecting this machine to ${serverUrl} as "${name}" — its sandboxes run directly on it (${plan.isolation})…`,
  );
  let joined;
  try {
    joined = await joinSandboxDevice(
      serverUrl,
      {
        token: options.token,
        name,
        maxSessions,
        platform: rawJoinPlatform(plan, host),
      },
      deps.fetch,
    );
  } catch (err) {
    throw serverFailure(err, 'Could not connect this machine');
  }
  const config = await finishRawConnect(
    joined,
    plan,
    { ...slots, binary },
    {
      maxSessions,
      autoUpdate: options.autoUpdate,
      cliServerUrl: serverUrl,
      hostname: deps.hostname(),
    },
    host,
  );
  if (plan.service === 'none') {
    logger.success(
      `"${name}" joined. Run its service with: ${binary} sandbox device run --config ${sandboxDeviceConfigPath(plan.root)}`,
    );
    return;
  }
  await waitForDevice(serverUrl, config, name, maxSessions, deps, 'raw');
}

export interface SandboxDeviceStatusReport {
  connected: boolean;
  configured: boolean;
  name?: string;
  server?: string;
  organization?: string | null;
  serverReachable?: boolean;
  removedFromOrganization?: boolean;
  appliedVersion?: string | null;
  serverVersion?: string | null;
  containers?: {
    sandbox: string;
    egress: string;
  };
  runningSandboxes?: number;
  maxSessions?: number;
  update?: {
    state: string;
    targetVersion: string | null;
    error: string | null;
  } | null;
  /** `raw`: the device runs its sandboxes on this machine. */
  runtime?: 'docker' | 'raw';
  isolation?: 'isolated' | 'shared' | null;
  service?: { kind: string; running: boolean | null };
}

function containerLabel(
  state: { status: string; health: string | null } | null,
): string {
  if (state === null) return 'missing';
  return state.health ? `${state.status} (${state.health})` : state.status;
}

export async function sandboxDeviceStatus(
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<SandboxDeviceStatusReport> {
  const config = await readSandboxDeviceConfig(
    sandboxDeviceConfigPath(deps.home()),
  );
  if (config === null) {
    const report: SandboxDeviceStatusReport = {
      connected: false,
      configured: false,
    };
    if (deps.json()) emitJson('sandbox status', report);
    else {
      logger.info('This machine is not connected to a Tale organization.');
      logger.info(
        'Add it from Settings → Sandboxes → Add device, which gives you the command to run here.',
      );
    }
    return report;
  }
  if (deviceRuntime(config) === 'raw') {
    return await rawSandboxDeviceStatus(config, deps);
  }
  const [stack, appliedVersion, update] = await Promise.all([
    readStackState(deps),
    readAppliedVersion(config.stateDir),
    readUpdateStatus(config.stateDir),
  ]);
  let self: SandboxDeviceSelf | null = null;
  let serverReachable = true;
  let removed = false;
  try {
    self = await describeSandboxDevice(
      cliServerUrl(config),
      config.deviceSecret,
      deps.fetch,
    );
  } catch (err) {
    if (deviceWasRemoved(err)) {
      removed = true;
    } else {
      serverReachable = false;
      logger.debug(
        `server status unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const report: SandboxDeviceStatusReport = {
    connected: self?.connected === true,
    configured: true,
    name: config.name,
    server: cliServerUrl(config),
    organization: self?.organizationName ?? null,
    serverReachable,
    removedFromOrganization: removed,
    appliedVersion,
    serverVersion: self?.serverVersion ?? null,
    containers: {
      sandbox: containerLabel(stack.sandbox),
      egress: containerLabel(stack.egress),
    },
    runningSandboxes: stack.sessions,
    maxSessions: config.maxSessions,
    update,
  };
  if (deps.json()) {
    emitJson('sandbox status', report);
    return report;
  }
  logger.header(`Sandbox device "${config.name}"`);
  logger.table([
    ['Server', report.server ?? ''],
    ['Organization', report.organization ?? '—'],
    [
      'Connection',
      removed
        ? 'removed from its organization'
        : !serverReachable
          ? 'server unreachable'
          : report.connected
            ? 'connected'
            : 'not connected',
    ],
    ['Release', appliedVersion ?? '—'],
    ['Server release', report.serverVersion ?? '—'],
    ['Sandboxes running', `${stack.sessions} of up to ${config.maxSessions}`],
    ['Device container', report.containers?.sandbox ?? ''],
    ['Egress container', report.containers?.egress ?? ''],
  ]);
  if (update?.state === 'failed') {
    logger.warn(
      `The last automatic update (to ${update.targetVersion ?? '?'}) failed: ${update.error ?? 'unknown error'}. Run: tale sandbox update`,
    );
  }
  if (removed) {
    logger.warn(
      'The organization removed this device. Run tale sandbox disconnect to clean up this machine.',
    );
  }
  return report;
}

/** `tale sandbox status` of a raw device: its service and sessions here,
 * and the server's view. */
async function rawSandboxDeviceStatus(
  config: SandboxDeviceConfig,
  deps: SandboxDeviceDeps,
): Promise<SandboxDeviceStatusReport> {
  const local = await rawStatus(config, deps.rawHost);
  let self: SandboxDeviceSelf | null = null;
  let serverReachable = true;
  let removed = false;
  try {
    self = await describeSandboxDevice(
      cliServerUrl(config),
      config.deviceSecret,
      deps.fetch,
    );
  } catch (err) {
    if (deviceWasRemoved(err)) removed = true;
    else {
      serverReachable = false;
      logger.debug(
        `server status unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const raw = config.raw;
  const report: SandboxDeviceStatusReport = {
    connected: self?.connected === true,
    configured: true,
    name: config.name,
    server: cliServerUrl(config),
    organization: self?.organizationName ?? null,
    serverReachable,
    removedFromOrganization: removed,
    appliedVersion: null,
    serverVersion: self?.serverVersion ?? null,
    runningSandboxes: local.sessions,
    maxSessions: config.maxSessions,
    update: local.update,
    runtime: 'raw',
    isolation: raw?.isolation ?? null,
    service: {
      kind: local.service,
      running: local.running,
    },
  };
  if (deps.json()) {
    emitJson('sandbox status', report);
    return report;
  }
  logger.header(`Sandbox device "${config.name}"`);
  logger.table([
    ['Server', report.server ?? ''],
    ['Organization', report.organization ?? '—'],
    [
      'Connection',
      removed
        ? 'removed from its organization'
        : !serverReachable
          ? 'server unreachable'
          : report.connected
            ? 'connected'
            : 'not connected',
    ],
    [
      'Runs sandboxes',
      raw?.isolation === 'isolated'
        ? `on this machine, each as its own account (${raw.slots.length} slots)`
        : 'on this machine, as this account',
    ],
    ['Directory', raw?.root ?? config.stateDir],
    ['Server release', report.serverVersion ?? '—'],
    ['Sandboxes running', `${local.sessions} of up to ${config.maxSessions}`],
    [
      'Service',
      local.service === 'none'
        ? 'run by whoever manages this machine'
        : local.running === true
          ? 'running'
          : local.running === false
            ? 'not running'
            : 'unknown',
    ],
  ]);
  if (local.update?.state === 'failed') {
    logger.warn(
      `The last automatic update (to ${local.update.targetVersion ?? '?'}) failed: ${local.update.error ?? 'unknown error'}. Run: ${raw?.binary ?? 'tale'} sandbox update`,
    );
  }
  if (removed) {
    logger.warn(
      'The organization removed this device. Run tale sandbox disconnect to clean up this machine.',
    );
  }
  return report;
}

export async function updateSandboxDevice(
  options: {
    imageTag?: string;
    /** A raw device: the release to move to (the device names its hub's). */
    to?: string;
    /** The device itself asked (raw): record the outcome for it. */
    fromDevice?: boolean;
    /** The device's config, where it is not in the device home. */
    configPath?: string;
  },
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<void> {
  const path = options.configPath ?? sandboxDeviceConfigPath(deps.home());
  const config = await readSandboxDeviceConfig(path);
  if (config === null) {
    throw preconditionError('This machine is not connected to Tale.', [
      'tale sandbox connect <site> --token <token>',
    ]);
  }
  if (deviceRuntime(config) === 'raw') {
    let version = options.to;
    if (version === undefined) {
      try {
        version = (
          await describeSandboxDevice(
            cliServerUrl(config),
            config.deviceSecret,
            deps.fetch,
          )
        ).serverVersion;
      } catch (err) {
        throw serverFailure(err, 'Could not ask the server for its release');
      }
    }
    await updateRawDevice(
      config,
      version,
      { fromDevice: options.fromDevice === true },
      deps.rawHost,
    );
    return;
  }
  await deps.assertDockerWorkspace();
  let self: SandboxDeviceSelf | null = null;
  try {
    self = await describeSandboxDevice(
      cliServerUrl(config),
      config.deviceSecret,
      deps.fetch,
    );
  } catch (err) {
    // An explicit release needs nothing from the server.
    if (options.imageTag === undefined) {
      throw serverFailure(err, 'Could not ask the server for its release');
    }
    logger.warn(
      `Could not reach the server (${err instanceof Error ? err.message : String(err)}); keeping this device's sandbox addresses.`,
    );
  }
  const version = options.imageTag ?? self?.serverVersion ?? '';
  // The addresses sessions call can change after the device joined (the
  // operator moved the backend or the gateway): take the server's current
  // ones, which the stack below lays out.
  let current = config;
  if (
    self !== null &&
    self.relays !== null &&
    JSON.stringify(self.relays) !== JSON.stringify(config.relays)
  ) {
    current = { ...config, relays: self.relays };
    await writeSandboxDeviceConfig(current, path);
    logger.info("Took the server's current sandbox addresses.");
  }
  if (!isReleaseVersion(version) && config.images?.sandbox === undefined) {
    throw preconditionError(
      `The server runs a development build (${version || 'unknown'}), which publishes no images to follow.`,
      ['tale sandbox update --image-tag <release>'],
    );
  }
  await assertDeviceEngine(deps.docker);
  logger.step(`Updating the sandbox device to Tale ${version}…`);
  await applyDeviceStack(current, path, version, deps);
  logger.success(`The sandbox device runs Tale ${version}.`);
}

export async function disconnectSandboxDevice(
  options: { keepData: boolean; force: boolean },
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<void> {
  const path = sandboxDeviceConfigPath(deps.home());
  const config = await readSandboxDeviceConfig(path);
  if (config === null) {
    logger.info('This machine is not connected to a Tale organization.');
    return;
  }
  if (!options.force && !deps.assumeYes()) {
    const consequence = options.keepData
      ? 'Its sandboxes stop; their workspaces stay on this machine.'
      : 'Its sandboxes stop and their workspaces are deleted from this machine.';
    const ok = await deps.confirm(
      `Disconnect "${config.name}" from ${cliServerUrl(config)}? ${consequence}`,
    );
    if (!ok) {
      logger.info('Nothing changed.');
      return;
    }
  }
  const raw = deviceRuntime(config) === 'raw';
  // Nothing changes unless the device's sessions can be ended too, and its
  // service stopped: refused here, before it leaves its organization.
  if (raw) {
    assertRawRemovable(config, deps.rawHost);
    await assertServiceReady(
      config.raw?.service ?? 'none',
      deps.rawHost,
      'disconnect',
    );
  }
  // Nothing changes unless the device's containers can go too: they restart
  // with Docker, and without their config they would be stranded.
  if (!raw && !(await dockerReachable(deps))) {
    throw preconditionError(
      'Docker is not running, so the sandbox device cannot be stopped. Nothing changed.',
      ['Start Docker, then run `tale sandbox disconnect` again.'],
    );
  }
  try {
    await leaveSandboxDevice(
      cliServerUrl(config),
      config.deviceSecret,
      deps.fetch,
    );
    logger.success('Removed the device from its organization.');
  } catch (err) {
    if (deviceWasRemoved(err)) {
      logger.info('The organization had already removed this device.');
    } else {
      logger.warn(
        `Could not reach the server (${err instanceof Error ? err.message : String(err)}). An admin can remove "${config.name}" in Settings → Sandboxes → Devices.`,
      );
    }
  }
  if (raw) {
    await removeRawDevice(config, { keepData: options.keepData }, deps.rawHost);
    logger.success('Stopped the sandbox device and every sandbox it ran.');
    logger.info(
      options.keepData
        ? `Workspaces kept in ${config.raw?.root ?? config.stateDir}/sessions.`
        : `Removed ${config.raw?.root ?? config.stateDir}.`,
    );
    return;
  }
  const { containers } = await removeDeviceStack(
    config,
    { purgeData: !options.keepData },
    deps,
  );
  logger.success(
    `Stopped the sandbox device (${containers} container${containers === 1 ? '' : 's'} removed).`,
  );
  if (options.keepData) {
    // The credential is dead either way, and the device's sign-ins are no
    // workspace: keep only the workspaces.
    await rm(path, { force: true });
    await removeDeviceLogins(config.stateDir);
    logger.info(`Workspaces kept in ${config.stateDir}/sessions.`);
  } else {
    logger.info(`Removed ${config.stateDir}.`);
  }
}

export async function sandboxDeviceLogs(
  options: { follow: boolean; tail: number },
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<void> {
  const config = await readSandboxDeviceConfig(
    sandboxDeviceConfigPath(deps.home()),
  );
  if (config === null) {
    throw preconditionError('This machine is not connected to Tale.');
  }
  const code =
    deviceRuntime(config) === 'raw'
      ? await rawLogs(config, options)
      : await showDeviceLogs(options, deps);
  if (code !== 0) {
    throw preconditionError(
      'The device container is not there.',
      'tale sandbox update   # lays the device out again',
    );
  }
}

/**
 * `tale sandbox install <harness>`: Tale installs a harness for a connected
 * raw device's sessions (raw/harness-install.ts), at the version this release
 * carries, then has the device report it now (its service starts again; the
 * sessions run on).
 */
export async function installSandboxHarness(
  harness: string,
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<void> {
  if (!isInstallableHarness(harness)) {
    throw usageError(
      `Tale installs ${installableHarnesses().join(', ')} for a device; not ${harness}.`,
    );
  }
  const config = await readSandboxDeviceConfig(
    sandboxDeviceConfigPath(deps.home()),
  );
  if (config === null) {
    throw preconditionError('This machine is not connected to Tale.', [
      'tale sandbox connect <site> --token <token> --runtime raw --install claude-code',
    ]);
  }
  const raw = config.raw;
  if (deviceRuntime(config) !== 'raw' || raw === undefined) {
    throw preconditionError(
      "A Docker device's sandboxes run the harnesses its image carries; Tale installs harnesses only for a device that runs them on the machine.",
    );
  }
  if (raw.isolation === 'isolated' && !deps.rawHost.isRoot()) {
    throw preconditionError(
      'This device runs each sandbox as an account of its own; only root installs a harness for them.',
      [`sudo tale sandbox install ${harness}`],
    );
  }
  // The device's own binary installs, at the version its release carries
  // (the one it moves the harness to as it starts), not this CLI's.
  if (deps.rawHost.execPath() !== raw.binary) {
    const code = await deps.runAttached(
      [raw.binary, 'sandbox', 'install', harness],
      { TALE_SANDBOX_HOME: raw.root },
    );
    if (code !== 0) {
      throw new CliError({
        summary: `The device's own tale (${raw.binary}) did not install ${harnessName(harness)}.`,
        code: ExitCode.Generic,
      });
    }
    return;
  }
  await installRawHarnesses(raw.root, [harness], { connecting: false });
  if (raw.service !== 'none') {
    await restartService(raw.service, deps.rawHost);
    logger.success(
      `The device runs ${harnessName(harness)} for its sandboxes; Settings → Sandboxes shows it once the device reconnects.`,
    );
  } else {
    logger.success(
      `${harnessName(harness)} is in place; the device reports it within ten minutes, or when it starts again.`,
    );
  }
}

// ── Sign-ins ──────────────────────────────────────────────────────────────

/** The connected device's home, or a refusal: a sign-in belongs to a device. */
async function connectedHome(deps: SandboxDeviceDeps): Promise<string> {
  const home = deps.home();
  const config = await readSandboxDeviceConfig(sandboxDeviceConfigPath(home));
  if (config === null) {
    throw preconditionError('This machine is not connected to Tale.', [
      'tale sandbox connect <site> --token <token>',
    ]);
  }
  return config.stateDir;
}

/**
 * `tale sandbox login <harness>`: keep a harness's sign-in on this device.
 * Runs the organization starts on "Sign-in on a sandbox device" use it on
 * this machine; it never leaves the machine (the device swaps it into each
 * turn). The token comes from `--token-file`, standard input, or a hidden
 * prompt — never the command line.
 */
export async function loginSandboxDevice(
  harness: string,
  options: { tokenFile?: string },
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<void> {
  if (!isLoginHarness(harness)) {
    throw usageError(
      `A device can hold a sign-in for ${Object.keys(DEVICE_LOGIN_HARNESSES).join(', ')}; not for ${harness}.`,
    );
  }
  const home = await connectedHome(deps);
  const help = DEVICE_LOGIN_HARNESSES[harness];
  let token: string;
  if (options.tokenFile !== undefined) {
    token = await readFile(options.tokenFile, 'utf8');
  } else if (!process.stdin.isTTY) {
    token = await new Response(Bun.stdin.stream()).text();
  } else {
    logger.info(help?.how ?? '');
    token = await promptPassword({
      message: `${help?.name ?? harness} sign-in token`,
    });
  }
  try {
    await saveDeviceLogin(home, harness, token);
  } catch (err) {
    throw usageError(err instanceof Error ? err.message : String(err));
  }
  logger.success(
    `This device keeps a ${help?.name ?? harness} sign-in. Runs on a device sign-in can start here; the token stays on this machine.`,
  );
}

export async function logoutSandboxDevice(
  harness: string,
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<void> {
  const home = await connectedHome(deps);
  if (await removeDeviceLogin(home, harness)) {
    logger.success(`Removed this device's ${harness} sign-in.`);
  } else {
    logger.info(`This device holds no ${harness} sign-in.`);
  }
}

export async function listSandboxDeviceLogins(
  deps: SandboxDeviceDeps = defaultSandboxDeviceDeps,
): Promise<void> {
  const home = await connectedHome(deps);
  const logins = await listDeviceLogins(home);
  if (deps.json()) {
    emitJson('sandbox logins', { logins });
    return;
  }
  if (logins.length === 0) {
    logger.info(
      'This device holds no sign-in. Add one: tale sandbox login claude-code',
    );
    return;
  }
  logger.table(
    logins.map((login) => [
      DEVICE_LOGIN_HARNESSES[login.harness]?.name ?? login.harness,
      `since ${new Date(login.addedAtMs).toISOString().slice(0, 10)}`,
    ]),
  );
}
