-- Where a task came from, recorded once, when it is created: the tracker
-- its issue was read from and, when Tale's issue sync read them, the
-- repository the issue lives in and who opened it there with their
-- standing on that repository (`{"system": "github", "repository":
-- {"repositoryId": 1, "fullName": "owner/repo"}, "author": {"login": "…",
-- "association": "NONE"}}`, `@tale/shared/schemas/task-provenance`).
-- TASK-R89.
--
-- It never changes after: an agent weighs a task by who opened it upstream,
-- so no door, tool or person may rewrite it, and the trigger below refuses
-- any update that would, whatever writes it. A task created before this
-- migration, or made in Tale, has none, and is never given one after:
-- readers weigh it as untrusted.
--
-- Rolling deploy: the previous image neither reads nor writes the column;
-- its updates leave it as it is.

ALTER TABLE app.tasks ADD COLUMN IF NOT EXISTS provenance jsonb;

CREATE OR REPLACE FUNCTION app.task_provenance_is_kept()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.provenance IS DISTINCT FROM OLD.provenance THEN
    RAISE EXCEPTION 'a task''s provenance never changes (task %)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tasks_provenance_is_kept ON app.tasks;
CREATE TRIGGER tasks_provenance_is_kept
  BEFORE UPDATE OF provenance ON app.tasks
  FOR EACH ROW EXECUTE FUNCTION app.task_provenance_is_kept();
