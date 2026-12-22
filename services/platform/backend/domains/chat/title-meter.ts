import type { Sql } from 'postgres';

import type { CallMeter } from '../../core/chat/call_meter.ts';
import type { DirectCallSubject } from '../governance/direct-calls.ts';
import { tokenCallMeter } from './token-call-meter.ts';

/** The longest a naming call may hold its worst case: its own 10 s race,
 * with room to spare. */
const TITLE_CALL_MAX_MS = 2 * 60 * 1000;

/**
 * The `chat.generate_title` job's meter: the naming call is a direct call
 * (`governance/direct-calls.ts`) under the thread's member, with the API key
 * that sent the message and the thread's project — held against their
 * limits while it runs, so a member at a limit gets the derived title and
 * no call, and booked under `thread-title` in the hold's place after it.
 */
export function titleMeter(
  sql: Sql,
  args: { organizationId: string; subject: DirectCallSubject },
): CallMeter {
  return tokenCallMeter(sql, {
    ...args,
    lane: 'title',
    maxDurationMs: TITLE_CALL_MAX_MS,
  });
}
