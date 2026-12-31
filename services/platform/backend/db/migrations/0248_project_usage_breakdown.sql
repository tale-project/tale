-- What a project's booked tokens were, and what they would have cost.
--
-- `app.project_usage` stays the bucket a project's budget is measured against.
-- It gains the measures the ledger gained in 0246, with the same meaning, so a
-- project's total needs no ledger scan and still covers what was booked before
-- the ledger's rows named projects.
--
-- Apart from 0246 so that no transaction holds two of the tables a booking
-- writes (0246 says why).
--
-- Rolling-deploy safe: new columns with defaults.

ALTER TABLE app.project_usage
  ADD COLUMN IF NOT EXISTS cached_input_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cache_write_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reasoning_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS estimated_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unpriced_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS list_cost_cents double precision NOT NULL DEFAULT 0;
