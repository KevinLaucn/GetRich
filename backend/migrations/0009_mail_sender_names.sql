ALTER TABLE facai.mail_accounts
  ADD COLUMN sender_display_name text NOT NULL DEFAULT '',
  ADD CONSTRAINT mail_account_valid_sender_name CHECK (
    char_length(sender_display_name) <= 100 AND sender_display_name !~ '[[:cntrl:]]'
  );

CREATE FUNCTION facai.list_local_nylas_mail_accounts(app_id text, region text)
RETURNS TABLE (id text, email text, provider text, "senderName" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.grant_id, a.address, a.provider, a.sender_display_name
  FROM facai.mail_accounts a JOIN facai.list_local_nylas_bindings(app_id, region) b ON b.id = a.grant_id
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector = 'nylas' AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace' AND a.provider_application_id = app_id AND a.provider_region = region
  ORDER BY lower(a.address), a.grant_id
$fn$;

CREATE FUNCTION facai.set_local_mail_sender_name(app_id text, region text, grant_ref text, display_name text)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_accounts a SET sender_display_name = display_name
  FROM facai.local_tracking_account(app_id, region, grant_ref) scope
  WHERE a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  RETURNING a.sender_display_name
$fn$;

REVOKE ALL ON FUNCTION facai.list_local_nylas_mail_accounts(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.set_local_mail_sender_name(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.list_local_nylas_mail_accounts(text,text),
  facai.set_local_mail_sender_name(text,text,text,text) TO getrich_mail_app;
