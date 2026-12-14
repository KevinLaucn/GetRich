ALTER TABLE facai.mail_accounts
  ADD COLUMN provider_application_id text,
  ADD COLUMN provider_region text,
  ADD CONSTRAINT mail_accounts_provider_scope CHECK (
    (provider_application_id IS NULL AND provider_region IS NULL)
    OR (connector = 'nylas' AND provider_application_id IS NOT NULL
      AND provider_application_id ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$'
      AND provider_region IS NOT NULL AND provider_region IN ('us', 'eu'))
  );

CREATE ROLE getrich_mail_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT USAGE ON SCHEMA facai TO getrich_mail_app;

-- This installation is loopback-only and represents the single studio
-- workspace. Do not expose private mailboxes via this compatibility service.
CREATE FUNCTION facai.list_local_nylas_bindings(app_id text, region text)
RETURNS TABLE (id text, email text, provider text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.grant_id, a.address, a.provider
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector = 'nylas'
    AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.provider_application_id = app_id AND a.provider_region = region
  ORDER BY lower(a.address), a.grant_id
$fn$;

CREATE FUNCTION facai.upsert_local_nylas_binding(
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
  WHERE a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.provider_application_id = EXCLUDED.provider_application_id
    AND a.provider_region = EXCLUDED.provider_region;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Mailbox binding unavailable for this installation';
  END IF;
END
$fn$;

REVOKE ALL ON FUNCTION facai.list_local_nylas_bindings(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.upsert_local_nylas_binding(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.list_local_nylas_bindings(text, text) TO getrich_mail_app;
GRANT EXECUTE ON FUNCTION facai.upsert_local_nylas_binding(text, text, text, text, text) TO getrich_mail_app;
