import type { Sql, TransactionSql } from 'postgres';

/**
 * What the REST door and key creation read of an organization's blocks on
 * its members' own API keys (APIKEY-R11). A block names the person, not a
 * key: `app.api_key_holder_org_blocks` (migration 0250). Kept apart from
 * `blocks.ts`, which places and lifts blocks for the app's settings, so that
 * the door reaches only these reads.
 *
 * A row of the per-key table before it (`app.api_key_org_blocks`, 0231)
 * blocks its holder the same: the previous image may still write one while
 * a deploy rolls, after the migration has folded the others.
 */

type Db = Sql | TransactionSql;

/** Whether this organization has blocked this person's own keys. */
export async function isApiKeyHolderBlockedInOrg(
  db: Db,
  organizationId: string,
  holderUserId: string,
): Promise<boolean> {
  const rows = await db<{ one: number }[]>`
    SELECT 1 AS one FROM app.api_key_holder_org_blocks
    WHERE org_id = ${organizationId} AND holder_user_id = ${holderUserId}
    UNION ALL
    SELECT 1 AS one FROM app.api_key_org_blocks
    WHERE org_id = ${organizationId} AND holder_user_id = ${holderUserId}
    LIMIT 1
  `;
  return rows.length > 0;
}

/**
 * The slugs of the organizations that have blocked this person's own keys,
 * so that a refusal lists only the organizations where they still work.
 */
export async function listBlockingOrgSlugs(
  db: Db,
  holderUserId: string,
): Promise<Set<string>> {
  const rows = await db<{ slug: string | null }[]>`
    SELECT o."slug" FROM "organization" o
    WHERE o."id" IN (
      SELECT org_id FROM app.api_key_holder_org_blocks
      WHERE holder_user_id = ${holderUserId}
      UNION ALL
      SELECT org_id FROM app.api_key_org_blocks
      WHERE holder_user_id = ${holderUserId}
    )
  `;
  return new Set(rows.flatMap((row) => (row.slug === null ? [] : [row.slug])));
}
