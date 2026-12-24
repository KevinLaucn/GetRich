-- Bootstrap live history has its own checkpoint and pagination state.
-- Neither is an authoritative full-mailbox checkpoint until the list and
-- absence scan complete under the same generation/lease.
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN bootstrap_live_history_id numeric(20,0),
  ADD COLUMN bootstrap_live_page_token text,
  ADD COLUMN manual_resync_requested boolean NOT NULL DEFAULT false;

-- API can request a non-destructive rebuild without doing a long request or
-- invalidating an active worker's current lease. Only the exact current
-- workspace identity/generation can request it.
CREATE FUNCTION facai.gmail_request_manual_resync(ws uuid, acct uuid, expected_generation integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  PERFORM 1 FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id=a.workspace_id
  WHERE a.workspace_id=ws AND a.id=acct AND w.slug='studio'
    AND a.connector='gmail' AND a.auth_status='active' AND a.disconnected_at IS NULL
    AND a.visibility='workspace' AND a.owner_user_id IS NULL
    AND a.auth_generation=expected_generation
  FOR UPDATE OF a;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO facai.gmail_mailbox_sync AS sync(workspace_id,account_id,manual_resync_requested)
  VALUES(ws,acct,true)
  ON CONFLICT (workspace_id,account_id) DO UPDATE
  SET manual_resync_requested=CASE WHEN sync.baseline_history_id IS NOT NULL
      THEN sync.manual_resync_requested ELSE true END,updated_at=clock_timestamp();
  RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_request_manual_resync(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_request_manual_resync(uuid,uuid,integer) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.gmail_finish_scan(
  ws uuid, acct uuid, lease uuid, scan_gen bigint, next_history numeric(20, 0)
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  UPDATE facai.gmail_mailbox_sync s
  SET history_id = greatest(coalesce(s.history_id, 0), next_history),
      observed_latest_history_id = greatest(coalesce(s.observed_latest_history_id, 0), next_history),
      last_history_sync_at = clock_timestamp(), last_full_sync_at = clock_timestamp(),
      sync_status = CASE WHEN EXISTS (
        SELECT 1 FROM facai.gmail_bad_messages b
        WHERE b.workspace_id = ws AND b.account_id = acct AND b.resolved_at IS NULL
      ) THEN 'repair_needed' ELSE 'idle' END,
      last_error = NULL, baseline_history_id = NULL, scan_started_at = NULL,
      bootstrap_page_token = NULL, bootstrap_list_complete = false,
      history_page_token = NULL, history_target_id = NULL,
      bootstrap_live_history_id=NULL, bootstrap_live_page_token=NULL, updated_at = clock_timestamp()
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
    AND s.scan_generation = scan_gen AND s.bootstrap_list_complete
    AND s.scan_started_at IS NOT NULL AND s.baseline_history_id IS NOT NULL
    AND next_history >= s.baseline_history_id
    AND (s.bootstrap_live_history_id IS NULL OR (
      s.bootstrap_live_page_token IS NULL AND next_history=s.bootstrap_live_history_id
    ));
  IF NOT FOUND THEN RETURN false; END IF;

  DELETE FROM facai.gmail_scan_seen_ids
  WHERE workspace_id = ws AND account_id = acct AND scan_generation <= scan_gen;
  RETURN true;
END
$fn$;

-- A live messagesAdded event may follow an overlapping backfill write. The
-- caller uses the durable per-message notification event key for deduplication,
-- and only still-eligible archived messages may produce a notification.
CREATE OR REPLACE FUNCTION facai.gmail_upsert_message_notification_candidate(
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
  WHERE m.workspace_id=ws AND m.account_id=acct AND m.id=stored AND m.deleted_at IS NULL
    AND m.direction='inbound' AND 'INBOX'=ANY(coalesce(m.gmail_label_ids,'{}'::text[]))
    AND NOT coalesce(m.gmail_label_ids,'{}'::text[]) && ARRAY['SENT','DRAFT','SPAM','TRASH'];
END
$fn$;
