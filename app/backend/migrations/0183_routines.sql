-- Published versions survive draft edits and are pinned for the lifetime of a run.
CREATE TABLE facai.routines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES facai.workspaces,
  account_subject text NOT NULL CHECK (btrim(account_subject) <> ''),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  definition jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  published_revision integer,
  enabled boolean NOT NULL DEFAULT false,
  next_fire_at timestamptz,
  webhook_nonce uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, account_subject, id),
  CHECK (NOT enabled OR published_revision IS NOT NULL)
);
CREATE INDEX routines_due ON facai.routines(next_fire_at) WHERE enabled AND next_fire_at IS NOT NULL;

CREATE TABLE facai.routine_versions (
  rule_id uuid NOT NULL REFERENCES facai.routines,
  revision integer NOT NULL,
  name text NOT NULL,
  definition jsonb NOT NULL,
  PRIMARY KEY (rule_id, revision)
);
ALTER TABLE facai.routines ADD FOREIGN KEY (id, published_revision)
  REFERENCES facai.routine_versions(rule_id, revision);

CREATE TABLE facai.routine_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_subject text NOT NULL,
  rule_id uuid NOT NULL,
  revision integer NOT NULL,
  source text NOT NULL CHECK (source IN ('manual','schedule','webhook')),
  event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 256),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','waiting','succeeded','failed')),
  context jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  UNIQUE (workspace_id, id),
  UNIQUE (rule_id, source, event_key),
  FOREIGN KEY (workspace_id, account_subject, rule_id)
    REFERENCES facai.routines(workspace_id, account_subject, id),
  FOREIGN KEY (rule_id, revision) REFERENCES facai.routine_versions
);
CREATE INDEX routine_history ON facai.routine_runs(workspace_id, account_subject, created_at DESC);

CREATE TABLE facai.routine_step_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  run_id uuid NOT NULL,
  node_id uuid NOT NULL,
  ordinal integer NOT NULL,
  job_id uuid,
  generation integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed')),
  summary text NOT NULL DEFAULT '',
  task_id uuid,
  UNIQUE(run_id, node_id),
  UNIQUE(run_id, ordinal),
  FOREIGN KEY (workspace_id, run_id) REFERENCES facai.routine_runs(workspace_id, id),
  FOREIGN KEY (workspace_id, task_id) REFERENCES facai.tasks(workspace_id, id)
);
CREATE INDEX routine_tasks ON facai.routine_step_runs(workspace_id, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX routine_pending_steps ON facai.routine_step_runs(job_id) WHERE status='pending';

REVOKE ALL ON facai.routines, facai.routine_versions, facai.routine_runs, facai.routine_step_runs FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON facai.routines, facai.routine_runs, facai.routine_step_runs TO getrich_mail_app;
GRANT SELECT, INSERT ON facai.routine_versions TO getrich_mail_app;
