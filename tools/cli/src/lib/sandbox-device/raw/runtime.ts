import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  RAW_RUNTIME_DIGEST,
  RAW_RUNTIME_FILES,
} from '../../../generated/raw-runtime';

/**
 * The raw device's runtime laid out under its root: the spawner and runnerd
 * bundles and the image's helper programs (scripts/generate-raw-runtime.ts),
 * one directory per release and build — `lib/<release>-<digest>/` — readable
 * and runnable by every slot account, written by the device alone.
 *
 * The directory a device lays out stays while a session may run from it: a
 * runnerd loads its lazy chunks from the directory it started in, so an
 * update leaves the last few in place.
 */
export interface RawRuntime {
  dir: string;
  /** The spawner bundle `tale sandbox device run` imports. */
  spawner: string;
  /** The raw backend's own tools the CLI imports (raw-device-tools.ts): the
   * device's end at a disconnect, and the harnesses its sessions find. */
  tools: string;
  /** runnerd's bundle, one process per session. */
  runnerd: string;
  /** The helper programs, first on every session's PATH. */
  bin: string;
  /** Claude Code's settings a session starts with. */
  claudeSettings: string;
  /** The empty Bun settings runnerd and the Node helpers run with, in
   * place of the working directory's (`bunRuntimeArgs`). */
  bunfig: string;
}

/** What the device's binary is told as it runs a runtime script as Bun:
 * neither the working directory's `.env` files nor its `bunfig.toml` (a
 * preload), since that directory is a session's workspace, whose repository
 * decides them. The image runs these scripts on Node, which reads neither. */
export function bunRuntimeArgs(bunfig: string): string[] {
  return ['--no-env-file', `--config=${bunfig}`];
}

/** How many laid-out runtimes a device keeps. */
const KEEP_RUNTIMES = 3;
const COMPLETE = '.complete';

export function runtimeDirName(version: string): string {
  const release = /^[0-9A-Za-z.+-]{1,64}$/.test(version) ? version : 'dev';
  return `${release}-${RAW_RUNTIME_DIGEST.slice(0, 12)}`;
}

/** Claude Code's managed settings of the image, with its hooks pointing at
 * the device's copies of the helper programs. */
export function claudeSettingsFor(managed: string, bin: string): string {
  return managed.replaceAll('/usr/local/bin/tale-', `${bin}/tale-`);
}

/** A word for `/bin/sh`, whatever it holds. */
function shellWord(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/** Where a laid-out runtime names the `tale` binary its Node helpers run
 * with: the one the device last started from (`device run` writes it). */
const DEVICE_BINARY = 'device-binary';

/** A helper the image runs with its Node (`#!/usr/bin/env node`): on a raw
 * device it runs with the device's own `tale` binary as Bun instead, so the
 * machine needs no Node of its own (a machine with Claude Code's native build
 * alone has none), and every device runs it on the runtime it was built
 * with. Its program moves to `libexec/`; `bin/` holds this launcher, which
 * reads the binary from `binaryFile` as it starts. */
export function nodeHelperLauncher(
  name: string,
  binaryFile: string,
  script: string,
  bunfig: string,
): string {
  return [
    '#!/bin/sh',
    `# ${name}: a Tale runtime program, run by this device's own tale binary as Bun.`,
    `IFS= read -r binary < ${shellWord(binaryFile)} || exit 127`,
    `BUN_BE_BUN=1 exec "$binary" ${bunRuntimeArgs(bunfig).map(shellWord).join(' ')} ${shellWord(script)} "$@"`,
    '',
  ].join('\n');
}

/** Name `binary` as the one the runtime's Node helpers run with. */
async function nameBinary(dir: string, binary: string): Promise<void> {
  const path = join(dir, DEVICE_BINARY);
  const content = `${binary}\n`;
  try {
    if ((await readFile(path, 'utf8')) === content) return;
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT'))
      throw err;
  }
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content, { mode: 0o644 });
  await rename(temporary, path);
}

function isNodeProgram(content: string): boolean {
  return /^#!\/usr\/bin\/env node\s*\n/.test(content);
}

/** A helper the image runs with its own Python in isolated mode
 * (`#!/usr/local/bin/python3 -I`, for the harness guard, which a raw device
 * does not have): on a raw device it runs with the `python3` on PATH, not
 * isolated, so it finds a harness SDK installed for the account alone. */
export function rawHelperContent(content: string): string {
  return content.replace(
    /^#!\/usr\/local\/bin\/python3 -I(?=\r?\n)/,
    '#!/usr/bin/env python3',
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Lay out this CLI's runtime under `root/lib` (once per build), name
 * `binary` as the one its Node helpers run with, keep the newest few, and
 * say where its parts are. */
export async function layOutRawRuntime(
  root: string,
  version: string,
  binary: string,
): Promise<RawRuntime> {
  const lib = join(root, 'lib');
  const dir = join(lib, runtimeDirName(version));
  const runtime: RawRuntime = {
    dir,
    spawner: join(dir, 'lib', 'sandbox-device.mjs'),
    tools: join(dir, 'lib', 'raw-device-tools.mjs'),
    runnerd: join(dir, 'lib', 'runnerd.mjs'),
    bin: join(dir, 'bin'),
    claudeSettings: join(dir, 'claude-settings.json'),
    bunfig: join(dir, 'bunfig.toml'),
  };
  if (
    (await exists(join(dir, COMPLETE))) &&
    (await readFile(join(dir, COMPLETE), 'utf8')).trim() === RAW_RUNTIME_DIGEST
  ) {
    await nameBinary(dir, binary);
    return runtime;
  }
  await mkdir(lib, { recursive: true, mode: 0o755 });
  await chmod(lib, 0o755);
  // Laid out beside its place and renamed in, so a runtime is never half
  // there for a session that starts while it is written.
  const staging = `${dir}.staging-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  for (const [name, content] of Object.entries(RAW_RUNTIME_FILES)) {
    const helper = name.startsWith('bin/') ? name.slice('bin/'.length) : null;
    const path =
      helper !== null && isNodeProgram(content)
        ? join(staging, 'libexec', helper)
        : join(staging, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    await writeFile(
      path,
      helper === null ? content : rawHelperContent(content),
      {
        mode: name.startsWith('bin/') ? 0o755 : 0o644,
      },
    );
    if (path !== join(staging, name) && helper !== null) {
      await mkdir(join(staging, 'bin'), { recursive: true, mode: 0o755 });
      await writeFile(
        join(staging, name),
        nodeHelperLauncher(
          helper,
          join(dir, DEVICE_BINARY),
          join(dir, 'libexec', helper),
          runtime.bunfig,
        ),
        { mode: 0o755 },
      );
    }
  }
  const managed = RAW_RUNTIME_FILES['claude-managed-settings.json'];
  if (managed === undefined) {
    throw new Error('this CLI carries no Claude Code settings for raw devices');
  }
  await writeFile(
    join(staging, 'claude-settings.json'),
    claudeSettingsFor(managed, runtime.bin),
    { mode: 0o644 },
  );
  await writeFile(join(staging, DEVICE_BINARY), `${binary}\n`, {
    mode: 0o644,
  });
  await writeFile(join(staging, COMPLETE), `${RAW_RUNTIME_DIGEST}\n`, {
    mode: 0o644,
  });
  await chmod(staging, 0o755);
  await rm(dir, { recursive: true, force: true });
  await rename(staging, dir);
  await pruneRuntimes(lib, dir);
  return runtime;
}

async function pruneRuntimes(lib: string, current: string): Promise<void> {
  const entries: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of await readdir(lib)) {
    const path = join(lib, name);
    if (path === current) continue;
    try {
      const info = await stat(path);
      if (info.isDirectory()) entries.push({ path, mtimeMs: info.mtimeMs });
    } catch (err) {
      console.warn(`[tale] cannot read ${path}:`, err);
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const old of entries.slice(KEEP_RUNTIMES - 1)) {
    await rm(old.path, { recursive: true, force: true });
  }
}
