-- Raw webhook payloads, mailbox credentials and mail bodies never enter this queue.
CREATE ROLE getrich_mail_webhook LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE getrich_mail_sync LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT USAGE ON SCHEMA facai TO getrich_mail_webhook, getrich_mail_sync;

CREATE TABLE facai.nylas_webhook_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  delivery_digest text NOT NULL CHECK (delivery_digest ~ '^[a-f0-9]{64}$'),
  message_ref text NOT NULL CHECK (length(message_ref) BETWEEN 1 AND 1024),
  kind text NOT NULL CHECK (kind IN ('message.created', 'message.updated', 'message.deleted')),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  finished_at timestamptz,
  last_error text CHECK (last_error IS NULL OR last_error ~ '^[a-z_]{1,40}$'),
  FOREIGN KEY (workspace_id, account_id) REFERENCES facai.mail_accounts ON DELETE CASCADE,
  UNIQUE (workspace_id, account_id, delivery_digest)
);
CREATE INDEX nylas_webhook_jobs_available ON facai.nylas_webhook_jobs (available_at, received_at, id)
  WHERE finished_at IS NULL;
CREATE INDEX nylas_webhook_jobs_finished ON facai.nylas_webhook_jobs (finished_at)
  WHERE finished_at IS NOT NULL;

CREATE FUNCTION facai.enqueue_nylas_webhook(app_id text, region text, grant_ref text, delivery text, message_ref text, kind text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  INSERT INTO facai.nylas_webhook_jobs (workspace_id,account_id,delivery_digest,message_ref,kind)
    SELECT a.workspace_id,a.account_id,delivery,message_ref,kind
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    ON CONFLICT (workspace_id,account_id,delivery_digest) DO NOTHING
$fn$;

CREATE FUNCTION facai.claim_nylas_webhook(app_id text, region text, token uuid)
RETURNS TABLE (id uuid, grant_ref text, email text, message_ref text, kind text, attempts integer, received_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH selected AS (
    SELECT j.id, a.grant_id, a.address
    FROM facai.nylas_webhook_jobs j
    JOIN facai.mail_accounts a ON a.workspace_id=j.workspace_id AND a.id=j.account_id
    JOIN facai.workspaces w ON w.id=a.workspace_id
    WHERE w.slug='studio' AND a.connector='nylas' AND a.owner_user_id IS NULL AND a.visibility='workspace'
      AND a.provider_application_id=app_id AND a.provider_region=region
      AND j.finished_at IS NULL AND j.available_at <= statement_timestamp()
      AND (j.lease_until IS NULL OR j.lease_until <= statement_timestamp())
    ORDER BY j.available_at, j.received_at, j.id LIMIT 1
    FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE facai.nylas_webhook_jobs j
    SET lease_token=token, lease_until=statement_timestamp()+interval '2 minutes', attempts=j.attempts+1
    FROM selected s WHERE j.id=s.id
    RETURNING j.id,s.grant_id,s.address,j.message_ref,j.kind,j.attempts,j.received_at
$fn$;

CREATE FUNCTION facai.finish_nylas_webhook(job uuid, token uuid, retry_at timestamptz, error_code text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH changed AS (
    UPDATE facai.nylas_webhook_jobs j
    SET lease_token=NULL, lease_until=NULL, last_error=error_code,
      available_at=coalesce(retry_at, statement_timestamp()),
      finished_at=CASE WHEN retry_at IS NULL THEN statement_timestamp() ELSE NULL END
    WHERE j.id=job AND j.lease_token=token AND j.finished_at IS NULL
    RETURNING 1
  ) SELECT EXISTS(SELECT 1 FROM changed)
$fn$;

CREATE FUNCTION facai.prune_nylas_webhook_jobs(app_id text, region text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  DELETE FROM facai.nylas_webhook_jobs j
  USING facai.mail_accounts a, facai.workspaces w
  WHERE a.workspace_id=j.workspace_id AND a.id=j.account_id AND w.id=a.workspace_id
    AND w.slug='studio' AND a.connector='nylas' AND a.owner_user_id IS NULL AND a.visibility='workspace'
    AND a.provider_application_id=app_id AND a.provider_region=region
    AND j.finished_at < statement_timestamp()-interval '14 days'
$fn$;

REVOKE ALL ON FUNCTION facai.enqueue_nylas_webhook(text,text,text,text,text,text),
  facai.claim_nylas_webhook(text,text,uuid), facai.finish_nylas_webhook(uuid,uuid,timestamptz,text),
  facai.prune_nylas_webhook_jobs(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.enqueue_nylas_webhook(text,text,text,text,text,text) TO getrich_mail_webhook;
GRANT EXECUTE ON FUNCTION facai.claim_nylas_webhook(text,text,uuid),
  facai.finish_nylas_webhook(uuid,uuid,timestamptz,text), facai.prune_nylas_webhook_jobs(text,text),
  facai.list_local_nylas_mail_accounts(text,text),
  facai.write_local_mail_archive(text,text,text,jsonb,timestamptz,timestamptz),
  facai.local_mail_archive_message_refs(text,text,text,text[]),
  facai.claim_local_mail_archive(text,text,text,text),
  facai.commit_local_mail_archive(text,text,text,text,jsonb),
  facai.missing_local_mail_archive(text,text,text,timestamptz),
  facai.mark_local_mail_archive_missing(text,text,text,text,timestamptz)
  TO getrich_mail_sync;
