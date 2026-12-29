-- What a booked call's tokens were, whose teams and projects they were spent
-- in, and what they would have cost through OpenRouter.
--
-- The ledger kept one input and one output figure. Most of an agent's input
-- is read from the vendor's cache at a fraction of the price, a subscription
-- turn cost nothing at all, and neither showed. The new measures say it:
--
--  - `cached_input_tokens` / `cache_write_tokens` are shares of
--    `input_tokens`, `reasoning_tokens` a share of `output_tokens`. The totals
--    keep their meaning: ALL input, ALL output.
--  - `list_cost_cents` is what the same tokens cost through OpenRouter at the
--    time, whoever served them; `cost_estimate_cents` stays what they cost the
--    organization. `unpriced_tokens` are the ones OpenRouter offers no price
--    for, so the figure can say what it leaves out.
--  - `estimated_tokens` are the ones the platform counted itself, because the
--    call ended before the provider reported them.
--
-- And three new dimensions:
--
--  - `billing`: `metered`, or `subscription` for a turn on a plan the
--    organization pays for apart from Tale;
--  - `team_ids` / `project_ids`: the teams the person was in and the projects
--    the call belonged to WHEN it was made, as sorted sets. A person in two
--    teams is one row that names both, so the ledger's totals stay right and
--    each team's sum counts them, the way a team's budget does.
--
-- All three are `NULL` on a row booked before this migration, or by the
-- previous image during the roll: not recorded, never "none" (`{}`).
--
-- A new dimension needs a new bucket key, and the previous image still upserts
-- against the old ones mid-roll. So, as 0204 did for the provider, the rows of
-- this image go to a child table of their own. Every reader and deleter of
-- `app.usage_ledger` covers it. `scope_key` stands for the three new
-- dimensions in the key: the sets themselves can outgrow a btree entry.
--
-- `app.project_usage` stays the bucket a project's budget is measured against;
-- it gains the same measures, so a project's total needs no ledger scan and
-- still covers what was booked before its rows named projects.
--
-- `sandbox_session_ops` gains what a managed turn's settlement works from:
-- what it used, per model (`usage_report`); the harness conversation it ran in
-- (`usage_conversation_id`, written as soon as the harness names it, so a turn
-- that is cut short is still counted — `agent_session_id` is the handle a
-- later turn may resume, which comes at a window's end and is withheld from a
-- turn whose own resume failed); and how far that conversation's records have
-- been read (`usage_cursor`), which its next turn continues from.
--
-- Rolling-deploy safe: new columns with defaults or NULL, a new child table,
-- no index the previous image infers a conflict target from is touched.

ALTER TABLE app.usage_ledger
  ADD COLUMN IF NOT EXISTS cached_input_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cache_write_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reasoning_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS estimated_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unpriced_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS list_cost_cents double precision NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS billing text,
  ADD COLUMN IF NOT EXISTS team_ids text[],
  ADD COLUMN IF NOT EXISTS project_ids text[];

CREATE TABLE IF NOT EXISTS app.usage_ledger_scoped (
  -- Hash of (billing, team_ids, project_ids), written by the ledger's writer.
  scope_key text NOT NULL,
  PRIMARY KEY (id),
  CHECK (billing IS NOT NULL AND billing IN ('metered', 'subscription')),
  CHECK (team_ids IS NOT NULL AND project_ids IS NOT NULL)
) INHERITS (app.usage_ledger);

CREATE UNIQUE INDEX IF NOT EXISTS usage_ledger_scoped_bucket
  ON app.usage_ledger_scoped (
    org_id, user_id, period_key,
    coalesce(agent_slug, ''), coalesce(model, ''), coalesce(provider, ''),
    coalesce(api_key_id, ''), coalesce(connector_name, ''),
    coalesce(connector_operation, ''), scope_key
  );

CREATE INDEX IF NOT EXISTS usage_ledger_scoped_org_period
  ON app.usage_ledger_scoped (org_id, period_key);

ALTER TABLE app.project_usage
  ADD COLUMN IF NOT EXISTS cached_input_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cache_write_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reasoning_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS estimated_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unpriced_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS list_cost_cents double precision NOT NULL DEFAULT 0;

ALTER TABLE app.sandbox_session_ops
  ADD COLUMN IF NOT EXISTS usage_report jsonb,
  ADD COLUMN IF NOT EXISTS usage_conversation_id text,
  ADD COLUMN IF NOT EXISTS usage_cursor text;
