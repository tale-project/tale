/**
 * One key per model, however a source spells its name. The same reply is
 * `openrouter/anthropic/claude-haiku-4.5` to the harness that asked for it,
 * `anthropic/claude-haiku-4.5` in the gateway's log, and
 * `claude-haiku-4-5-20251001` in the vendor's own answer.
 */

import { modelIdMatchKey } from '@tale/shared/utils/model-ref';

/** Claude Code marks the window it runs a model with: `claude-opus-5-5[1m]`. */
export const WINDOW_MARKER = /\[[0-9a-z]+\]$/i;
/** A vendor's dated release of a model: `claude-haiku-4-5-20251001`,
 * `gpt-5.5-2026-04-12`. */
export const DATE_STAMP = /-20\d{2}(?:\d{4}|-\d{2}-\d{2})$/;

/** The key two names of one model share. It tells apart the models ONE piece
 * of work used; which of a vendor's dated releases a price belongs to is the
 * price book's to say (`price-book.ts`). */
export function modelKey(model: string): string {
  return modelIdMatchKey(
    model.trim().replace(WINDOW_MARKER, '').replace(DATE_STAMP, ''),
  );
}
