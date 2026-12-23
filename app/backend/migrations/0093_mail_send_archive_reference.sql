-- Resolve the accepted provider receipt to the same identity used by the reader.
CREATE FUNCTION facai.find_local_mail_message_id(app_id text, region text, grant_ref text, thread_ref text, message_ref text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT m.id
  FROM facai.local_tracking_account(app_id, region, grant_ref) n
  JOIN facai.mail_messages m USING (workspace_id, account_id)
  JOIN facai.mail_threads t
    ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
  WHERE m.external_id = message_ref AND t.external_id = thread_ref AND m.deleted_at IS NULL
$fn$;

REVOKE ALL ON FUNCTION facai.find_local_mail_message_id(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.find_local_mail_message_id(text,text,text,text,text) TO getrich_mail_app;
