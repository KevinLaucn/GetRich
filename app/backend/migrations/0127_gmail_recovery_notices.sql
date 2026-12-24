-- History-confirmed new messages may be recovered after the normal 30-minute
-- display horizon. Preserve the observation cutoff across delayed repair.
ALTER TABLE facai.gmail_bad_messages ADD COLUMN notification_not_before timestamptz;

-- A durable per-message, per-recipient receipt survives notification-event
-- retention and prevents an old History replay from notifying twice.
-- Pending older recoveries are flushed atomically with normal notification jobs.
CREATE TABLE facai.gmail_notice_receipts (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  external_message_id text NOT NULL,
  recipient_subject text NOT NULL,
  event_key text NOT NULL,
  workspace_scope text,
  source_account_id text,
  local_thread_id uuid,
  sender_label text,
  title_label text,
  preview_snippet text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  queued_at timestamptz,
  PRIMARY KEY(workspace_id,account_id,external_message_id,recipient_subject),
  FOREIGN KEY(workspace_id,account_id) REFERENCES facai.mail_accounts(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX gmail_notice_receipts_pending ON facai.gmail_notice_receipts(workspace_id,account_id,recipient_subject,created_at)
  WHERE queued_at IS NULL;
REVOKE ALL ON facai.gmail_notice_receipts FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON facai.gmail_notice_receipts TO getrich_mail_app,getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.gmail_record_bad_message_guarded(
  ws uuid, acct uuid, lease uuid, ext_id text, code text, detail text,
  request_started timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE failed_at timestamptz;
BEGIN
  PERFORM 1 FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND OR request_started IS NULL THEN RETURN false; END IF;

  failed_at := clock_timestamp();
  INSERT INTO facai.gmail_bad_messages AS b
    (workspace_id, account_id, external_message_id, error_code, error_detail,
     attempts, first_failed_at, last_failed_at, resolved_at)
  VALUES (ws, acct, ext_id, code, detail, 1, failed_at, failed_at, NULL)
  ON CONFLICT (workspace_id, account_id, external_message_id) DO UPDATE SET
    error_code = EXCLUDED.error_code,
    error_detail = EXCLUDED.error_detail,
    attempts = CASE WHEN b.resolved_at IS NOT NULL THEN 1 ELSE b.attempts + 1 END,
    last_failed_at = failed_at,
    notify_on_repair = CASE WHEN b.resolved_at IS NOT NULL THEN false ELSE b.notify_on_repair END,
    required_history_id = CASE WHEN b.resolved_at IS NOT NULL THEN NULL ELSE b.required_history_id END,
    notification_not_before = CASE WHEN b.resolved_at IS NOT NULL THEN NULL ELSE b.notification_not_before END,
    resolved_at = NULL
  WHERE b.last_failed_at <= request_started
    AND (b.resolved_at IS NULL OR b.resolved_at <= request_started);
  RETURN true;
END
$fn$;

-- Recheck the authoritative current archive before flushing delayed notices.
-- Already-read, moved, deleted or disconnected messages are suppressed.
CREATE FUNCTION facai.gmail_recovered_notice_eligible_ids(ws uuid,acct uuid,lease uuid,ids text[])
RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE eligible text[];
BEGIN
  PERFORM 1 FROM facai.gmail_mailbox_sync s
  WHERE (s.workspace_id,s.account_id)=(ws,acct) AND s.sync_lease_token=lease
    AND s.sync_lease_until>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'stale_sync_lease'; END IF;
  SELECT coalesce(array_agg(m.external_id),'{}'::text[]) INTO eligible
  FROM facai.gmail_mailbox_sync s
  JOIN facai.mail_accounts a ON (s.workspace_id,s.account_id)=(a.workspace_id,a.id)
  JOIN facai.mail_messages m ON (m.workspace_id,m.account_id)=(s.workspace_id,s.account_id)
  WHERE (s.workspace_id,s.account_id)=(ws,acct) AND s.sync_lease_token=lease
    AND a.connector='gmail' AND a.auth_status='active' AND a.disconnected_at IS NULL
    AND m.external_id=ANY(ids) AND m.deleted_at IS NULL AND m.direction='inbound' AND m.unread
    AND 'INBOX'=ANY(coalesce(m.gmail_label_ids,'{}'::text[]))
    AND NOT coalesce(m.gmail_label_ids,'{}'::text[]) && ARRAY['SENT','DRAFT','SPAM','TRASH'];
  RETURN eligible;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_recovered_notice_eligible_ids(uuid,uuid,uuid,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_recovered_notice_eligible_ids(uuid,uuid,uuid,text[]) TO getrich_mail_app,getrich_mail_sync;
