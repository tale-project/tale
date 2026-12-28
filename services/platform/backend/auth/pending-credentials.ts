import type { Sql, TransactionSql } from 'postgres';

import { API_KEY_HINT_ENTITY } from '../../lib/shared/hint-entities.ts';
import { revokeBoundKeysInTx } from '../domains/api_keys/retire.ts';
import { createAuditLog } from '../domains/audit_logs/service.ts';
import { emitHintInTx } from '../realtime/outbox.ts';
import { readPasswordFactsCached } from './password-change-gate.ts';
import { readPasswordFacts } from './password-expiry.ts';

/**
 * API keys and WebDAV app passwords made with a password an admin set.
 *
 * The server refuses to make one while the person's own password is pending
 * (`password-change-gate.ts`). One made before it did so was made by whoever
 * held the temporary password, so it is refused while that password is still
 * the one in use, and revoked when it is replaced. What the person made
 * before the admin's act is theirs and stays; so is everything when only the
 * rotation period ran out, a deadline that moves with the policy.
 */

/**
 * Whether an API key is refused: its maker's password was set by an admin,
 * is still pending, and the key was made since. `createdAt` is asked only
 * when the maker's password is pending; a key it no longer finds is refused.
 */
export async function madeWithPendingPassword(
  sql: Sql,
  makerUserId: string,
  createdAt: () => Promise<number | null>,
): Promise<boolean> {
  const cached = await readPasswordFactsCached(sql, makerUserId);
  if (!cached.hasCredential || !cached.forceChangeOnNextLogin) return false;
  // Refuse only on what the database says now, as the session's check does.
  const facts = await readPasswordFacts(sql, makerUserId);
  if (!facts.hasCredential || !facts.forceChangeOnNextLogin) return false;
  const made = await createdAt();
  return made === null || made >= (facts.passwordChangedAt ?? 0);
}

/** When a person's own key was made; null when it is gone. */
export async function apiKeyCreatedAt(
  sql: Sql,
  apiKeyId: string,
): Promise<number | null> {
  const rows = await sql<{ createdAt: Date }[]>`
    SELECT "createdAt" FROM "apikey" WHERE "id" = ${apiKeyId}
  `;
  return rows[0]?.createdAt.getTime() ?? null;
}

const REVOKED = {
  actorId: 'system',
  actorType: 'system',
  category: 'security',
  metadata: { reason: 'account_security' },
  status: 'success',
} as const;

/**
 * Revoke what was made with a pending admin-set password, each with its
 * audit row. Runs before the password's own record is rewritten — that
 * record says since when — and does nothing when no such password is pending.
 */
export async function revokePendingCredentialsInTx(
  tx: TransactionSql,
  userId: string,
): Promise<void> {
  const pending = await tx<{ since: number }[]>`
    SELECT password_changed_at::float8 AS "since"
    FROM app.user_password_metadata
    WHERE user_id = ${userId} AND force_change_on_next_login
  `;
  const since = pending[0]?.since;
  if (since === undefined) return;

  // Keys bound to one organization, whomever this person made them for.
  const bound = await tx<{ apiKeyId: string; organizationId: string }[]>`
    SELECT api_key_id AS "apiKeyId", org_id AS "organizationId"
    FROM app.api_key_owners
    WHERE created_by = ${userId} AND created_at_ms >= ${since}
      AND revoked_at_ms IS NULL
  `;
  for (const organizationId of new Set(bound.map((k) => k.organizationId))) {
    const revoked = await revokeBoundKeysInTx(tx, {
      organizationId,
      keyIds: bound
        .filter((key) => key.organizationId === organizationId)
        .map((key) => key.apiKeyId),
      revokedBy: 'system',
    });
    for (const key of revoked) {
      await createAuditLog(tx, {
        ...REVOKED,
        organizationId,
        action: 'api_key.revoked',
        resourceType: 'api_key',
        resourceId: key.apiKeyId,
        resourceName: key.name,
        previousState: { owner: key.kind },
      });
    }
  }

  // The person's own keys work in every organization of theirs, so each one
  // records the end.
  const own = await tx<{ id: string; name: string | null }[]>`
    DELETE FROM "apikey" k
    WHERE k."referenceId" = ${userId} AND k."createdAt" >= ${new Date(since)}
      AND NOT EXISTS (
        SELECT 1 FROM app.api_key_owners o WHERE o.api_key_id = k."id"
      )
    RETURNING k."id", k."name"
  `;
  if (own.length > 0) {
    const seats = await tx<{ organizationId: string }[]>`
      SELECT "organizationId" FROM "member" WHERE "userId" = ${userId}
    `;
    for (const { organizationId } of seats) {
      for (const key of own) {
        await emitHintInTx(tx, {
          orgId: organizationId,
          entity: API_KEY_HINT_ENTITY,
          entityId: key.id,
        });
        await createAuditLog(tx, {
          ...REVOKED,
          organizationId,
          action: 'api_key.revoked',
          resourceType: 'api_key',
          resourceId: key.id,
          ...(key.name !== null ? { resourceName: key.name } : {}),
        });
      }
    }
  }

  const appPasswords = await tx<
    { id: string; organizationId: string; label: string; prefix: string }[]
  >`
    UPDATE app.webdav_app_passwords
    SET revoked_at_ms = ${Date.now()}
    WHERE user_id = ${userId} AND created_at_ms >= ${since}
      AND revoked_at_ms IS NULL
    RETURNING id, org_id AS "organizationId", label,
              password_prefix AS "prefix"
  `;
  for (const row of appPasswords) {
    await tx`
      DELETE FROM app.webdav_locks
      WHERE app_password_id = ${row.id} AND org_id = ${row.organizationId}
    `;
    await createAuditLog(tx, {
      ...REVOKED,
      organizationId: row.organizationId,
      action: 'webdav_app_password.revoked',
      resourceType: 'webdav_app_password',
      resourceId: row.id,
      resourceName: row.label,
      metadata: { ...REVOKED.metadata, prefix: row.prefix },
    });
  }
}
