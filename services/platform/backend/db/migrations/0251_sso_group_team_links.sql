-- Links from a group of the identity provider to a team that exists here, and
-- the memberships each link granted (`domains/sso/group-links.ts`).
--
-- `group_id` is the group's stable ID as the provider sends it (Entra ID's
-- object ID, a trusted proxy's team id, the value of a SAML or OIDC groups
-- claim), compared exactly and never by name. One group may link to several
-- teams and one team to several groups; only the same pair is refused twice.
--
-- A grant names the `"teamMember"` row a link gave, not only the person: when
-- an admin removes the person and adds them again, the new row is the admin's
-- and no old grant can take it away. Several links may grant one row, which
-- ends with the last of them.
--
-- No foreign keys to `"team"` or `"teamMember"`: Better Auth migrates them
-- AFTER the app migrations, so they may not exist yet on a fresh boot. Each
-- door that deletes a team or a membership deletes these rows with it, and
-- deleting the organization deletes them with every other `app` table keyed
-- by `org_id` (`domains/organizations/service.ts`).
--
-- Rolling-deploy safe: both tables are new and the previous image reads
-- neither. A row whose team or membership that image deletes meanwhile
-- matches nothing: the list joins `"team"`, and a grant names a row id that
-- is never used again.

CREATE TABLE IF NOT EXISTS app.sso_group_team_links (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  group_id text NOT NULL,
  team_id text NOT NULL,
  created_by text NOT NULL,
  created_at_ms bigint NOT NULL,
  UNIQUE (org_id, group_id, team_id)
);

-- Deleting a team, and SCIM taking one over, end the links of one team.
CREATE INDEX IF NOT EXISTS sso_group_team_links_org_team
  ON app.sso_group_team_links (org_id, team_id);

CREATE TABLE IF NOT EXISTS app.sso_group_team_link_grants (
  link_id text NOT NULL
    REFERENCES app.sso_group_team_links (id) ON DELETE CASCADE,
  org_id text NOT NULL,
  user_id text NOT NULL,
  team_member_id text NOT NULL,
  created_at_ms bigint NOT NULL,
  PRIMARY KEY (link_id, user_id)
);

-- Removing a person from the organization ends every grant they hold there.
CREATE INDEX IF NOT EXISTS sso_group_team_link_grants_org_user
  ON app.sso_group_team_link_grants (org_id, user_id);
-- "Does another link still grant this membership?"
CREATE INDEX IF NOT EXISTS sso_group_team_link_grants_team_member
  ON app.sso_group_team_link_grants (team_member_id);
