-- Let the metrics pages read a range of days, a year at most, without
-- walking everything the organization ever wrote.
--
-- They used to fold one newest-first page of at most 5,000 rows, so a busy
-- organization read figures that were too low. They now add every row of the
-- range up in the database, and need to find those rows by organization and
-- time:
--
--  - `app.messages` had only `(org_id)`: every message of the organization
--    was read to keep the replies of the range. Partial: a reply is an
--    assistant's row, and nothing else is counted.
--  - `app.automation_runs` had the time behind the automation's name or the
--    project, so a read across all of them could not use it.
--
-- The other sources have their index: `sandbox_session_ops_org_kind_started`
-- (0136), `chat_filter_events_org_created`, `message_feedback_org_created`,
-- `task_activity_org_created`, `usage_ledger_scoped_org_period` (0246).
--
-- Plain CREATE INDEX: a migration runs in one transaction, so CONCURRENTLY is
-- unavailable. Rolling-deploy safe: indexes only.

CREATE INDEX IF NOT EXISTS messages_org_replies_created
  ON app.messages (org_id, created_at_ms)
  WHERE role = 'assistant';

CREATE INDEX IF NOT EXISTS automation_runs_org_started
  ON app.automation_runs (org_id, started_at_ms);
