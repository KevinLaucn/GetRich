-- A disconnected Nylas binding is retained for its archive and never reactivated by a stale callback.
ALTER TABLE facai.mail_accounts ADD COLUMN disconnected_at timestamptz;

CREATE OR REPLACE FUNCTION facai.list_local_nylas_bindings(app_id text, region text)
RETURNS TABLE (id text, email text, provider text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.grant_id, a.address, a.provider
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector = 'nylas'
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.provider_application_id = app_id AND a.provider_region = region
  ORDER BY lower(a.address), a.grant_id
$fn$;

CREATE OR REPLACE FUNCTION facai.upsert_local_nylas_binding(
  app_id text, region text, account_grant text, account_email text, account_provider text
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  IF coalesce(app_id, '') !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$'
    OR coalesce(region, '') NOT IN ('us', 'eu')
    OR char_length(coalesce(account_grant, '')) NOT BETWEEN 1 AND 1024
    OR char_length(coalesce(account_email, '')) NOT BETWEEN 3 AND 254
    OR position('@' IN account_email) < 2
    OR coalesce(account_provider, '') !~ '^[a-zA-Z0-9_-]{1,64}$'
  THEN
    RAISE EXCEPTION 'Invalid mailbox binding';
  END IF;

  INSERT INTO facai.mail_accounts AS a
    (workspace_id, address, provider, connector, grant_id, visibility, provider_application_id, provider_region)
  SELECT w.id, account_email, account_provider, 'nylas', account_grant, 'workspace', app_id, region
  FROM facai.workspaces w WHERE w.slug = 'studio'
  ON CONFLICT (workspace_id, connector, grant_id) DO UPDATE SET
    address = EXCLUDED.address, provider = EXCLUDED.provider
  WHERE a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.provider_application_id = EXCLUDED.provider_application_id
    AND a.provider_region = EXCLUDED.provider_region;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Mailbox binding unavailable for this installation';
  END IF;
END
$fn$;

CREATE OR REPLACE FUNCTION facai.local_tracking_account(app_id text, region text, grant_ref text)
RETURNS TABLE(workspace_id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.workspace_id, a.id
  FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector = 'nylas' AND a.visibility = 'workspace'
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.provider_application_id = app_id
    AND a.provider_region = region AND a.grant_id = grant_ref
$fn$;

CREATE OR REPLACE FUNCTION facai.resolve_local_nylas_thread(app_id text, region text, thread_ref uuid)
RETURNS TABLE (grant_ref text, external_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.grant_id, t.external_id
  FROM facai.mail_threads t
  JOIN facai.mail_accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
  JOIN facai.workspaces w ON w.id = t.workspace_id
  WHERE t.id = thread_ref AND w.slug = 'studio' AND a.connector = 'nylas'
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.provider_application_id = app_id AND a.provider_region = region
$fn$;

CREATE OR REPLACE FUNCTION facai.claim_nylas_webhook(app_id text, region text, token uuid)
RETURNS TABLE (id uuid, grant_ref text, email text, message_ref text, kind text, attempts integer, received_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH selected AS (
    SELECT j.id, a.grant_id, a.address
    FROM facai.nylas_webhook_jobs j
    JOIN facai.mail_accounts a ON a.workspace_id=j.workspace_id AND a.id=j.account_id
    JOIN facai.workspaces w ON w.id=a.workspace_id
    WHERE w.slug='studio' AND a.connector='nylas' AND a.owner_user_id IS NULL AND a.visibility='workspace'
      AND a.disconnected_at IS NULL AND a.provider_application_id=app_id AND a.provider_region=region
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

-- A worker can receive a provider 404 after revocation but before its local
-- transaction commits. Recheck the active binding once the revocation lock clears.
CREATE OR REPLACE FUNCTION facai.mark_local_mail_archive_missing(
  app_id text, region text, grant_ref text, ref text, sweep timestamptz
)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH active AS MATERIALIZED (
    SELECT a.workspace_id, a.id AS account_id
    FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id = a.workspace_id
    WHERE w.slug = 'studio' AND a.connector = 'nylas' AND a.visibility = 'workspace'
      AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL AND a.provider_application_id = app_id
      AND a.provider_region = region AND a.grant_id = grant_ref
    FOR KEY SHARE OF a
  )
  UPDATE facai.mail_messages m SET deleted_at=now()
  FROM active a
  WHERE m.workspace_id=a.workspace_id AND m.account_id=a.account_id AND m.external_id=ref AND m.provider_observed_at < sweep
    AND (m.archive_seen_at IS NULL OR m.archive_seen_at < sweep)
$fn$;

CREATE OR REPLACE FUNCTION facai.record_mail_pixel(token text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_read_receipts r SET first_opened_at = now()
  FROM facai.mail_accounts a
  WHERE a.workspace_id = r.workspace_id AND a.id = r.account_id AND a.disconnected_at IS NULL
    AND r.token_digest = token AND r.first_opened_at IS NULL
    AND (r.sent_at IS NOT NULL OR r.created_at > now() - interval '1 hour')
$fn$;

-- The server checks the opaque mailbox ID and the confirmation before this lock.
-- Recheck binding identity under the lock before touching the provider.
CREATE FUNCTION facai.lock_local_nylas_disconnect(app_id text, region text, grant_ref text, account_email text)
RETURNS TABLE (disconnected boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT a.disconnected_at IS NOT NULL
  FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector = 'nylas' AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.provider_application_id = app_id AND a.provider_region = region
    AND a.grant_id = grant_ref AND a.address = account_email
  FOR UPDATE OF a
$fn$;

CREATE FUNCTION facai.finish_local_nylas_disconnect(app_id text, region text, grant_ref text, account_email text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH updated AS (
    UPDATE facai.mail_accounts a SET disconnected_at = statement_timestamp()
    FROM facai.workspaces w
    WHERE w.id = a.workspace_id AND w.slug = 'studio' AND a.connector = 'nylas'
      AND a.owner_user_id IS NULL AND a.visibility = 'workspace' AND a.disconnected_at IS NULL
      AND a.provider_application_id = app_id AND a.provider_region = region
      AND a.grant_id = grant_ref AND a.address = account_email
    RETURNING a.workspace_id, a.id
  ), cancelled AS (
    UPDATE facai.nylas_webhook_jobs j
    SET finished_at = statement_timestamp(), lease_token = NULL, lease_until = NULL, last_error = 'account_disconnected'
    FROM updated a WHERE j.workspace_id = a.workspace_id AND j.account_id = a.id
      AND j.finished_at IS NULL
  )
  SELECT EXISTS (SELECT 1 FROM updated)
$fn$;

REVOKE ALL ON FUNCTION facai.lock_local_nylas_disconnect(text,text,text,text),
  facai.finish_local_nylas_disconnect(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.lock_local_nylas_disconnect(text,text,text,text),
  facai.finish_local_nylas_disconnect(text,text,text,text) TO getrich_mail_app;
