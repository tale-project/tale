-- Where a project agent's workspaces run (PROJ-R30, TASK-R91).
--
-- `placement` is `any` (on one of the organization's connected sandbox
-- devices with room, else on the server: what every agent did before),
-- `device` (on such a device only: its run waits for one with room rather
-- than starting on the server) or `server` (on the server only, never on a
-- device). A workspace keeps the machine it first started on; the worker
-- claim passes over a worker placed where the agent may no longer run.
--
-- Rolling-deploy safe: every existing row reads `any`, which is what the
-- previous image keeps doing while a deployment rolls, and it never names
-- the column when it writes.
ALTER TABLE app.project_agents
  ADD COLUMN IF NOT EXISTS placement text NOT NULL DEFAULT 'any';

ALTER TABLE app.project_agents
  DROP CONSTRAINT IF EXISTS project_agents_placement_check;
ALTER TABLE app.project_agents
  ADD CONSTRAINT project_agents_placement_check
    CHECK (placement IN ('any', 'device', 'server'));

-- A parked run of a device-only agent waits for a connected device with
-- room (`device`). The old image never writes it and reads an unknown value
-- as a generic wait.
ALTER TABLE app.project_agent_runs
  DROP CONSTRAINT IF EXISTS project_agent_runs_waiting_reason_check;
ALTER TABLE app.project_agent_runs
  ADD CONSTRAINT project_agent_runs_waiting_reason_check
    CHECK (waiting_reason IN (
      'org_limit', 'host', 'destroy_pending', 'exec_limit', 'model_capacity',
      'usage_limit', 'device_login', 'device'
    ));
