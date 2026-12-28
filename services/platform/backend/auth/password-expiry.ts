import type { PasswordPolicyConfig } from '@tale/shared/schemas/governance';
import type { Sql, TransactionSql } from 'postgres';

import { getStrictestPasswordPolicyForUser } from '../lib/governance-policies.ts';
import type { PasswordFacts } from './request-cache.ts';

/**
 * Whether a person's password must be changed — the one rule behind the
 * forced-change screen (`GET /api/app/users/password-expiry`), the forced
 * reset that skips the current password, and the server's refusal of
 * everything else (`password-change-gate.ts`), so the three cannot disagree.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export type PasswordChangeReason = 'admin_set' | 'rotation';

export interface PasswordExpiryStatus {
  expired: boolean;
  daysUntilExpiry: number | null;
  hasCredential: boolean;
  rotationEnabled: boolean;
  reason: PasswordChangeReason | null;
}

/** What the database says of the user's password, in one statement. */
export async function readPasswordFacts(
  sql: Sql | TransactionSql,
  userId: string,
): Promise<PasswordFacts> {
  const rows = await sql<
    {
      hasCredential: boolean;
      passwordChangedAt: number | null;
      forceChangeOnNextLogin: boolean | null;
    }[]
  >`
    SELECT EXISTS (
             SELECT 1 FROM "account"
             WHERE "userId" = ${userId} AND "providerId" = 'credential'
           ) AS "hasCredential",
           m.password_changed_at::float8 AS "passwordChangedAt",
           m.force_change_on_next_login AS "forceChangeOnNextLogin"
    FROM (SELECT 1) AS one
    LEFT JOIN app.user_password_metadata m ON m.user_id = ${userId}
  `;
  const row = rows[0];
  if (row === undefined) {
    // The statement always answers one row; none is no reason to let pass.
    throw new Error('[password-expiry] the password facts read no row');
  }
  return {
    hasCredential: row.hasCredential,
    passwordChangedAt: row.passwordChangedAt,
    forceChangeOnNextLogin: row.forceChangeOnNextLogin === true,
  };
}

/**
 * The verdict at `now`: an admin-set password wins; otherwise the rotation
 * policy, anchored at max(passwordChangedAt, policy effectiveAt).
 */
function expiryStatusOf(
  facts: PasswordFacts,
  rotation: {
    policy: Pick<PasswordPolicyConfig, 'rotationDays'>;
    effectiveAt: number | null;
  },
  now: number,
): PasswordExpiryStatus {
  const { policy, effectiveAt } = rotation;
  if (policy.rotationDays <= 0) {
    return {
      expired: false,
      daysUntilExpiry: null,
      hasCredential: true,
      rotationEnabled: false,
      reason: null,
    };
  }
  const anchor = Math.max(facts.passwordChangedAt ?? 0, effectiveAt ?? 0);
  if (anchor === 0) {
    return {
      expired: false,
      daysUntilExpiry: null,
      hasCredential: true,
      rotationEnabled: true,
      reason: null,
    };
  }
  const expiresAt = anchor + policy.rotationDays * DAY_MS;
  const expired = now >= expiresAt;
  return {
    expired,
    daysUntilExpiry: Math.ceil((expiresAt - now) / DAY_MS),
    hasCredential: true,
    rotationEnabled: true,
    reason: expired ? 'rotation' : null,
  };
}

/**
 * The status the facts give, reading the user's organizations only when the
 * rotation policy decides.
 */
export async function passwordExpiryOf(
  sql: Sql | TransactionSql,
  facts: PasswordFacts,
  organizationIds: () => Promise<readonly string[]>,
): Promise<PasswordExpiryStatus> {
  if (!facts.hasCredential) {
    return {
      expired: false,
      daysUntilExpiry: null,
      hasCredential: false,
      rotationEnabled: false,
      reason: null,
    };
  }
  if (facts.forceChangeOnNextLogin) {
    return {
      expired: true,
      daysUntilExpiry: 0,
      hasCredential: true,
      rotationEnabled: false,
      reason: 'admin_set',
    };
  }
  const rotation = await getStrictestPasswordPolicyForUser(
    sql,
    await organizationIds(),
  );
  return expiryStatusOf(facts, rotation, Date.now());
}
