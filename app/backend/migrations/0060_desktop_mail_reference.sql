-- Resolve the desktop archive reference only in the caller's resolved mailbox and original thread.
CREATE FUNCTION facai.resolve_local_mail_message(app_id text, region text, grant_ref text, thread_ref text, message_ref uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT m.external_id
  FROM facai.local_tracking_account(app_id, region, grant_ref) n
  JOIN facai.mail_messages m USING (workspace_id, account_id)
  JOIN facai.mail_threads t
    ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
  WHERE m.id = message_ref AND t.external_id = thread_ref AND m.deleted_at IS NULL
$fn$;

REVOKE ALL ON FUNCTION facai.resolve_local_mail_message(text,text,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.resolve_local_mail_message(text,text,text,text,uuid) TO getrich_mail_app;
