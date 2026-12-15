-- Generalize the unused commerce scheduler in place; preserve any rows and run history.
ALTER TABLE facai.sync_jobs RENAME TO background_jobs;
ALTER TABLE facai.sync_runs RENAME TO background_job_runs;
ALTER TABLE facai.background_jobs RENAME COLUMN connector TO queue;
ALTER TABLE facai.background_jobs
  ADD COLUMN subject_ref text,
  ADD COLUMN max_attempts smallint NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  ADD COLUMN lease_token uuid,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

DROP INDEX facai.sync_jobs_due;
CREATE INDEX background_jobs_due
  ON facai.background_jobs (workspace_id, queue, next_run_at, id) WHERE status = 'pending';
CREATE INDEX background_jobs_expired
  ON facai.background_jobs (workspace_id, queue, lease_until, id) WHERE status = 'running';

REVOKE ALL ON facai.background_jobs, facai.background_job_runs FROM PUBLIC;
