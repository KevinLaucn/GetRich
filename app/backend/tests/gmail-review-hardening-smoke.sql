-- Run against isolated migrated database, never a production archive.
BEGIN;
DO $fixture$
DECLARE
  ws uuid;
  acct uuid;
  empty_acct uuid;
  lease uuid := gen_random_uuid();
  started timestamptz;
  app text := 'review-hardening-fixture';
  grant_ref text := 'gmail:review-hardening@example.test';
  empty_grant text := 'gmail:review-empty@example.test';
  msg jsonb;
  health jsonb;
BEGIN
  SELECT workspace_id, account_id INTO STRICT ws, acct
  FROM facai.gmail_upsert_account_with_sub(app, grant_ref, 'review-hardening@example.test', 'review-hardening-sub', NULL);
  SELECT account_id INTO STRICT empty_acct
  FROM facai.gmail_upsert_account_with_sub(app, empty_grant, 'review-empty@example.test', 'review-empty-sub', NULL);
  PERFORM facai.gmail_upsert_account_with_sub('other-app', 'gmail:review-other@example.test', 'review-other@example.test', 'review-other-sub', NULL);
  INSERT INTO facai.gmail_mailbox_sync(workspace_id, account_id, sync_lease_token, sync_lease_until)
    VALUES(ws,acct,lease,clock_timestamp()+interval '3 minutes')
    ON CONFLICT(workspace_id,account_id) DO UPDATE
    SET sync_lease_token=excluded.sync_lease_token,sync_lease_until=excluded.sync_lease_until;
  INSERT INTO facai.gmail_mailbox_sync(workspace_id,account_id,last_full_sync_at,last_history_sync_at)
    VALUES(ws,empty_acct,clock_timestamp(),clock_timestamp())
    ON CONFLICT(workspace_id,account_id) DO UPDATE
    SET last_full_sync_at=excluded.last_full_sync_at,last_history_sync_at=excluded.last_history_sync_at;
  msg := jsonb_build_object('id','review-msg','thread_id','review-th','date',1700000000,
    'subject','fixture','direction','inbound','label_ids',jsonb_build_array('INBOX','UNREAD'),
    'unread',true,'gmail_history_id','200','expected_lease_token',lease);
  SET LOCAL ROLE getrich_mail_sync;
  IF has_table_privilege(current_user,'facai.mail_messages','UPDATE') THEN
    RAISE EXCEPTION 'Sync role unexpectedly holds broad mail_messages update';
  END IF;
  PERFORM facai.gmail_upsert_message(ws,acct,msg,clock_timestamp());
  started := clock_timestamp();
  RESET ROLE;
  SET LOCAL ROLE getrich_mail_app;
  PERFORM facai.patch_gmail_message_labels(app,'google',grant_ref,ARRAY['review-msg'],'{}',ARRAY['UNREAD']);
  RESET ROLE;
  SET LOCAL ROLE getrich_mail_sync;
  BEGIN
    PERFORM facai.gmail_upsert_message(ws,acct,msg || jsonb_build_object('repair_observed_before',started),started);
    RAISE EXCEPTION 'same-history stale fetch incorrectly accepted';
  EXCEPTION WHEN serialization_failure THEN NULL;
  END;
  IF EXISTS (SELECT 1 FROM facai.gmail_message_sync_snapshot(ws,acct,'review-msg') s WHERE 'UNREAD'=ANY(s.gmail_label_ids)) THEN
    RAISE EXCEPTION 'stale label was restored';
  END IF;
  IF NOT facai.gmail_record_bad_message_guarded(ws,acct,lease,'missing-msg','not_found','fixture 404',clock_timestamp()) THEN
    RAISE EXCEPTION 'failed to persist uncertain 404';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM facai.gmail_bad_messages b WHERE b.workspace_id=ws AND b.account_id=acct AND b.external_message_id='missing-msg' AND b.resolved_at IS NULL) THEN
    RAISE EXCEPTION '404 did not retain repair obligation';
  END IF;
  RESET ROLE;
  SET LOCAL ROLE getrich_mail_app;
  IF facai.list_local_mail_inbox(app,'google',empty_grant,NULL,NULL) IS DISTINCT FROM '[]'::jsonb
    OR facai.list_local_mail_conversations(app,'google',empty_grant,'sent',NULL,NULL,NULL) IS DISTINCT FROM '[]'::jsonb
    OR facai.local_mail_inbox_conversation_total(app,'google',empty_grant) IS DISTINCT FROM 0::bigint THEN
    RAISE EXCEPTION 'completed empty Gmail account did not return an empty view';
  END IF;
  health := facai.read_local_mail_health_summary(app,'google');
  IF jsonb_array_length(health->'accounts') <> 2 THEN RAISE EXCEPTION 'health scope mismatch'; END IF;
  RESET ROLE;
END
$fixture$;
ROLLBACK;
