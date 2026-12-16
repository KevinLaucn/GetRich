-- Enable least-privilege app and sync roles to persist, cancel, and execute durable mail send jobs.
INSERT INTO facai.workspaces (id, slug, name)
VALUES ('00000000-0000-0000-0000-000000000001', 'system-default', 'System Default')
ON CONFLICT DO NOTHING;

ALTER TABLE facai.background_jobs
  ADD COLUMN IF NOT EXISTS payload jsonb;

GRANT SELECT ON facai.workspaces TO getrich_mail_app, getrich_mail_sync;
GRANT SELECT, INSERT, UPDATE ON facai.background_jobs, facai.background_job_runs TO getrich_mail_app, getrich_mail_sync;
