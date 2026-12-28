import type { Sql } from 'postgres';

import { PASSWORD_CHANGE_REQUIRED } from '../../lib/shared/constants/password-change.ts';
import type { OrganizationMember } from './membership.ts';
import {
  passwordExpiryOf,
  type PasswordChangeReason,
  readPasswordFacts,
} from './password-expiry.ts';
import { authRequestCache, type PasswordFacts } from './request-cache.ts';

/**
 * The server's side of the "Password change required" screen.
 *
 * While a person's password is waiting to be changed — an admin set it, or
 * its rotation period ran out — a session of theirs, however it was signed
 * in, reaches only what the change itself takes. Everything else answers 403
 * `PASSWORD_CHANGE_REQUIRED` with the reason, which the app turns into the
 * screen. Both lists below are allow-lists: a new endpoint is refused until
 * somebody decides otherwise here.
 *
 * Every door that reads the session cookie asks this one check:
 * `requireSession`, the `/api/auth` handler, and the doors that resolve the
 * cookie themselves (`tests/guards/password-change.guard.test.ts` fails on
 * one that does not).
 */

export const PASSWORD_CHANGE_REQUIRED_MESSAGE =
  'Your password must be changed before you can continue';

/** The app endpoints the change takes, as `METHOD path`. */
const APP_ENDPOINTS: ReadonlySet<string> = new Set([
  'GET /api/app/users/password-expiry',
  'GET /api/app/users/me/password-policy',
  'POST /api/app/users/update-password',
  'GET /api/app/users/me',
]);

/**
 * Better Auth's endpoints that stay open to a session whose change is
 * pending: reading and ending the session, and the ones that sign in again
 * or reset a password, which work the same with an old cookie in the jar.
 * Its own `/change-password` is not among them: it does not end the pending
 * state, the app's `/users/update-password` does.
 */
const AUTH_ENDPOINTS: ReadonlySet<string> = new Set([
  '/get-session',
  '/sign-out',
  '/sign-in/email',
  '/sign-in/social',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/passkey/generate-authenticate-options',
  '/passkey/verify-authentication',
  '/request-password-reset',
  '/reset-password',
  '/error',
  '/ok',
]);

/** The same, for endpoints that carry a provider or a token in the path. */
const AUTH_PREFIXES: readonly string[] = ['/callback/', '/reset-password/'];

const AUTH_BASE = '/api/auth';

/** Whether an `/api/app` request is one the change itself takes. */
export function appEndpointOpenWhilePending(
  method: string,
  path: string,
): boolean {
  // Hono answers a HEAD with the GET route.
  const verb = method === 'HEAD' ? 'GET' : method;
  return APP_ENDPOINTS.has(`${verb} ${path}`);
}

/** Whether an `/api/auth` request stays open while the change is pending. */
export function authEndpointOpenWhilePending(path: string): boolean {
  if (!path.startsWith(`${AUTH_BASE}/`)) return false;
  const endpoint = path.slice(AUTH_BASE.length);
  return (
    AUTH_ENDPOINTS.has(endpoint) ||
    AUTH_PREFIXES.some((prefix) => endpoint.startsWith(prefix))
  );
}

/** The facts of the user's password, from the process's cache when it may
 * answer, else from the database. */
export async function readPasswordFactsCached(
  sql: Sql,
  userId: string,
): Promise<PasswordFacts> {
  const read = () => readPasswordFacts(sql, userId);
  return (await authRequestCache()?.passwordFacts(userId, read)) ?? read();
}

/**
 * Why the user must change their password now, or null when they need not.
 * The facts come from the process's cache when it may answer, else from the
 * database; the deadline is judged on every call. A failed read throws: the
 * request fails rather than passes.
 */
export async function pendingPasswordChange(
  sql: Sql,
  userId: string,
): Promise<PasswordChangeReason | null> {
  const cached = await judge(
    sql,
    userId,
    await readPasswordFactsCached(sql, userId),
  );
  if (cached === null) return null;
  // The change itself may be a moment old, and this process may not have
  // read of it yet: refuse only on what the database says now.
  return judge(sql, userId, await readPasswordFacts(sql, userId));
}

async function judge(
  sql: Sql,
  userId: string,
  facts: PasswordFacts,
): Promise<PasswordChangeReason | null> {
  const cache = authRequestCache();
  const status = await passwordExpiryOf(sql, facts, async () => {
    // The rows as the org gate reads them: both fill the same cache entry.
    const readSeats = async () => sql<OrganizationMember[]>`
      SELECT "id", "organizationId", "userId", "role" FROM "member"
      WHERE "userId" = ${userId}
    `;
    const seats =
      cache === null
        ? await readSeats()
        : await cache.memberships(userId, readSeats);
    return seats.map((seat) => seat.organizationId);
  });
  return status.expired ? status.reason : null;
}

/** The refusal every door answers. */
export function passwordChangeRequiredResponse(
  reason: PasswordChangeReason,
): Response {
  return Response.json(
    {
      error: PASSWORD_CHANGE_REQUIRED,
      code: PASSWORD_CHANGE_REQUIRED,
      message: PASSWORD_CHANGE_REQUIRED_MESSAGE,
      data: { reason },
    },
    {
      status: 403,
      headers: { 'cache-control': 'no-store', vary: 'Cookie' },
    },
  );
}
