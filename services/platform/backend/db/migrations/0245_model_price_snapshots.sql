-- The model prices a running deployment has read since its image was built.
--
-- An image ships the prices of the day it was built
-- (`configs/platform/system/pricing/openrouter.yml`). Vendors move theirs
-- between releases, so a worker reads OpenRouter's public prices once a day
-- and keeps the last good reading here, whole: every process lays it over the
-- shipped one (`domains/providers/model-prices.ts`), and a restart, or a day
-- OpenRouter does not answer, keeps the prices there are.
--
-- Deployment-wide on purpose: a public price list names no organization, and
-- nothing in it was read on one's behalf.
--
-- Rolling-deploy safe: a new table the previous image never reads.

CREATE TABLE IF NOT EXISTS app.model_price_snapshots (
  source text PRIMARY KEY CHECK (source = 'openrouter'),
  -- The last good reading and when it was made; both NULL until one succeeds.
  captured_at_ms bigint,
  snapshot jsonb,
  -- The last attempt, good or not. `error` says why it failed.
  checked_at_ms bigint NOT NULL,
  error text,
  CHECK ((captured_at_ms IS NULL) = (snapshot IS NULL))
);
