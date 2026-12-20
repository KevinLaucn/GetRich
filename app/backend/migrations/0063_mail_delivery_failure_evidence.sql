-- A provider bounce is independent of (and cannot undo) provider send
-- acceptance. Preserve one minimal failure witness per exact mailbox message.
CREATE TABLE facai.nylas_mail_delivery_failures (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  provider_message_id text NOT NULL CHECK (length(provider_message_id) BETWEEN 1 AND 1024),
  event_digest text NOT NULL CHECK (event_digest ~ '^[a-f0-9]{64}$'),
  smtp_code smallint NOT NULL CHECK (smtp_code BETWEEN 500 AND 599),
  reported_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (workspace_id, account_id, provider_message_id),
  UNIQUE (workspace_id, account_id, event_digest),
  FOREIGN KEY (workspace_id, account_id) REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);
REVOKE ALL ON facai.nylas_mail_delivery_failures FROM PUBLIC;
CREATE INDEX nylas_mail_delivery_failures_by_age
  ON facai.nylas_mail_delivery_failures(workspace_id,account_id,reported_at);
CREATE INDEX background_accepted_mail_provider_message
  ON facai.background_jobs(
    (payload->>'app_id'),(payload->>'region'),(payload->>'account_id'),(payload->>'provider_message_id')
  )
  WHERE queue='mail_send' AND job_type='mail.send' AND status='succeeded'
    AND payload->>'provider_message_id' IS NOT NULL;

CREATE FUNCTION facai.record_nylas_hard_bounce(
  app_id text, region text, grant_ref text, event_digest text,
  origin_id text, failure_code smallint
)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  INSERT INTO facai.nylas_mail_delivery_failures
    (workspace_id, account_id, provider_message_id, event_digest, smtp_code)
  SELECT a.workspace_id, a.account_id, origin_id, event_digest, failure_code
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  WHERE length(origin_id) BETWEEN 1 AND 1024
    AND event_digest ~ '^[a-f0-9]{64}$' AND failure_code BETWEEN 500 AND 599
  ON CONFLICT DO NOTHING
$fn$;

-- Ingress may precede recording the send acceptance. Do not publish the
-- evidence until the send job identifies that exact sent message in the same grant.
CREATE FUNCTION facai.get_nylas_mail_delivery_failure(
  app_id text, region text, grant_ref text, send_job uuid
)
RETURNS TABLE (smtp_code smallint, reported_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT f.smtp_code, f.reported_at
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.background_jobs j
    ON j.workspace_id='00000000-0000-0000-0000-000000000001'::uuid AND j.id=send_job
  JOIN facai.nylas_mail_delivery_failures f
    ON (f.workspace_id,f.account_id,f.provider_message_id)=
       (a.workspace_id,a.account_id,j.payload->>'provider_message_id')
  WHERE j.queue='mail_send' AND j.job_type='mail.send' AND j.status='succeeded'
    AND (j.payload->>'app_id',j.payload->>'region',j.payload->>'account_id')=
        (app_id,region,grant_ref)
$fn$;

REVOKE ALL ON FUNCTION facai.record_nylas_hard_bounce(text,text,text,text,text,smallint),
  facai.get_nylas_mail_delivery_failure(text,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.record_nylas_hard_bounce(text,text,text,text,text,smallint) TO getrich_mail_webhook;
GRANT EXECUTE ON FUNCTION facai.get_nylas_mail_delivery_failure(text,text,text,uuid) TO getrich_mail_app;

-- Keep accepted-job evidence for history. Drop orphan evidence from other
-- mailbox clients after a generous window for acceptance ordering/recovery.
CREATE OR REPLACE FUNCTION facai.prune_nylas_webhook_jobs(app_id text, region text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  DELETE FROM facai.nylas_webhook_jobs j
  USING facai.mail_accounts a, facai.workspaces w
  WHERE a.workspace_id=j.workspace_id AND a.id=j.account_id AND w.id=a.workspace_id
    AND w.slug='studio' AND a.connector='nylas' AND a.owner_user_id IS NULL AND a.visibility='workspace'
    AND a.provider_application_id=app_id AND a.provider_region=region
    AND j.finished_at < statement_timestamp()-interval '14 days';

  WITH orphan AS MATERIALIZED (
    SELECT f.workspace_id,f.account_id,f.provider_message_id
    FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id=a.workspace_id
    JOIN facai.nylas_mail_delivery_failures f ON (f.workspace_id,f.account_id)=(a.workspace_id,a.id)
    WHERE w.slug='studio' AND a.connector='nylas' AND a.owner_user_id IS NULL AND a.visibility='workspace'
      AND a.provider_application_id=app_id AND a.provider_region=region
      AND f.reported_at < statement_timestamp()-interval '14 days'
      AND NOT EXISTS (
        SELECT 1 FROM facai.background_jobs j
        WHERE j.workspace_id='00000000-0000-0000-0000-000000000001'::uuid
          AND j.queue='mail_send' AND j.job_type='mail.send' AND j.status='succeeded'
          AND (j.payload->>'app_id',j.payload->>'region',j.payload->>'account_id',j.payload->>'provider_message_id')=
              (app_id,region,a.grant_id,f.provider_message_id)
      )
    ORDER BY f.reported_at
    LIMIT 500
  )
  DELETE FROM facai.nylas_mail_delivery_failures f USING orphan o
  WHERE (f.workspace_id,f.account_id,f.provider_message_id)=(o.workspace_id,o.account_id,o.provider_message_id)
$fn$;
