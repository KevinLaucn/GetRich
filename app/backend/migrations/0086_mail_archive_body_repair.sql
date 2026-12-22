-- Persist a verified provider body without changing message/thread metadata,
-- or recreating mail deleted after the provider read began.
CREATE FUNCTION facai.fill_local_mail_archive_body(
  app_id text, region text, grant_ref text, provider_thread text, provider_message text,
  observed timestamptz, body text
)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  local_message uuid;
  thread_ref text;
  deleted timestamptz;
  last_observed timestamptz;
BEGIN
  SELECT a.workspace_id,a.account_id INTO ws,acct
  FROM facai.local_tracking_account(app_id,region,grant_ref) a;
  IF NOT FOUND OR observed IS NULL OR body IS NULL THEN RETURN 'protected'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text,114));
  PERFORM 1 FROM facai.mail_accounts a WHERE (a.workspace_id,a.id)=(ws,acct)
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility='workspace'
    AND (a.connector,a.provider_application_id,a.provider_region,a.grant_id)=('nylas',app_id,region,grant_ref)
  FOR KEY SHARE OF a;
  IF NOT FOUND THEN RETURN 'protected'; END IF;

  SELECT m.id,t.external_id,m.deleted_at,m.provider_observed_at
  INTO local_message,thread_ref,deleted,last_observed
  FROM facai.mail_messages m JOIN facai.mail_threads t
    ON (t.workspace_id,t.account_id,t.id)=(m.workspace_id,m.account_id,m.thread_id)
  WHERE (m.workspace_id,m.account_id,m.external_id)=(ws,acct,provider_message);
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM facai.mail_archive_absence a
      WHERE (a.workspace_id,a.account_id,a.external_id)=(ws,acct,provider_message)
        AND a.observed_at>=observed)
    THEN RETURN 'protected'; END IF;
    RETURN 'not_archived';
  END IF;
  IF deleted IS NOT NULL OR thread_ref IS DISTINCT FROM provider_thread THEN RETURN 'protected'; END IF;
  IF EXISTS (SELECT 1 FROM facai.mail_message_bodies b
    WHERE (b.workspace_id,b.account_id,b.message_id)=(ws,acct,local_message))
  THEN RETURN 'available'; END IF;
  IF last_observed>observed THEN RETURN 'protected'; END IF;

  INSERT INTO facai.mail_message_bodies(workspace_id,account_id,message_id,original_body,archived_at)
  VALUES(ws,acct,local_message,body,observed) ON CONFLICT (workspace_id,account_id,message_id) DO NOTHING;
  RETURN 'available';
END
$fn$;

REVOKE ALL ON FUNCTION facai.fill_local_mail_archive_body(text,text,text,text,text,timestamptz,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.fill_local_mail_archive_body(text,text,text,text,text,timestamptz,text)
  TO getrich_mail_app, getrich_mail_sync;
