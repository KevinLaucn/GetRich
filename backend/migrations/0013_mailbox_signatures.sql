-- Mailbox defaults are private to the existing workspace and authorization scope.
ALTER TABLE facai.mail_accounts ADD COLUMN signature_html text NOT NULL DEFAULT ''
  CHECK (octet_length(signature_html) <= 4096);

-- Keep the old projection in place for already-built workers and older deployments.
CREATE FUNCTION facai.list_local_nylas_signature_accounts(app_id text, region text)
RETURNS TABLE (id text, email text, provider text, "senderName" text, "signatureHtml" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT b.id, b.email, b.provider, b."senderName", a.signature_html
  FROM facai.list_local_nylas_mail_accounts(app_id, region) b
  CROSS JOIN LATERAL facai.local_tracking_account(app_id, region, b.id) scope
  JOIN facai.mail_accounts a ON a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  ORDER BY lower(b.email), b.id
$fn$;

CREATE FUNCTION facai.set_local_mailbox_signature(app_id text, region text, grant_ref text, markup text)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_accounts a SET signature_html = markup
  FROM facai.local_tracking_account(app_id, region, grant_ref) scope
  WHERE a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  RETURNING a.signature_html
$fn$;

REVOKE ALL ON FUNCTION facai.list_local_nylas_signature_accounts(text,text),
  facai.set_local_mailbox_signature(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.list_local_nylas_signature_accounts(text,text),
  facai.set_local_mailbox_signature(text,text,text,text) TO getrich_mail_app;
