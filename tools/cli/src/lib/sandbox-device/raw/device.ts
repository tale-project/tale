import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { cpus as osCpus, totalmem } from 'node:os';
import { join } from 'node:path';

import { CliError, preconditionError, usageError } from '../../../utils/fail';
import * as logger from '../../../utils/logger';
import {
  commitInstall,
  installBinary,
  resolveRelease,
  rollbackInstall,
} from '../../version/self-update';
import {
  buildSandboxDeviceConfig,
  defaultIsolatedRoot,
  defaultMaxSessions,
  isReleaseVersion,
  sandboxDeviceConfigPath,
  type SandboxDeviceConfig,
  type SandboxDeviceJoinAnswer,
  type SandboxDeviceRaw,
  writeSandboxDeviceConfig,
} from '../config';
import { readUpdateStatus } from '../stack';
import {
  makeSlotAccounts,
  readAccount,
  removeSlotAccounts,
  type SlotAccount,
} from './accounts';
import {
  harnessName,
  installableHarnesses,
  installHarness,
  isInstallableHarness,
} from './harness-install';
import { must, realHost, type RawHost } from './host';
import { deviceVersion, rawDeviceTools, type RawDeviceTools } from './launch';
import {
  installService,
  logCommand,
  removeService,
  restartService,
  serviceKindFor,
  type RawServiceKind,
} from './service';

/**
 * A raw sandbox device — one that runs its sessions directly on this machine,
 * with no container (services/sandbox/docs/raw.md): what `tale sandbox
 * connect --runtime raw` sets up and the other `tale sandbox` verbs look
 * after. The join, the server's view and the relays are a Docker device's
 * (actions/sandbox-device.ts); what differs is here: the slot accounts, the
 * device's own `tale` binary, its service, and its update.
 */

/** Where an isolated device's harnesses are installed by default (the
 * prefix hostkit installs them under), before the system's own. */
const DEFAULT_ISOLATED_PATH = ['/opt/tale-agents/bin'];

/** A path a session's view carries verbatim: no space or quote. */
const PLAIN_PATH = /^\/[A-Za-z0-9._~/+@%-]*[A-Za-z0-9._~+@%-]$/;

export interface RawConnectOptions {
  /** Harnesses Tale installs for the device before it joins
   * (harness-install.ts), for a machine that has none of its own. */
  install?: string[];
  isolation?: 'isolated' | 'shared';
  /** Existing accounts to run sessions as (isolated; made by the machine's
   * manager). Absent: `connect` makes one per session. */
  slots?: string[];
  root?: string;
  /** Where harnesses are installed (each before the system's PATH). */
  path?: string[];
  /** The `tale` binary the device runs from (hostkit installs one). Absent:
   * a copy of this one, in the device's root. */
  binary?: string;
  /** Write no service: the caller runs `tale sandbox device run` itself. */
  service: boolean;
}

/** What a raw connect settles before it spends the join token. */
export interface RawPlan {
  isolation: 'isolated' | 'shared';
  root: string;
  path: string[];
  service: RawServiceKind;
  machine: { cpus: number | null; memoryBytes: number | null };
}

export function planRawDevice(
  options: RawConnectOptions,
  host: Pick<RawHost, 'isRoot' | 'os'>,
  stateDir: string,
): RawPlan {
  const isolation =
    options.isolation ?? (host.isRoot() ? 'isolated' : 'shared');
  if (isolation === 'isolated' && !host.isRoot()) {
    throw preconditionError(
      'An isolated raw device runs each sandbox as an account of its own, which takes root.',
      [
        'sudo tale sandbox connect … --runtime raw',
        'or: tale sandbox connect … --runtime raw --isolation shared   # every sandbox runs as you',
      ],
    );
  }
  if (isolation === 'shared' && host.isRoot()) {
    throw preconditionError(
      'A shared raw device runs every sandbox as the account that connects it, and never as root.',
      ['Connect it as an ordinary account, or choose --isolation isolated.'],
    );
  }
  const root =
    options.root ??
    (isolation === 'isolated' ? defaultIsolatedRoot(host.os()) : stateDir);
  if (!PLAIN_PATH.test(root)) {
    throw usageError(
      `The device's directory must be a plain absolute path (letters, digits and ._~+@%- only): ${root}`,
      'Pass another with --root.',
    );
  }
  if (options.slots !== undefined && isolation !== 'isolated') {
    throw usageError('--slot names the accounts of an isolated device.');
  }
  for (const harness of options.install ?? []) {
    if (!isInstallableHarness(harness)) {
      throw usageError(
        `Tale installs ${installableHarnesses().join(', ')} for a device; not ${harness}.`,
        'Install it yourself where the sandboxes find it (see --path).',
      );
    }
  }
  for (const dir of options.path ?? []) {
    if (!dir.startsWith('/') || dir.includes(':')) {
      throw usageError(
        `--path takes absolute directories without ':' (got ${dir}).`,
      );
    }
  }
  const path =
    options.path ??
    (isolation === 'isolated' ? DEFAULT_ISOLATED_PATH : sharedPath(host.os()));
  const cores = osCpus().length;
  const memory = totalmem();
  return {
    isolation,
    root,
    path,
    service: options.service ? serviceKindFor(host.os(), isolation) : 'none',
    machine: {
      cpus: cores > 0 ? cores : null,
      memoryBytes: memory > 0 ? memory : null,
    },
  };
}

/** Where a shared device's owner usually has harnesses: the user's own
 * install directories, before the system's. */
function sharedPath(os: NodeJS.Platform): string[] {
  const home = process.env.HOME ?? '';
  const own =
    home === ''
      ? []
      : [
          join(home, '.local', 'bin'),
          join(home, '.bun', 'bin'),
          join(home, '.npm-global', 'bin'),
        ];
  return [
    ...own.filter((dir) => PLAIN_PATH.test(dir)),
    ...(os === 'darwin' ? ['/opt/homebrew/bin'] : []),
  ];
}

/** How many directories a device's PATH may take from its owner's login
 * shell: the backend takes at most 64 (raw-config.ts), and the system's own
 * come after them. */
const MAX_PATH_DIRS = 56;
const PATH_MARKER = '__TALE_SESSION_PATH__';

/**
 * The PATH this account's terminal has: its login shell, started as a
 * terminal starts it (login and interactive, so the profile and rc files that
 * put nvm, Homebrew, pyenv, … on PATH run), asked once. Where a harness its
 * owner installed is, and what that harness itself runs on (`node` for one
 * npm installed). Null when the shell gives no answer in time.
 */
export async function loginShellPath(host: RawHost): Promise<string[] | null> {
  const shell = host.shell();
  if (shell === null || !host.exists(shell)) return null;
  const fish = /(^|\/)fish$/.test(shell);
  const script = fish
    ? `printf '%s%s%s\\n' ${PATH_MARKER} (string join : $PATH) ${PATH_MARKER}`
    : `printf '%s%s%s\\n' ${PATH_MARKER} "$PATH" ${PATH_MARKER}`;
  let answer: { code: number; stdout: string };
  try {
    answer = await host.run([shell, '-l', '-i', '-c', script], {
      timeoutMs: 15_000,
    });
  } catch (err) {
    logger.debug(
      `${shell} gave no PATH: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  const match = new RegExp(`${PATH_MARKER}(.*)${PATH_MARKER}`).exec(
    answer.stdout,
  );
  if (match === null) return null;
  return (match[1] ?? '').split(':').filter((dir) => dir.startsWith('/'));
}

/** Where a device's sessions look for harnesses: `--path` as given; on a
 * shared device without it, the directories of its owner's own login PATH
 * (so the harnesses the owner runs are the ones its sandboxes run, with
 * what they need), then the usual install directories. */
export async function settleRawPath(
  options: RawConnectOptions,
  plan: RawPlan,
  host: RawHost,
): Promise<string[]> {
  if (options.path !== undefined || plan.isolation === 'isolated') {
    return plan.path;
  }
  const own = await loginShellPath(host);
  if (own === null) {
    logger.warn(
      "Could not read your login shell's PATH; the sandboxes look for harnesses in " +
        `${plan.path.join(', ') || 'the system directories'}. Name others with --path.`,
    );
    return plan.path;
  }
  const out: string[] = [];
  for (const dir of [...own, ...plan.path]) {
    if (out.length >= MAX_PATH_DIRS) break;
    if (out.includes(dir) || dir.includes(':')) continue;
    // Never the device's own directory: its sessions live there.
    if (dir === plan.root || dir.startsWith(`${plan.root}/`)) continue;
    if (!host.exists(dir)) continue;
    out.push(dir);
  }
  return out;
}

/** The device's slot accounts: the ones named, or one per session made now. */
export async function settleSlots(
  options: RawConnectOptions,
  plan: RawPlan,
  maxSessions: number,
  host: RawHost,
): Promise<{ slots: SlotAccount[]; made: boolean }> {
  if (plan.isolation === 'shared') return { slots: [], made: false };
  if (options.slots !== undefined && options.slots.length > 0) {
    const slots: SlotAccount[] = [];
    for (const user of options.slots) slots.push(await readAccount(host, user));
    if (slots.length < maxSessions) {
      throw usageError(
        `An isolated device runs one sandbox per slot account: --max-sessions ${maxSessions} needs ${maxSessions} --slot accounts, not ${slots.length}.`,
      );
    }
    return { slots, made: false };
  }
  logger.step(
    `Making ${maxSessions} slot account${maxSessions === 1 ? '' : 's'} for the sandboxes…`,
  );
  return {
    slots: await makeSlotAccounts(host, plan.root, maxSessions),
    made: true,
  };
}

/** The `tale` binary the device runs from: the one given, or a copy of this
 * one in the device's root, which neither the user's own `tale update` nor
 * anyone but the device's owner can change. */
export async function settleBinary(
  options: RawConnectOptions,
  root: string,
  host: RawHost,
): Promise<string> {
  if (options.binary !== undefined) {
    if (!options.binary.startsWith('/')) {
      throw usageError('--binary takes an absolute path.');
    }
    return options.binary;
  }
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true, mode: 0o755 });
  await chmod(bin, 0o755);
  const target = join(bin, 'tale');
  const staging = `${target}.${process.pid}.new`;
  await copyFile(host.execPath(), staging);
  await chmod(staging, 0o755);
  await rename(staging, target);
  return target;
}

/** Install the harnesses `--install` names for the device's sessions, each
 * at the version this release carries, before the device joins. */
export async function installRawHarnesses(
  root: string,
  harnesses: readonly string[],
  options: { connecting: boolean },
  install: (
    root: string,
    harness: string,
  ) => Promise<{ version: string; installed: boolean }> = installHarness,
): Promise<void> {
  for (const harness of harnesses) {
    logger.step(`Installing ${harnessName(harness)} for the sandboxes…`);
    let result: { version: string; installed: boolean };
    try {
      result = await install(root, harness);
    } catch (err) {
      throw new CliError({
        summary: options.connecting
          ? `Could not install ${harnessName(harness)}, so the machine did not join (its connect command still works).`
          : `Could not install ${harnessName(harness)}; the device keeps what it had.`,
        cause: err instanceof Error ? err : String(err),
      });
    }
    logger.info(
      result.installed
        ? `Installed ${harnessName(harness)} ${result.version}.`
        : `${harnessName(harness)} ${result.version} is installed already.`,
    );
  }
}

/** The harnesses the platform knows by name, as `connect` reports them. */
const HARNESS_NAMES: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  pi: 'Pi',
  'qwen-code': 'Qwen Code',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
  cursor: 'Cursor',
};

/** Say which harnesses the device's sessions will find, as the device finds
 * them (as their account, on their PATH), before `connect` spends its token:
 * a device with none takes no runs. */
export async function reportRawHarnesses(
  raw: Pick<SandboxDeviceRaw, 'root' | 'isolation' | 'slots' | 'path'>,
  tools: (
    raw: Pick<SandboxDeviceRaw, 'root' | 'isolation' | 'slots' | 'path'>,
  ) => Promise<Pick<RawDeviceTools, 'harnesses'>> = rawDeviceTools,
): Promise<Array<{ id: string; version: string | null }>> {
  let found: Array<{ id: string; version: string | null }>;
  try {
    found = await (await tools(raw)).harnesses();
  } catch (err) {
    logger.warn(
      `Could not look for harnesses: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
  if (found.length === 0) {
    logger.warn(
      `Its sandboxes find no harness${raw.isolation === 'isolated' ? ' their accounts can run' : ''} in ${raw.path.join(', ') || 'the system directories'}. Install one there, name its directory with --path, or let Tale install Claude Code (--install claude-code, or \`tale sandbox install claude-code\` once connected); the device takes runs once it finds one.`,
    );
    return found;
  }
  logger.info(
    `Its sandboxes run ${found
      .map(
        (harness) =>
          `${HARNESS_NAMES[harness.id] ?? harness.id}${harness.version === null ? '' : ` ${harness.version}`}`,
      )
      .join(', ')}.`,
  );
  return found;
}

export function rawJoinPlatform(
  plan: RawPlan,
  host: Pick<RawHost, 'os'>,
): {
  os: string;
  arch: string;
  cpus: number | null;
  memoryBytes: number | null;
  dockerVersion: null;
  runtime: 'raw';
  isolation: 'isolated' | 'shared';
} {
  return {
    os: host.os(),
    arch: process.arch,
    cpus: plan.machine.cpus,
    memoryBytes: plan.machine.memoryBytes,
    dockerVersion: null,
    runtime: 'raw',
    isolation: plan.isolation,
  };
}

/** Whether the device follows its hub's release by itself: only under a
 * service of its own, which the update starts again from the new binary. A
 * device without one (`--no-service`) is run, and so moved to a release, by
 * whoever runs it: an update could replace the binary but not the process
 * that runs from it. */
export function rawAutoUpdate(
  requested: boolean,
  service: RawPlan['service'],
): boolean {
  return requested && service !== 'none';
}

export function rawMaxSessions(
  requested: number | undefined,
  plan: RawPlan,
  slotCount: number | null,
): number {
  const max =
    requested ??
    defaultMaxSessions(plan.machine.cpus, plan.machine.memoryBytes);
  if (slotCount !== null && slotCount > 0 && max > slotCount) return slotCount;
  return max;
}

/** Lay the device out once the server let it join: its config (with its
 * raw settings) and its service. */
export async function finishRawConnect(
  joined: SandboxDeviceJoinAnswer,
  plan: RawPlan,
  settled: { slots: SlotAccount[]; made: boolean; binary: string },
  options: {
    maxSessions: number;
    autoUpdate: boolean;
    cliServerUrl: string;
    hostname: string;
  },
  host: RawHost,
): Promise<SandboxDeviceConfig> {
  const raw: SandboxDeviceRaw = {
    isolation: plan.isolation,
    root: plan.root,
    slots: settled.slots,
    madeSlots: settled.made,
    path: plan.path,
    binary: settled.binary,
    service: plan.service,
  };
  const autoUpdate = rawAutoUpdate(options.autoUpdate, plan.service);
  if (options.autoUpdate && !autoUpdate) {
    logger.info(
      'Without a service of its own, the device follows no release by itself: whoever runs it moves it (`tale sandbox update`, then start it again).',
    );
  }
  const config: SandboxDeviceConfig = {
    ...buildSandboxDeviceConfig(joined, {
      stateDir: plan.root,
      maxSessions: options.maxSessions,
      host: { os: host.os(), arch: process.arch, hostname: options.hostname },
      autoUpdate,
      cliServerUrl: options.cliServerUrl,
    }),
    runtime: 'raw',
    raw,
  };
  const configPath = sandboxDeviceConfigPath(plan.root);
  await writeSandboxDeviceConfig(config, configPath);
  if (plan.service !== 'none') {
    logger.step('Starting the sandbox device service…');
    const { lingerEnabled } = await installService(
      {
        kind: plan.service,
        binary: settled.binary,
        configPath,
        stateDir: plan.root,
      },
      host,
    );
    if (lingerEnabled) {
      const lingering: SandboxDeviceConfig = {
        ...config,
        raw: { ...raw, linger: true },
      };
      await writeSandboxDeviceConfig(lingering, configPath);
      return lingering;
    }
  }
  return config;
}

// ── Update ────────────────────────────────────────────────────────────────

/** The status file a raw update writes, as the Docker updater does. */
async function writeUpdateStatus(
  stateDir: string,
  status: {
    state: 'updating' | 'failed' | 'idle';
    targetVersion: string;
    error: string | null;
  },
): Promise<void> {
  const path = join(stateDir, 'update-status.json');
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(
    temporary,
    `${JSON.stringify({ ...status, atMs: Date.now() })}\n`,
    { mode: 0o644 },
  );
  await rename(temporary, path);
}

/**
 * Move a raw device to `version`: the release's binary replaces the device's
 * (fetched, checked against the release's own checksums, then tried with
 * `--version`), and the service starts again from it. `fromDevice`: the
 * device asked (its hub runs that release) — the outcome goes to
 * `update-status.json`, which the device reports.
 */
export async function updateRawDevice(
  config: SandboxDeviceConfig,
  version: string,
  options: { fromDevice: boolean },
  host: RawHost = realHost,
): Promise<void> {
  const raw = config.raw;
  if (raw === undefined) throw new Error('not a raw device');
  if (!isReleaseVersion(version)) {
    throw preconditionError(
      `The server runs a development build (${version || 'unknown'}), which publishes no binary to follow.`,
    );
  }
  if (host.execPath() !== raw.binary) {
    throw preconditionError(
      `A raw device updates the binary it runs from (${raw.binary}); run its own: ${raw.binary} sandbox update`,
    );
  }
  if (deviceVersion() === version) {
    logger.info(`The sandbox device already runs Tale ${version}.`);
    if (options.fromDevice) {
      await writeUpdateStatus(config.stateDir, {
        state: 'idle',
        targetVersion: version,
        error: null,
      });
    }
    return;
  }
  await writeUpdateStatus(config.stateDir, {
    state: 'updating',
    targetVersion: version,
    error: null,
  });
  try {
    const { release } = await resolveRelease({ version });
    const handle = await installBinary(release, { requireChecksum: true });
    try {
      await restartService(raw.service, host);
    } catch (err) {
      await rollbackInstall(handle);
      throw err;
    }
    await commitInstall(handle);
    await writeUpdateStatus(config.stateDir, {
      state: 'idle',
      targetVersion: version,
      error: null,
    });
    if (raw.service === 'none') {
      logger.success(
        `Tale ${version} is in place at ${raw.binary}; start the device again to run it.`,
      );
    } else {
      logger.success(`The sandbox device runs Tale ${version}.`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await writeUpdateStatus(config.stateDir, {
      state: 'failed',
      targetVersion: version,
      error: message.slice(0, 500),
    });
    throw new CliError({
      summary: `Updating the sandbox device to ${version} failed`,
      cause: err instanceof Error ? err : message,
    });
  }
}

// ── Status, logs, disconnect ────────────────────────────────────────────

export interface RawStatus {
  service: RawServiceKind;
  running: boolean | null;
  sessions: number;
  update: Awaited<ReturnType<typeof readUpdateStatus>>;
}

/** Whether the device's service runs, and how many sessions it holds. */
export async function rawStatus(
  config: SandboxDeviceConfig,
  host: RawHost = realHost,
): Promise<RawStatus> {
  const raw = config.raw;
  if (raw === undefined) throw new Error('not a raw device');
  let running: boolean | null = null;
  if (raw.service === 'systemd-system' || raw.service === 'systemd-user') {
    const result = await host.run([
      'systemctl',
      ...(raw.service === 'systemd-user' ? ['--user'] : []),
      'is-active',
      'tale-sandbox-device.service',
    ]);
    running = result.stdout.trim() === 'active';
  } else if (
    raw.service === 'launchd-daemon' ||
    raw.service === 'launchd-agent'
  ) {
    const domain =
      raw.service === 'launchd-daemon' ? 'system' : `gui/${host.uid()}`;
    const result = await host.run([
      'launchctl',
      'print',
      `${domain}/dev.tale.sandbox-device`,
    ]);
    running = result.code === 0 && /state = running/.test(result.stdout);
  }
  let sessions = 0;
  try {
    const records = await readdir(join(raw.root, 'control'));
    for (const name of records) {
      if (!name.endsWith('.json')) continue;
      try {
        const record: unknown = JSON.parse(
          await readFile(join(raw.root, 'control', name), 'utf8'),
        );
        if (
          record !== null &&
          typeof record === 'object' &&
          Reflect.get(record, 'runnerd') !== null
        )
          sessions += 1;
      } catch (err) {
        logger.debug(
          `unreadable session record ${name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } catch (err) {
    logger.debug(
      `no session records: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    service: raw.service,
    running,
    sessions,
    update: await readUpdateStatus(config.stateDir),
  };
}

export async function rawLogs(
  config: SandboxDeviceConfig,
  options: { follow: boolean; tail: number },
): Promise<number> {
  const raw = config.raw;
  if (raw === undefined) throw new Error('not a raw device');
  if (raw.service === 'none') {
    logger.info(
      "This device's service is run by whoever manages the machine; read its log there.",
    );
    return 0;
  }
  const argv = logCommand(raw.service, config.stateDir, options);
  const proc = Bun.spawn(argv, { stdout: 'inherit', stderr: 'inherit' });
  return await proc.exited;
}

/** What a raw device keeps under its root beside `sessions/`. */
const RAW_DEVICE_ENTRIES = [
  'device.json',
  'update-status.json',
  'control',
  'logs',
  'logins',
  'lib',
  'bin',
  'slots',
  'agents',
] as const;

/** What a raw disconnect needs that the machine itself answers. */
export interface RawRemoveDeps {
  /** The device backend's own tools (launch.ts), from this CLI's runtime. */
  tools: (raw: SandboxDeviceRaw) => Promise<RawDeviceTools>;
}

const defaultRemoveDeps: RawRemoveDeps = {
  tools: (raw) => rawDeviceTools(raw),
};

/** Refuse a disconnect this account cannot carry out, before anything
 * changes: an isolated device's sessions run as its slot accounts, which only
 * root may end and remove. */
export function assertRawRemovable(
  config: SandboxDeviceConfig,
  host: Pick<RawHost, 'isRoot'>,
): void {
  if (config.raw?.isolation === 'isolated' && !host.isRoot()) {
    throw preconditionError(
      'This device runs each sandbox as an account of its own; only root can end them and remove the device. Nothing changed.',
      ['sudo tale sandbox disconnect'],
    );
  }
  // A shared device's sessions and its service are its account's: root
  // sees neither as the device's, and would end nothing it should.
  if (config.raw?.isolation === 'shared' && host.isRoot()) {
    throw preconditionError(
      'This device runs every sandbox as the account that connected it; remove it as that account, not as root. Nothing changed.',
      ['tale sandbox disconnect   # without sudo'],
    );
  }
}

/**
 * Stop the device and everything it runs, and take its files away (or keep
 * the workspaces). The device's service goes first, so no session starts
 * while the rest happens; then every session ends through the device's own
 * backend (its stop, for each: a shared session's processes by its runnerd
 * and its session tag, an isolated one's by slot account, with what the slot
 * left in temporary directories, its crontab and its home taken back). Only
 * then do the slot accounts it made go, with their groups, so no account is
 * removed while it still runs a process. `keepData` keeps the workspaces
 * (`sessions/`) alone: the sign-ins, records, runtime and logs go either way.
 */
export async function removeRawDevice(
  config: SandboxDeviceConfig,
  options: { keepData: boolean },
  host: RawHost = realHost,
  deps: RawRemoveDeps = defaultRemoveDeps,
): Promise<void> {
  const raw = config.raw;
  if (raw === undefined) throw new Error('not a raw device');
  assertRawRemovable(config, host);
  await removeService(raw.service, host);
  try {
    const { sessions } = await (await deps.tools(raw)).teardown();
    if (sessions > 0) {
      logger.step(
        `Stopped ${sessions} running sandbox${sessions === 1 ? '' : 'es'}.`,
      );
    }
  } catch (err) {
    throw new CliError({
      summary:
        'The device is stopped, but not every sandbox process of it ended. Nothing else was removed.',
      cause: err instanceof Error ? err : String(err),
      // Its service is gone, and with it what names a device connected
      // with --root.
      next: [
        `TALE_SANDBOX_HOME=${raw.root} tale sandbox disconnect   # try again`,
      ],
    });
  }
  if (raw.linger === true) {
    const linger = await host.run(['loginctl', 'disable-linger', host.user()]);
    if (linger.code !== 0) {
      logger.warn(
        `Could not turn off keeping your services running after you log out (loginctl disable-linger ${host.user()}: ${linger.stderr.trim()}).`,
      );
    }
  }
  if (raw.madeSlots) {
    if (options.keepData) {
      // The accounts go, so their uids may be handed out again: the kept
      // workspaces become the device owner's (root's), never a later
      // account's.
      await must(
        host,
        ['chown', '-R', '-h', '0:0', join(raw.root, 'sessions')],
        'handing the kept workspaces to root',
      ).catch((err: unknown) => {
        logger.warn(err instanceof Error ? err.message : String(err));
      });
    }
    await removeSlotAccounts(host, raw.slots);
  }
  // What the device keeps, and nothing else a directory given with --root
  // may hold; the directory goes too once nothing else is left in it.
  for (const entry of RAW_DEVICE_ENTRIES) {
    await rm(join(raw.root, entry), { recursive: true, force: true });
  }
  if (options.keepData) {
    // Destroyed sessions waiting for deletion are no workspace to keep.
    await rm(join(raw.root, 'sessions', '.trash'), {
      recursive: true,
      force: true,
    });
    return;
  }
  await rm(join(raw.root, 'sessions'), { recursive: true, force: true });
  await rmdir(raw.root).catch((err: unknown) => {
    logger.debug(
      `kept ${raw.root}: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

declare const TALE_COMPILED: boolean | undefined;

/** Refuse a raw connect from a development run (`bun src/index.ts`): a raw
 * device runs from, and copies, the compiled `tale` binary. */
export function assertCompiledCli(): void {
  if (typeof TALE_COMPILED === 'undefined' || !TALE_COMPILED) {
    throw preconditionError(
      'A raw device runs from the compiled `tale` binary, not from a development checkout.',
      [
        'Install the CLI (https://docs.tale.dev/self-hosted/install/cli-install) and run it from there.',
      ],
    );
  }
}
