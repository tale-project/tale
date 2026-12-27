import type { Sql, TransactionSql } from 'postgres';

import { defineAbilityFor } from '../../lib/permissions/ability.ts';
import type { PlatformCapability } from '../../lib/shared/competences.ts';

/**
 * Who may hold a personal API key, and who may create one.
 *
 * A key acts as its holder, with their role in the organization it calls,
 * and every door it opens (REST, MCP, the model endpoints) still judges each
 * call. Holding one is a right of its own all the same, and each
 * organization gives it for itself (`mayHoldApiKeyIn`, APIKEY-R14): to its
 * owners, admins and developers, and to a member an admin there granted a
 * competence whose door is reached with a key. The REST door asks on every
 * call, so a role or grant in one organization never lets a key into
 * another, and a grant given or revoked counts from the next call.
 *
 * Better Auth's api-key plugin lets every signed-in user create keys, so the
 * create is gated here too. A key belongs to its person, not to an
 * organization, so creating one takes the right in at least one of theirs.
 *
 * The truth table of the create:
 *   - a server-side call (no request) is the platform's own and passes;
 *   - so does a person who may hold a key in any one organization;
 *   - nobody else.
 */

/** The Better Auth path this gate guards. */
export const API_KEY_CREATE_PATH = '/api-key/create';

export const API_KEY_CREATE_FORBIDDEN_MESSAGE =
  'Creating an API key takes the Owner, Admin or Developer role, or a competence an Admin grants for one: Call models over the API, Export notifications, or Act for another member.';

/** What a personal key's holder lacks in an organization that does not admit
 * it (`API_KEY_NOT_ADMITTED`, APIKEY-R14). */
export function apiKeyNotAdmittedMessage(orgSlug: string): string {
  return `Organization "${orgSlug}" does not admit this API key: there, its holder needs the Owner, Admin or Developer role, or a competence an Admin grants for one: Call models over the API, Export notifications, or Act for another member.`;
}

/** Why the plugin's own update and delete refuse a key bound to one
 * organization (`domains/api_keys/owners.ts`): that organization manages it. */
export const API_KEY_BOUND_MESSAGE =
  'This key belongs to an organization, which manages it: revoke it under Settings > API > REST there.';

/**
 * The platform capabilities whose door is reached with a personal API key —
 * each one lets its holder create one. `tale:skills.publish` is exercised in
 * the app and needs none.
 */
export const API_KEY_CAPABILITIES = [
  'tale:models.api',
  'tale:notifications.export',
  'tale:rest.act-as',
] as const satisfies readonly PlatformCapability[];

/** Whether the role alone lets its holder hold a personal API key. */
function roleHoldsApiKeys(role: string): boolean {
  return defineAbilityFor(role).can('read', 'developerSettings');
}

/** Those of `organizationIds` where the person holds a live grant of a
 * key-using capability at `now`. */
async function organizationsGrantingApiKeys(
  sql: Sql | TransactionSql,
  userId: string,
  organizationIds: string[],
  now: number,
): Promise<Set<string>> {
  if (organizationIds.length === 0) return new Set();
  const grants = await sql<{ organizationId: string }[]>`
    SELECT DISTINCT org_id AS "organizationId" FROM app.competence_records
    WHERE user_id = ${userId}
      AND org_id IN ${sql(organizationIds)}
      AND competence IN ${sql([...API_KEY_CAPABILITIES])}
      AND revoked_at_ms IS NULL
      AND (expires_at_ms IS NULL OR expires_at_ms > ${now})
  `;
  return new Set(grants.map((grant) => grant.organizationId));
}

/**
 * The organizations among the person's `seats` where they may hold a
 * personal API key: `mayHoldApiKeyIn` for many seats, in one read.
 */
export async function organizationsAdmittingApiKeys(
  sql: Sql | TransactionSql,
  userId: string,
  seats: readonly { organizationId: string; role: string }[],
  now: number = Date.now(),
): Promise<Set<string>> {
  const byRole = seats.filter((seat) => roleHoldsApiKeys(seat.role));
  const byGrant = await organizationsGrantingApiKeys(
    sql,
    userId,
    seats
      .filter(
        (seat) =>
          !roleHoldsApiKeys(seat.role) &&
          seat.role.toLowerCase() !== 'disabled',
      )
      .map((seat) => seat.organizationId),
    now,
  );
  return new Set([...byRole.map((seat) => seat.organizationId), ...byGrant]);
}

/**
 * Whether a person may hold a personal API key in one organization
 * (APIKEY-R14): an owner, admin or developer there, or a member holding a
 * live grant of a key-using capability in it while their seat is not
 * disabled; nobody else. Another organization's role or grant never counts.
 * The REST door asks it of a person's own key on every call; connecting a
 * coding agent to an organization takes the same right.
 */
export async function mayHoldApiKeyIn(
  sql: Sql | TransactionSql,
  args: { organizationId: string; userId: string; role: string },
  now: number = Date.now(),
): Promise<boolean> {
  const admitted = await organizationsAdmittingApiKeys(
    sql,
    args.userId,
    [{ organizationId: args.organizationId, role: args.role }],
    now,
  );
  return admitted.has(args.organizationId);
}

/** Whether `userId` may create a personal API key at `now`: they may hold
 * one in at least one of their organizations. */
export async function mayCreateApiKeys(
  sql: Sql | TransactionSql,
  userId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const seats = await sql<{ organizationId: string; role: string }[]>`
    SELECT "organizationId", "role" FROM "member" WHERE "userId" = ${userId}
  `;
  if (seats.some((seat) => roleHoldsApiKeys(seat.role))) return true;
  const admitted = await organizationsAdmittingApiKeys(sql, userId, seats, now);
  return admitted.size > 0;
}
