-- Nylas messages are still read through the provider, so keep receipts
-- independently of the eventually synchronized mail_messages table.
CREATE TABLE facai.mail_read_receipts (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  token_digest text PRIMARY KEY CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  provider_message_id text,
  provider_thread_id text,
  sent_at timestamptz,
  first_opened_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, account_id, provider_message_id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES facai.mail_accounts ON DELETE CASCADE
);
CREATE INDEX mail_receipts_by_thread
  ON facai.mail_read_receipts (workspace_id, account_id, provider_thread_id, sent_at DESC);

CREATE FUNCTION facai.local_tracking_account(app_id text, region text, grant_ref text)
RETURNS TABLE(workspace_id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.workspace_id, a.id
  FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector = 'nylas' AND a.visibility = 'workspace'
    AND a.owner_user_id IS NULL AND a.provider_application_id = app_id
    AND a.provider_region = region AND a.grant_id = grant_ref
$fn$;

CREATE FUNCTION facai.prepare_local_mail_receipt(app_id text, region text, grant_ref text, token text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  WITH inserted AS (
    INSERT INTO facai.mail_read_receipts (workspace_id, account_id, token_digest)
    SELECT workspace_id, account_id, token FROM facai.local_tracking_account(app_id, region, grant_ref)
    ON CONFLICT (token_digest) DO NOTHING RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM inserted) OR EXISTS (
    SELECT 1 FROM facai.mail_read_receipts r
    JOIN facai.local_tracking_account(app_id, region, grant_ref) a USING (workspace_id, account_id)
    WHERE r.token_digest = token
  )
$fn$;

CREATE FUNCTION facai.confirm_local_mail_receipt(
  app_id text, region text, grant_ref text, token text, message_ref text, thread_ref text
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_read_receipts r
  SET provider_message_id = message_ref, provider_thread_id = thread_ref, sent_at = coalesce(r.sent_at, now())
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  WHERE r.workspace_id = a.workspace_id AND r.account_id = a.account_id AND r.token_digest = token
    AND (r.provider_message_id IS NULL OR r.provider_message_id = message_ref)
$fn$;

CREATE FUNCTION facai.list_local_mail_receipts(
  app_id text, region text, grant_ref text, refs text[], by_thread boolean
) RETURNS TABLE (ref text, opened boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT DISTINCT ON (1) (CASE WHEN by_thread THEN r.provider_thread_id ELSE r.provider_message_id END),
    r.first_opened_at IS NOT NULL
  FROM facai.mail_read_receipts r
  JOIN facai.local_tracking_account(app_id, region, grant_ref) a USING (workspace_id, account_id)
  WHERE r.sent_at IS NOT NULL AND
    (CASE WHEN by_thread THEN r.provider_thread_id ELSE r.provider_message_id END) = ANY(refs)
  ORDER BY 1, r.sent_at DESC, r.token_digest
$fn$;

CREATE ROLE getrich_mail_pixel LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT USAGE ON SCHEMA facai TO getrich_mail_pixel;
CREATE FUNCTION facai.record_mail_pixel(token text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_read_receipts SET first_opened_at = now()
  WHERE token_digest = token AND first_opened_at IS NULL
    AND (sent_at IS NOT NULL OR created_at > now() - interval '1 hour')
$fn$;

REVOKE ALL ON FUNCTION facai.local_tracking_account(text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.prepare_local_mail_receipt(text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.confirm_local_mail_receipt(text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.list_local_mail_receipts(text,text,text,text[],boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.record_mail_pixel(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.prepare_local_mail_receipt(text,text,text,text),
  facai.confirm_local_mail_receipt(text,text,text,text,text,text),
  facai.list_local_mail_receipts(text,text,text,text[],boolean) TO getrich_mail_app;
GRANT EXECUTE ON FUNCTION facai.record_mail_pixel(text) TO getrich_mail_pixel;
