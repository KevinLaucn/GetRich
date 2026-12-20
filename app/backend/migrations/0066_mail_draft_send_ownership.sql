-- A durable send claim identifies the source draft without copying its content.
-- The enqueuer serializes claims within an original mailbox and writes the job and
-- claim in one transaction. Job terminal state controls later draft admission.
CREATE TABLE facai.mail_draft_send_claims (
  workspace_id uuid NOT NULL,
  job_id uuid NOT NULL,
  owner_scope text NOT NULL,
  app_id text NOT NULL,
  region text NOT NULL,
  grant_ref text NOT NULL,
  local_draft_id uuid NOT NULL,
  provider_draft_id text,
  provider_revision text,
  PRIMARY KEY (workspace_id, job_id),
  FOREIGN KEY (workspace_id, job_id) REFERENCES facai.background_jobs(workspace_id, id) ON DELETE CASCADE,
  CHECK ((provider_draft_id IS NULL) = (provider_revision IS NULL)),
  CHECK (length(owner_scope) = 64),
  CHECK (provider_revision IS NULL OR length(provider_revision) = 64)
);
CREATE INDEX mail_draft_send_claims_local
  ON facai.mail_draft_send_claims (workspace_id, app_id, region, grant_ref, owner_scope, local_draft_id);
CREATE INDEX mail_draft_send_claims_provider
  ON facai.mail_draft_send_claims (workspace_id, app_id, region, grant_ref, provider_draft_id)
  WHERE provider_draft_id IS NOT NULL;
REVOKE ALL ON facai.mail_draft_send_claims FROM PUBLIC;
GRANT SELECT, INSERT ON facai.mail_draft_send_claims TO getrich_mail_app;
GRANT SELECT ON facai.mail_draft_send_claims TO getrich_mail_sync;
