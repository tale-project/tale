-- Where a booked call came from.
--
-- A ledger row says whom a call was made for, which model answered and who
-- served it, but not what asked: a project agent that answers a chat and the
-- same agent working on a task book under one `agent_slug`, and nothing told
-- Claude Code's tokens from Codex's. The usage page, its report and the API
-- narrow by it, so it is written down when the call is booked:
--
--  - `source`: the part of the product that made the call (`USAGE_SOURCES` in
--    `lib/shared/constants/usage.ts`: chat, agent, automation, api, knowledge,
--    voice, inbox);
--  - `runtime`: the agent runtime the turn ran on (`claude-code`, `codex`, …),
--    on a turn that ran on one.
--
-- Both are dimensions, so `scope_key` stands for them in the bucket's key,
-- beside `billing`, `team_ids` and `project_ids` (0246).
--
-- `NULL` in `source` is a row booked before this migration, or by the
-- previous image during the roll: not recorded. A row whose `source` is known
-- and whose `runtime` is `NULL` ran on none.
--
-- Rolling-deploy safe: two nullable columns, no index is touched.

ALTER TABLE app.usage_ledger
  ADD COLUMN IF NOT EXISTS source text,
  ADD COLUMN IF NOT EXISTS runtime text;
