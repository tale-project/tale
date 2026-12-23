-- A WebDAV sync can write into a PROJECT, and remembers where its root is.
--
-- A project of its own gets the documents of one NAS folder: the sync of that
-- folder files them into the project (project scope, not the library hub), so
-- they are indexed and billed to the project and only people who can read the
-- project find them. The engine (`domains/onedrive/service.ts`) is the same one
-- every drive uses; the config row only says where it files.
--
--   project_id   the project the sync files into; NULL = the library hub, as
--                every sync did before. A deleted project takes its sync with
--                it (ON DELETE CASCADE); the documents follow the project's
--                own delete rules (released to the hub, or expired).
--   remote_id    the server's stable id of the sync root folder, when its
--                client could read one. With `parent_path`, it is what a run
--                finds the folder by when the folder was renamed.
--   parent_path  the server folder whose direct subfolder the root is — where
--                a run looks the id up when the root's name has changed, and
--                what the list a connector makes of one parent's projects
--                reads.
--
-- A project IS its server folder: its files sit at the project's root, with no
-- folder named for the server's. So `item_path`, the library path a sync files
-- under, stays NULL for a project's sync, and `item_name` is the server
-- folder's name as last seen: what notices call it and, with `parent_path`,
-- where a run looks for the folder first.
--
-- `item_id` is `webdav:<base URL>#<path>` for a sync made without the folder's
-- id and its parent, and the folder's KEY, `webdav-folder:<scope>#<id>`, for
-- one made with both: unique per organization either way, so one server folder
-- is one sync. A key holds no address, path or name, and the id of a file of
-- such a sync is the key and the path below the folder, so a renamed folder,
-- a renamed parent and a server reached at a new address change no document
-- id. A document's external item id is unique per organization too (0073).
--
-- A sync files into a project OR carries a team for the hub, never both: a
-- project decides who sees its documents. One project has at most one sync.
--
-- Rolling-deploy safe for what the previous image WRITES: the columns are
-- nullable and new; the previous image never writes them, so every row it
-- writes (hub, no team and project) still satisfies the check and the unique
-- index, which only constrains rows that name a project.
--
-- Not safe for a project's sync REGISTERED while the previous image still
-- serves: that image knows no `project_id`, reads a config by its id alone and
-- would run the sync as a library one — the server folder's files filed
-- organization-wide under the sync's `item_name`, and the project's own runs
-- then failing on them. So no project's sync is to be registered until every
-- instance serves the new image. Only the folder-projects connector registers
-- one (`createWebdavProjectSyncConfig`, no screen does), and it does nothing
-- until an administrator has set up its template.
--
-- Safe to run twice: every statement is idempotent, so a re-run after a
-- half-failed deploy finds the columns, the check and the index in place.

ALTER TABLE app.webdav_sync_configs
  ADD COLUMN IF NOT EXISTS project_id text
    REFERENCES app.projects (id) ON DELETE CASCADE;

ALTER TABLE app.webdav_sync_configs
  ADD COLUMN IF NOT EXISTS remote_id text;

ALTER TABLE app.webdav_sync_configs
  ADD COLUMN IF NOT EXISTS parent_path text;

ALTER TABLE app.webdav_sync_configs
  DROP CONSTRAINT IF EXISTS webdav_sync_configs_scope_check;

ALTER TABLE app.webdav_sync_configs
  ADD CONSTRAINT webdav_sync_configs_scope_check
  CHECK (project_id IS NULL OR team_id IS NULL);

-- One sync per project: the key a connector creates a project's sync under.
CREATE UNIQUE INDEX IF NOT EXISTS webdav_sync_configs_project_unique
  ON app.webdav_sync_configs (org_id, project_id)
  WHERE project_id IS NOT NULL;
