-- Pub/Sub records never follow a mutable email-address lookup after ingress.
ALTER TABLE facai.gmail_pubsub_notifications
  ADD COLUMN IF NOT EXISTS workspace_id uuid,
  ADD COLUMN IF NOT EXISTS account_id uuid,
  ADD COLUMN IF NOT EXISTS auth_generation integer;
ALTER TABLE facai.mail_accounts ADD COLUMN IF NOT EXISTS gmail_bound_at timestamptz
  NOT NULL DEFAULT clock_timestamp();

CREATE FUNCTION facai.gmail_touch_binding_epoch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF NEW.connector = 'gmail' AND NEW.auth_generation IS DISTINCT FROM OLD.auth_generation THEN
    NEW.gmail_bound_at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER gmail_touch_binding_epoch BEFORE UPDATE ON facai.mail_accounts
FOR EACH ROW EXECUTE FUNCTION facai.gmail_touch_binding_epoch();

-- Existing email-only rows cannot safely prove which Google identity generated
-- them. Fallback History replay recovers from the committed cursor instead.
UPDATE facai.gmail_pubsub_notifications
SET status = 'ignored', processed_at = clock_timestamp(), lease_token = NULL,
    lease_until = NULL, last_error = 'legacy_unscoped_notification'
WHERE status IN ('pending','processing') AND account_id IS NULL;

CREATE INDEX gmail_pubsub_account_due_idx
ON facai.gmail_pubsub_notifications(account_id, auth_generation, available_at, received_at, id)
WHERE status IN ('pending', 'processing') AND account_id IS NOT NULL;

CREATE FUNCTION facai.gmail_enqueue_pubsub_notification_scoped(
  target_email text, target_history_id numeric(20, 0), target_message_id text,
  target_publish_time timestamptz, expected_client_id text
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE identity record; inserted_count integer;
BEGIN
  SELECT a.workspace_id, a.id, a.auth_generation, a.gmail_bound_at
  INTO identity
  FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector = 'gmail'
    AND lower(btrim(a.address)) = lower(btrim(target_email))
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.auth_status = 'active'
    AND (expected_client_id IS NULL OR a.provider_application_id = expected_client_id)
  FOR UPDATE OF a;
  IF NOT FOUND THEN RETURN 'unknown_mailbox'; END IF;

  -- A queued signed notification can arrive after a mailbox is rebound. When
  -- the provider supplies publishTime, it must not predate this identity epoch.
  IF target_publish_time IS NOT NULL AND target_publish_time < identity.gmail_bound_at THEN
    RETURN 'stale_notification';
  END IF;

  INSERT INTO facai.gmail_pubsub_notifications
    (email_address, history_id, message_id, publish_time, workspace_id, account_id, auth_generation)
  VALUES (lower(btrim(target_email)), target_history_id, target_message_id,
          target_publish_time, identity.workspace_id, identity.id, identity.auth_generation)
  ON CONFLICT (email_address, message_id) DO NOTHING;
  GET DIAGNOSTICS inserted_count = ROW_COUNT;
  IF inserted_count = 0 THEN RETURN 'duplicate'; END IF;

  -- Queue and upstream watermark are committed together; duplicate delivery
  -- from an old binding cannot update the currently authorized mailbox.
  PERFORM facai.gmail_record_observed_history_id(identity.workspace_id, identity.id, target_history_id);
  RETURN 'inserted';
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_enqueue_pubsub_notification_scoped(text,numeric,text,timestamptz,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_enqueue_pubsub_notification_scoped(text,numeric,text,timestamptz,text)
  TO getrich_mail_webhook, getrich_mail_sync, getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.gmail_enqueue_pubsub_notification(
  target_email text, target_history_id numeric(20,0), target_message_id text, target_publish_time timestamptz
)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT facai.gmail_enqueue_pubsub_notification_scoped(target_email,target_history_id,target_message_id,target_publish_time,NULL) = 'inserted'
$fn$;

-- Record if an incremental messagesAdded request failed before persistence.
-- The repair inherits this eligibility rather than silently dropping a notice.
ALTER TABLE facai.gmail_bad_messages
  ADD COLUMN IF NOT EXISTS notify_on_repair boolean NOT NULL DEFAULT false;

CREATE FUNCTION facai.gmail_mark_repair_notification_eligible(
  ws uuid, acct uuid, lease uuid, ext_id text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM 1 FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE facai.gmail_bad_messages b SET notify_on_repair = true
  WHERE b.workspace_id = ws AND b.account_id = acct AND b.external_message_id = ext_id
    AND b.resolved_at IS NULL;
  RETURN true;
END
$fn$;

-- Under the very same archive transaction and lock as the actual write,
-- determine first persistence and canonical local notification navigation.
-- Only the application/worker can use the wrapper, not webhook ingress.
CREATE FUNCTION facai.gmail_upsert_message_notification_candidate(
  ws uuid, acct uuid, msg jsonb, observed timestamptz
)
RETURNS TABLE(local_message_id uuid, local_thread_id uuid, first_persisted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE expected_lease uuid; before_exists boolean; stored uuid;
BEGIN
  expected_lease := nullif(msg->>'expected_lease_token','')::uuid;
  PERFORM 1 FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = expected_lease AND s.sync_lease_until > clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'stale_sync_lease'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  SELECT EXISTS (SELECT 1 FROM facai.mail_messages m
    WHERE m.workspace_id=ws AND m.account_id=acct AND m.external_id=msg->>'id') INTO before_exists;
  stored := facai.gmail_upsert_message(ws,acct,msg,observed);
  RETURN QUERY
  SELECT m.id, coalesce(ct.conversation_id,m.thread_id), NOT before_exists
  FROM facai.mail_messages m
  LEFT JOIN facai.mail_conversation_threads ct
    ON ct.workspace_id=m.workspace_id AND ct.account_id=m.account_id AND ct.thread_id=m.thread_id AND ct.unlinked_at IS NULL
  WHERE m.workspace_id=ws AND m.account_id=acct AND m.id=stored AND m.deleted_at IS NULL;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_mark_repair_notification_eligible(uuid,uuid,uuid,text),
  facai.gmail_upsert_message_notification_candidate(uuid,uuid,jsonb,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_mark_repair_notification_eligible(uuid,uuid,uuid,text),
  facai.gmail_upsert_message_notification_candidate(uuid,uuid,jsonb,timestamptz)
TO getrich_mail_app,getrich_mail_sync;
