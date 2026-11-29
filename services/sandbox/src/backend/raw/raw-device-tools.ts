// What `tale sandbox` (tools/cli) asks of a raw device's own backend outside
// the device's service: the CLI imports this module's bundle from the
// device's runtime, as `tale sandbox device run` imports the spawner's, so
// the CLI never keeps a second copy of the rules below. See docs/raw.md.
//
// - `teardownRawDevice`: the device's end (`tale sandbox disconnect`, once its
//   service is stopped). Every session ends through the very backend that ran
//   it, so the last cleanup is the one each stop does: a shared session's
//   processes by its runnerd and its session tag, an isolated device's by slot
//   account, and what each slot left outside the sessions taken back.
// - `findRawHarnesses`: the harnesses the device's sessions will find, as the
//   device itself finds them (`connect` says which, before it joins).

import type { DeviceHarness } from '../../devices/messages.ts';
import { parseRawConfig } from './raw-config.ts';
import { detectHarnesses, probeAccount, sessionPath } from './raw-harnesses.ts';
import { RawSessionBackend } from './raw-session-backend.ts';

/** How long a session's execs get to end on their own at a disconnect. */
const TEARDOWN_GRACE_MS = 5_000;

/** End every session of the device `raw` (a `SANDBOX_RAW` value) describes
 * and take its slots back; resolves with how many sessions were running.
 * THROWS when a process outlives every kill, so no account is removed while
 * it still runs one. */
export async function teardownRawDevice(
  raw: string,
  graceMs: number = TEARDOWN_GRACE_MS,
): Promise<{ sessions: number }> {
  // A teardown starts no session, so no create waits on a health check.
  const backend = new RawSessionBackend(
    { session: { createHealthTimeoutMs: 0 } },
    parseRawConfig(raw),
  );
  return { sessions: await backend.endAll(graceMs) };
}

/** The harnesses the sessions of the device `raw` describes find, tried as
 * the account they run as. */
export async function findRawHarnesses(raw: string): Promise<DeviceHarness[]> {
  const config = parseRawConfig(raw);
  return await detectHarnesses(
    sessionPath(config),
    undefined,
    probeAccount(config),
  );
}
