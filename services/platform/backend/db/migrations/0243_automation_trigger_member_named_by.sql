-- Who named the member a trigger's fixed input carries.
--
-- A trigger's fixed input (0172) may name a member (`member`), and an
-- automation whose step acts with that member's OWN connection (Projects from
-- folders) lends it to every run the trigger starts. Editing the input makes
-- no new version, so the version's author never answers for the member it
-- names; the person who saved the trigger does. A save asks whether they may
-- name the member only while a live version has such a step, and the order in
-- which versions are saved and put live is anyone's to choose, so the answer
-- cannot stay in the save: this column keeps who named the member, and a run
-- asks it when the step opens the connection.
--
--   member_named_by   the actor of the save that put the member in the fixed
--                     input, as `created_by` names an actor: a bare user id,
--                     `user:<id>`, `api-key:<id>` or `system:<what>`. The same
--                     member saved again by someone else leaves it as it was,
--                     unless that someone is the member or an owner or admin.
--                     NULL when the input names no member, and for a trigger
--                     saved before this column: a run refuses to lend a
--                     member's connection for it until the member, or an owner
--                     or admin, saves the trigger.
--
-- Rolling deploy: the previous image neither reads nor writes the column, and
-- its upsert leaves it as it was. There is no backfill: nothing says who named
-- the member of a trigger saved before, and a connection that is lent is
-- refused for want of a person, never allowed. An erasure makes the actor
-- anonymous as it does `created_by` (`domains/erasure/service.ts`).

ALTER TABLE app.automation_triggers
  ADD COLUMN IF NOT EXISTS member_named_by text;
