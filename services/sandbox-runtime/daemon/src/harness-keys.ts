// A harness exec's keys, out of its environment and onto a descriptor.
//
// Every exec runs at runnerd's uid, and any process of that uid reads the
// /proc/<pid>/environ of a dumpable one. A harness CLI holds the turn's keys
// (the session's gateway key, a person's subscription token, their provider
// keys), and the kernel makes every program dumpable when it starts. So the
// platform names an exec's key variables (TALE_HARNESS_KEYS, names only) and
// the program that takes them (TALE_HARNESS_KEYS_EXE; harness.yml
// `keysGuard`), and runnerd, where the image carries the harness guard
// (harness-guard/tale-harness-guard.c), takes their values out of the exec's
// environment and hands them over on a descriptor. The guard, preloaded into
// that program alone, makes it non-dumpable before it reads them and puts
// them in its environment, so its /proc entries are root's and its initial
// environment never held them.
//
// The programs that run before it (runnerd's shim, a wrapper the harness
// names in keysGuard.via) carry the descriptor on, made non-dumpable by the
// guard as they start; any other program the guard finds holding it closes
// it. The taker answers one byte on the descriptor (a socket) once it holds
// the keys. runnerd waits for that byte: a handover that ends without it, or
// is not answered within HARNESS_KEYS_HANDOVER_MS, means no program keysGuard
// names took the keys (the guard matched none, refused, or the exec ended
// first), and runnerd ends the exec rather than let it run on.
//
// Its children still inherit the keys in their environment; a workspace
// command at a uid of its own is the follow-up that ends that.
//
// Without the guard (a raw host, an image without it) the exec runs as it
// always did: the keys stay in its environment and only the naming
// variables are dropped.

import { accessSync, constants as fsConstants } from 'node:fs';
import { basename } from 'node:path';
import type { Duplex } from 'node:stream';

/** Where the runtime image installs the guard. */
const HARNESS_GUARD_PATH = '/usr/local/lib/tale/tale-harness-guard.so';

/** The exec's key variables, by name (comma-separated), set by the
 * platform's exec builder. */
export const HARNESS_KEYS_ENV = 'TALE_HARNESS_KEYS';
/** The executables that take them (comma-separated); read by the guard. */
export const HARNESS_KEYS_EXE_ENV = 'TALE_HARNESS_KEYS_EXE';
/** The script an interpreter named above must run to take them (the end of
 * its real path), when the platform names one; read by the guard. */
export const HARNESS_KEYS_SCRIPT_ENV = 'TALE_HARNESS_KEYS_SCRIPT';
/** The programs that carry the descriptor on to the one that takes the
 * keys (comma-separated): the platform's keysGuard.via, and runnerd's shim;
 * read by the guard. */
export const HARNESS_KEYS_VIA_ENV = 'TALE_HARNESS_KEYS_VIA';
/** The byte the taker answers on the descriptor once it holds the keys. */
export const HARNESS_KEYS_ACK = 0x06;
/** How long runnerd waits for that byte before it ends the exec: a harness
 * takes its keys as its program starts, long before this. */
export const HARNESS_KEYS_HANDOVER_MS = 30_000;
/** "1" lets the guard hand the keys over where Yama's ptrace_scope is 0 or
 * missing. An operator's choice: runnerd passes it on from its OWN
 * environment only, and drops whatever an exec's environment says. */
export const HARNESS_GUARD_ALLOW_PTRACE_ENV =
  'TALE_HARNESS_GUARD_ALLOW_PTRACE_SCOPE_0';
/** The descriptor the guard reads them from. */
export const HARNESS_KEYS_FD_ENV = 'TALE_HARNESS_KEYS_FD';
/** The descriptor runnerd hands them over on: past the standard streams and
 * the shim's status pipe (fd 3). */
export const HARNESS_KEYS_FD = 4;

/**
 * The guard to preload, or null where there is none: off Linux, without the
 * shim (which keeps the descriptor out of its own hands), or when the file
 * is missing. TALE_HARNESS_GUARD names another path; empty, it turns the
 * guard off.
 */
export function resolveHarnessGuard(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'linux') return null;
  const path = env.TALE_HARNESS_GUARD ?? HARNESS_GUARD_PATH;
  if (path === '') return null;
  try {
    accessSync(path, fsConstants.R_OK);
    return path;
  } catch {
    return null;
  }
}

/** A variable name a key entry may carry: what `setenv` takes, and nothing
 * that could split an entry. */
const KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Take the named keys out of `env` (in place) for the guard at `guard`, and
 * answer what to write on its descriptor: `NAME=VALUE` entries, each ended
 * by a NUL. Null when the exec names no keys, none of them has a value, or
 * there is no guard; the naming variables are gone from `env` either way,
 * except TALE_HARNESS_KEYS_EXE, _SCRIPT and _VIA, which the guard reads.
 * `carriers` (runnerd's shim) join the exec's own. The ptrace opt-out comes
 * from `runtime` (runnerd's own environment), never from `env`.
 */
export function takeHarnessKeys(
  env: NodeJS.ProcessEnv,
  guard: string | null,
  runtime: NodeJS.ProcessEnv = process.env,
  carriers: readonly string[] = [],
): Buffer | null {
  const named = env[HARNESS_KEYS_ENV];
  delete env[HARNESS_KEYS_ENV];
  delete env[HARNESS_KEYS_FD_ENV];
  delete env[HARNESS_GUARD_ALLOW_PTRACE_ENV];
  const exe = env[HARNESS_KEYS_EXE_ENV];
  if (named === undefined || guard === null || !exe) {
    delete env[HARNESS_KEYS_EXE_ENV];
    delete env[HARNESS_KEYS_SCRIPT_ENV];
    delete env[HARNESS_KEYS_VIA_ENV];
    return null;
  }
  const entries: Buffer[] = [];
  for (const name of new Set(named.split(','))) {
    const value = env[name];
    if (!KEY_NAME_RE.test(name) || value === undefined || value === '')
      continue;
    // A NUL would end the entry early; such a value cannot be an env value
    // anyway, so it stays where it is.
    if (value.includes('\0')) continue;
    entries.push(Buffer.from(`${name}=${value}\0`, 'utf8'));
    delete env[name];
  }
  if (entries.length === 0) {
    delete env[HARNESS_KEYS_EXE_ENV];
    delete env[HARNESS_KEYS_SCRIPT_ENV];
    delete env[HARNESS_KEYS_VIA_ENV];
    return null;
  }
  env[HARNESS_KEYS_FD_ENV] = String(HARNESS_KEYS_FD);
  const via = [
    ...(env[HARNESS_KEYS_VIA_ENV] ?? '').split(','),
    ...carriers,
  ].filter((name) => name !== '');
  if (via.length > 0) env[HARNESS_KEYS_VIA_ENV] = [...new Set(via)].join(',');
  else delete env[HARNESS_KEYS_VIA_ENV];
  if (runtime[HARNESS_GUARD_ALLOW_PTRACE_ENV] === '1')
    env[HARNESS_GUARD_ALLOW_PTRACE_ENV] = '1';
  env.LD_PRELOAD = env.LD_PRELOAD ? `${guard}:${env.LD_PRELOAD}` : guard;
  return Buffer.concat(entries);
}

/** The name the guard knows runnerd's shim by: its executable's. */
export function shimCarrier(shim: string): string {
  return basename(shim);
}

/** Why no program took the keys: the handover ended or failed without the
 * taker's answer, or the answer did not come in time. */
export type HandoverUntaken = 'ended' | 'failed' | 'timeout';

/**
 * Write the keys on the handover and wait for the taker's answer. `onTaken`
 * runs once its byte arrives; `onUntaken` once the handover ends or fails
 * without it, or `timeoutMs` passes — one of the two, once.
 */
export function handOverHarnessKeys(
  handover: Duplex,
  keys: Buffer,
  callbacks: {
    timeoutMs?: number;
    onTaken?: () => void;
    onUntaken: (why: HandoverUntaken, error?: unknown) => void;
  },
): void {
  let settled = false;
  const settle = (outcome: 'taken' | HandoverUntaken, error?: unknown) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (outcome === 'taken') callbacks.onTaken?.();
    else callbacks.onUntaken(outcome, error);
    handover.destroy();
  };
  const timer = setTimeout(
    () => settle('timeout'),
    callbacks.timeoutMs ?? HARNESS_KEYS_HANDOVER_MS,
  );
  timer.unref();
  handover.on('data', (chunk: Buffer) => {
    if (chunk.includes(HARNESS_KEYS_ACK)) settle('taken');
  });
  handover.on('end', () => settle('ended'));
  handover.on('close', () => settle('ended'));
  handover.on('error', (error: unknown) => settle('failed', error));
  handover.end(keys);
}
