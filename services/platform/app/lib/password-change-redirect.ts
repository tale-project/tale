/**
 * The one place that takes a person to the "Password change required" screen
 * when the server refuses a request for it. Any request can be the first to
 * hear the refusal, so this listens to the signal both client seams raise
 * rather than leaving it to each surface.
 */
import { muteErrorToasts } from '@tale/ui/use-toast';
import type { QueryClient } from '@tanstack/react-query';

import { passwordExpiryQuery } from '@/app/lib/backend/account';
import { activeOrganizationId } from '@/app/lib/backend/adapters';
import { onPasswordChangeRequired } from '@/lib/password-change-signal';

export interface PasswordChangeRedirectTarget {
  queryClient: QueryClient;
  /** Whether the screen is already open. */
  isOpen: () => boolean;
  /** Open it; the organization is unknown outside `/dashboard/$id`. Not
   * awaited: unsaved edits may hold the navigation until the person decides,
   * and one they turn down never settles. */
  open: (organizationId: string | undefined) => void;
}

/** Install the redirect for the client's lifetime; returns the uninstall. */
export function installPasswordChangeRedirect(
  target: PasswordChangeRedirectTarget,
): () => void {
  let running = false;
  return onPasswordChangeRequired(() => {
    // A page's requests are refused together: one of them moves the tab.
    if (running) return;
    running = true;
    // The screen says what happened; a failure toast from the surface whose
    // request was refused would only talk over it.
    const unmute = muteErrorToasts();
    void redirect(target)
      .catch((error: unknown) => {
        console.warn('[auth] Opening the password change failed', error);
      })
      .finally(() => {
        // The refused callers' own handlers run first.
        setTimeout(() => {
          running = false;
          unmute();
        }, 0);
      });
  });
}

async function redirect({
  queryClient,
  isOpen,
  open,
}: PasswordChangeRedirectTarget): Promise<void> {
  if (isOpen()) return;
  // The screen leaves again on a cached "not expired", and an answer from
  // before the change can arrive after it: ask the server, never the cache.
  const query = passwordExpiryQuery();
  try {
    const status = await queryClient.fetchQuery({ ...query, staleTime: 0 });
    if (!status.expired) return;
  } catch (error) {
    // The refusal stands without the status; the screen reads it again.
    console.warn('[auth] Reading the password status failed', error);
    queryClient.removeQueries({ queryKey: query.queryKey });
  }
  if (!isOpen()) open(activeOrganizationId());
}
