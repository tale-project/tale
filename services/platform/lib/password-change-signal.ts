/**
 * The signal a client seam raises when an answer says the person's password
 * must be changed first. Two seams read answers — the app's fetch boundary
 * (`app/lib/backend/api-client.ts`) and the Better Auth client
 * (`lib/auth-client.ts`) — and one listener acts on them
 * (`app/lib/password-change-redirect.ts`). Kept apart from both, so a seam
 * can report without pulling in the router.
 */
import { PASSWORD_CHANGE_REQUIRED } from './shared/constants/password-change';

type Listener = () => void;

const listeners = new Set<Listener>();

/** Report the answer when it is that refusal; any other is left alone. */
export function reportIfPasswordChangeRequired(
  status: number,
  code: string | undefined,
): void {
  if (status !== 403 || code !== PASSWORD_CHANGE_REQUIRED) return;
  for (const listener of listeners) listener();
}

/** Hear every such refusal from now on; returns the unsubscribe. */
export function onPasswordChangeRequired(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
