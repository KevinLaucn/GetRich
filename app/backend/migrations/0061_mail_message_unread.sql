-- Do not clear unread on unseen siblings when an already open reader sees one message.
CREATE FUNCTION facai.patch_local_mail_message_unread(
  app_id text, region text, grant_ref text, provider_thread text,
  provider_message text, observed timestamptz, next_unread boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE ws uuid; acct uuid;
BEGIN
  SELECT a.workspace_id, a.account_id INTO ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  UPDATE facai.mail_messages m SET unread = next_unread, provider_observed_at = observed
  FROM facai.mail_threads t
  WHERE (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    AND m.workspace_id = ws AND m.account_id = acct
    AND t.external_id = provider_thread AND m.external_id = provider_message
    AND m.deleted_at IS NULL
    AND (m.provider_observed_at IS NULL OR m.provider_observed_at <= observed);
END
$fn$;

REVOKE ALL ON FUNCTION facai.patch_local_mail_message_unread(text,text,text,text,text,timestamptz,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.patch_local_mail_message_unread(text,text,text,text,text,timestamptz,boolean) TO getrich_mail_app;
