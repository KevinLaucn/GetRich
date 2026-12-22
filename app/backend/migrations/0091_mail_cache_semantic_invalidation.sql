-- Use the same committed semantic clock as desktop replay, not the provider
-- observation timestamp. Keep the existing archive writer and its privileges.
-- Direction-only updates can also affect the Web projection.
CREATE OR REPLACE FUNCTION facai.touch_mail_message_delta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF (
       NEW.external_id,NEW.thread_id,NEW.message_at,NEW.subject,NEW.snippet,NEW.sender,
       NEW.recipients,NEW.direction,NEW.unread,NEW.starred,NEW.deleted_at
     ) IS DISTINCT FROM (
       OLD.external_id,OLD.thread_id,OLD.message_at,OLD.subject,OLD.snippet,OLD.sender,
       OLD.recipients,OLD.direction,OLD.unread,OLD.starred,OLD.deleted_at
     ) THEN
    NEW.desktop_changed_at:=facai.next_desktop_mail_change(NEW.workspace_id,NEW.account_id);
  END IF;
  RETURN NEW;
END
$fn$;

CREATE FUNCTION facai.write_local_mail_archive_with_change(
  app_id text, region text, grant_ref text, message jsonb, observed timestamptz, sweep timestamptz
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  before_clock timestamptz;
  after_clock timestamptz;
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct
    FROM facai.local_tracking_account(app_id, region, grant_ref) a;
  -- Serialize before/after reads with the existing ingestion transaction.
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  SELECT c.changed_at INTO before_clock FROM facai.desktop_mail_clock c
    WHERE (c.workspace_id, c.account_id) = (ws, acct);
  PERFORM facai.write_local_mail_archive(app_id, region, grant_ref, message, observed, sweep);
  SELECT c.changed_at INTO after_clock FROM facai.desktop_mail_clock c
    WHERE (c.workspace_id, c.account_id) = (ws, acct);
  RETURN before_clock IS DISTINCT FROM after_clock;
END
$fn$;

REVOKE ALL ON FUNCTION facai.write_local_mail_archive_with_change(text,text,text,jsonb,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.write_local_mail_archive_with_change(text,text,text,jsonb,timestamptz,timestamptz) TO getrich_mail_app, getrich_mail_sync;
