-- What a managed turn's settlement works from (`domains/sandbox/turn-usage.ts`).
--
--  - `usage_report`: what the turn used, per model;
--  - `usage_conversation_id`: the harness conversation it ran in, written as
--    soon as the harness names it, so a turn that is cut short is still
--    counted. `agent_session_id` is the handle a later turn may resume: it
--    comes at a window's end, and is withheld from a turn whose own resume
--    failed;
--  - `usage_cursor`: how far that conversation's records have been read, which
--    its next turn continues from.
--
-- `NULL` on a turn of the image before: nobody wrote down what it used, so a
-- conversation's running total that holds it cannot be split.
--
-- Apart from 0246 so that no transaction holds two of the tables a booking
-- writes (0246 says why).
--
-- Rolling-deploy safe: nullable columns the previous image never reads.

ALTER TABLE app.sandbox_session_ops
  ADD COLUMN IF NOT EXISTS usage_report jsonb,
  ADD COLUMN IF NOT EXISTS usage_conversation_id text,
  ADD COLUMN IF NOT EXISTS usage_cursor text;
