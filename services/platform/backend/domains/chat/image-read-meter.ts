import type { Sql } from 'postgres';

import type { CallMeter } from '../../core/chat/call_meter.ts';
import type { DirectCallSubject } from '../governance/direct-calls.ts';
import { tokenCallMeter } from './token-call-meter.ts';

/** The longest the read of one picture may hold its worst case: its own 45 s
 * deadline, with room to spare. */
const IMAGE_READ_CALL_MAX_MS = 2 * 60 * 1000;

/**
 * The meter of a chat turn's picture reads (`core/chat/image_reading.ts`): a
 * model that cannot see a picture is told what the organization's vision
 * model read in it, and each read is a direct call
 * (`governance/direct-calls.ts`) under the member the turn is for — with the
 * API key that sent the message and the chat's project — held against their
 * limits while it runs and booked under `image-read` in the hold's place
 * after it, so a member at a limit gets the turn and no read.
 */
export function imageReadMeter(
  sql: Sql,
  args: { organizationId: string; subject: DirectCallSubject },
): CallMeter {
  return tokenCallMeter(sql, {
    ...args,
    lane: 'image-read',
    maxDurationMs: IMAGE_READ_CALL_MAX_MS,
  });
}
