-- WebDAV file source: sync a folder of a remote WebDAV server (a Synology
-- NAS, Nextcloud, any RFC 4918 server) into the Knowledge documents.
--
-- It is the third adapter of the provider-generic folder-sync engine
-- (`domains/onedrive/service.ts`, `SyncProviderAdapter`): the same substrate
-- as OneDrive's (0043) and Google Drive's (0044, 0105) — one row per synced
-- selection, a pg-boss scan every 15 minutes enqueues one reconcile job per
-- syncable config, imported documents point back through
-- `metadata.syncConfigId` — with the failure-episode columns of 0105 from the
-- start, so a broken sync is told about once and cleared when it recovers.
--
-- `item_id` is `webdav:<base URL>#<path>`: the server is part of the identity,
-- so two servers holding the same path are two sources and a second member who
-- syncs the same folder of the same server takes the config over, as with any
-- other drive.
--
-- The member's connection (address, user name, password) is not here: it is a
-- sealed grant in `app.user_cloud_authorizations` like the OAuth ones, which
-- is widened below to accept the provider `webdav`. Documents the sync brings
-- in carry `source_provider = 'webdav_remote'` (the existing `webdav` is
-- what arrives through Tale's own WebDAV server — a different thing).
--
-- Rolling-deploy safe: the table is new; the grants check only gains a
-- value, so the previous image's `onedrive` / `google-drive` rows still
-- satisfy it, and it never writes `webdav`.
--
-- Safe to run twice, which the feature line needs: the same table is also
-- shipped there under its own number, and a database that took this file and
-- later boots that line must find the table, its indexes and the widened check
-- already in place rather than fail on them.

CREATE TABLE IF NOT EXISTS app.webdav_sync_configs (
  id text PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  -- Config owner: the member whose connection the sync runs under.
  user_id text NOT NULL,
  item_type text NOT NULL CHECK (item_type IN ('file', 'folder')),
  item_id text NOT NULL,
  item_name text NOT NULL,
  item_path text,
  target_bucket text NOT NULL,
  storage_prefix text,
  team_id text,
  status text NOT NULL CHECK (status IN ('active', 'inactive', 'error')),
  last_sync_at_ms bigint,
  last_sync_status text,
  error_message text,
  -- The first failed run of the current failure episode; NULL while healthy
  -- (the semantics of 0105).
  error_since_ms bigint,
  failure_notified_at_ms bigint,
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  -- One config per synced source item (a re-import reactivates in place).
  UNIQUE (org_id, item_id)
);

CREATE INDEX IF NOT EXISTS webdav_sync_configs_org_status
  ON app.webdav_sync_configs (org_id, status);

CREATE INDEX IF NOT EXISTS webdav_sync_configs_user
  ON app.webdav_sync_configs (org_id, user_id);

ALTER TABLE app.user_cloud_authorizations
  DROP CONSTRAINT IF EXISTS user_cloud_authorizations_provider_check;

ALTER TABLE app.user_cloud_authorizations
  ADD CONSTRAINT user_cloud_authorizations_provider_check
  CHECK (provider IN ('onedrive', 'google-drive', 'webdav'));
