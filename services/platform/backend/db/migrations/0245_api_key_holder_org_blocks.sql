-- The members whose own API keys an organization has blocked for itself.
--
-- 0231 blocked one key, so the next key its holder made for themselves
-- worked in the organization at once. A block now names the person: the REST
-- door refuses every key they made for themselves there (`API_KEY_BLOCKED`,
-- `backend/rest/v1.ts`, reading `domains/api_keys/block-check.ts`), keys
-- made after the block included, and they make no key bound to this
-- organization while it stands. Their other organizations are not touched.
-- Lifting the block deletes the row; the audit log keeps who blocked and who
-- lifted it (`domains/api_keys/blocks.ts`).
--
-- The row is keyed by the person, not by their membership, so it outlives
-- their leaving and holds again when they rejoin. Deleting the organization
-- deletes its rows with every other `app` table keyed by `org_id`
-- (`domains/organizations/service.ts`).
--
-- The blocks of 0231 are folded in below: one row per organization and
-- holder, and each holder told once, since a block on one key now covers
-- them all. 0231 recorded no role, so each block takes its placer's from
-- their latest `api_key.blocked` audit row on that key. The earliest block is
-- kept, an Owner's before an Admin's: an Owner who blocks after an Admin
-- takes the block over, and folding must not hand it back. A row whose key is
-- gone folds too: its holder was blocked, and may hold other keys.
--
-- Rolling-deploy safe: the previous image never reads this table, and
-- `app.api_key_org_blocks` stays as it is, for that image to read and write
-- while it still serves. The door honours a row of either table, and a lift
-- clears both, until a later release drops the old one. Idempotent: a holder
-- already in this table is neither folded nor told again.

CREATE TABLE IF NOT EXISTS app.api_key_holder_org_blocks (
  org_id text NOT NULL,
  -- The person whose own keys are blocked here.
  holder_user_id text NOT NULL,
  blocked_by text NOT NULL,
  -- The role `blocked_by` held here when they placed the block: only someone
  -- of at least that rank lifts it. NULL is a folded block whose placer's role
  -- the audit log does not tell, and counts as an Owner's.
  blocked_by_role text,
  blocked_at_ms bigint NOT NULL,
  PRIMARY KEY (org_id, holder_user_id)
);

-- A refusal names the organizations where the holder's keys still work, so
-- the door reads one person's blocks across every organization
-- (`listBlockingOrgSlugs`); every other read goes through the primary key.
CREATE INDEX IF NOT EXISTS api_key_holder_org_blocks_holder
  ON app.api_key_holder_org_blocks (holder_user_id);

-- Guarded: app migrations apply BEFORE Better Auth creates `"user"` on a
-- fresh database (`backend/db/migrate.ts`), which has no block to fold.
DO $$
BEGIN
  IF to_regclass('"user"') IS NULL THEN
    RETURN;
  END IF;

  WITH placed AS (
    SELECT b.org_id, b.holder_user_id, b.blocked_by, b.blocked_at_ms,
           b.api_key_id,
           CASE WHEN a.actor_role IN ('owner', 'admin') THEN a.actor_role END
             AS blocked_by_role
    FROM app.api_key_org_blocks b
    LEFT JOIN LATERAL (
      SELECT l.actor_role FROM app.audit_logs l
      WHERE l.org_id = b.org_id AND l.resource_type = 'api_key'
        AND l.resource_id = b.api_key_id AND l.action = 'api_key.blocked'
        AND l.actor_id = b.blocked_by
      ORDER BY l.ts DESC
      LIMIT 1
    ) a ON true
  ),
  folded AS (
    INSERT INTO app.api_key_holder_org_blocks
      (org_id, holder_user_id, blocked_by, blocked_by_role, blocked_at_ms)
    SELECT DISTINCT ON (p.org_id, p.holder_user_id)
           p.org_id, p.holder_user_id, p.blocked_by, p.blocked_by_role,
           p.blocked_at_ms
    FROM placed p
    ORDER BY p.org_id, p.holder_user_id,
             coalesce(p.blocked_by_role, 'owner') = 'admin',
             p.blocked_at_ms, p.api_key_id
    ON CONFLICT (org_id, holder_user_id) DO NOTHING
    RETURNING org_id, holder_user_id, blocked_by
  )
  -- The bell row `blocks.ts` writes when a block is placed.
  INSERT INTO app.user_notifications (
    user_id, org_id, type, title_key, body_key, params, resource_type,
    resource_id, actor_type, actor_id, created_at_ms
  )
  SELECT f.holder_user_id, f.org_id, 'api_key_blocked',
         'apiKeyBlockedForYou', 'apiKeyBlockedForYouBody',
         jsonb_build_object(
           'name',
           coalesce(nullif(u."name", ''), nullif(u."email", ''), f.blocked_by),
           'apiKeys', true
         ),
         'user', f.holder_user_id, 'user', f.blocked_by,
         (extract(epoch FROM now()) * 1000)::bigint
  FROM folded f
  LEFT JOIN "user" u ON u."id" = f.blocked_by;
END $$;
