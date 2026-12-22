CREATE TABLE facai.nylas_webhook_grant_cooldown (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  until_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id,account_id),
  FOREIGN KEY (workspace_id,account_id) REFERENCES facai.mail_accounts(workspace_id,id) ON DELETE CASCADE
);
REVOKE ALL ON facai.nylas_webhook_grant_cooldown FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.claim_nylas_webhook(app_id text, region text, token uuid)
RETURNS TABLE (id uuid, grant_ref text, email text, message_ref text, kind text, attempts integer, received_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH selected AS (
    SELECT j.id, a.grant_id, a.address
    FROM facai.nylas_webhook_jobs j
    JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(j.workspace_id,j.account_id)
    JOIN facai.workspaces w ON w.id=a.workspace_id
    WHERE w.slug='studio' AND a.connector='nylas' AND a.owner_user_id IS NULL AND a.visibility='workspace'
      AND a.disconnected_at IS NULL AND a.provider_application_id=app_id AND a.provider_region=region
      AND j.finished_at IS NULL AND j.available_at<=statement_timestamp()
      AND (j.lease_until IS NULL OR j.lease_until<=statement_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM facai.nylas_webhook_grant_cooldown c
        WHERE (c.workspace_id,c.account_id)=(j.workspace_id,j.account_id) AND c.until_at>statement_timestamp()
      )
    ORDER BY j.available_at,j.received_at,j.id LIMIT 1
    FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE facai.nylas_webhook_jobs j
  SET lease_token=token,lease_until=statement_timestamp()+interval '2 minutes',attempts=j.attempts+1
  FROM selected s WHERE j.id=s.id
  RETURNING j.id,s.grant_id,s.address,j.message_ref,j.kind,j.attempts,j.received_at
$fn$;

-- Persist the provider deadline and release precisely this leased job
-- atomically, even if the individual job exhausted its retry budget.
CREATE FUNCTION facai.finish_nylas_webhook_rate_limited(
  app_id text, region text, job uuid, token uuid, retry_at timestamptz, cooldown_at timestamptz
)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH changed AS (
    UPDATE facai.nylas_webhook_jobs j
    SET lease_token=NULL,lease_until=NULL,last_error='provider_limit',
      available_at=CASE WHEN retry_at IS NULL THEN statement_timestamp()
        ELSE greatest(retry_at,cooldown_at) END,
      finished_at=CASE WHEN retry_at IS NULL THEN statement_timestamp() ELSE NULL END
    FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id=a.workspace_id
    WHERE j.id=job AND j.lease_token=token AND j.finished_at IS NULL AND cooldown_at IS NOT NULL
      AND (a.workspace_id,a.id)=(j.workspace_id,j.account_id)
      AND w.slug='studio' AND a.connector='nylas' AND a.owner_user_id IS NULL AND a.visibility='workspace'
      AND a.disconnected_at IS NULL AND a.provider_application_id=app_id AND a.provider_region=region
    RETURNING j.workspace_id,j.account_id
  ), parked AS (
    INSERT INTO facai.nylas_webhook_grant_cooldown AS c(workspace_id,account_id,until_at)
      SELECT workspace_id,account_id,cooldown_at FROM changed
    ON CONFLICT(workspace_id,account_id) DO UPDATE SET until_at=greatest(c.until_at,excluded.until_at)
    RETURNING 1
  ) SELECT EXISTS(SELECT 1 FROM parked)
$fn$;

REVOKE ALL ON FUNCTION facai.finish_nylas_webhook_rate_limited(text,text,uuid,uuid,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.finish_nylas_webhook_rate_limited(text,text,uuid,uuid,timestamptz,timestamptz)
  TO getrich_mail_sync;
