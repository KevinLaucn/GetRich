BEGIN;
DO $fixture$
DECLARE ws uuid; acct uuid; lease uuid:=gen_random_uuid();
BEGIN
  SELECT workspace_id,account_id INTO STRICT ws,acct FROM facai.gmail_upsert_account_with_sub(
    'finish-scan-fixture','gmail:finish-scan@example.test','finish-scan@example.test','finish-scan-sub',NULL);
  INSERT INTO facai.gmail_mailbox_sync(workspace_id,account_id,sync_lease_token,sync_lease_until,
    scan_generation,scan_started_at,baseline_history_id,bootstrap_list_complete,bootstrap_absence_complete)
    VALUES(ws,acct,lease,clock_timestamp()+interval '2 minutes',1,clock_timestamp(),100,true,true)
  ON CONFLICT(workspace_id,account_id) DO UPDATE SET sync_lease_token=excluded.sync_lease_token,
    sync_lease_until=excluded.sync_lease_until,scan_generation=1,scan_started_at=excluded.scan_started_at,
    baseline_history_id=100,bootstrap_list_complete=true,bootstrap_absence_complete=true;
  SET LOCAL ROLE getrich_mail_sync;
  IF facai.gmail_finish_scan(ws,acct,lease,1,101) THEN RAISE EXCEPTION 'finish accepted missing live History proof'; END IF;
  UPDATE facai.gmail_mailbox_sync s SET bootstrap_live_history_id=101,bootstrap_live_page_token='open' WHERE (s.workspace_id,s.account_id)=(ws,acct);
  IF facai.gmail_finish_scan(ws,acct,lease,1,101) THEN RAISE EXCEPTION 'finish accepted incomplete History page'; END IF;
  UPDATE facai.gmail_mailbox_sync s SET bootstrap_live_page_token=NULL WHERE (s.workspace_id,s.account_id)=(ws,acct);
  IF facai.gmail_finish_scan(ws,acct,lease,1,102) THEN RAISE EXCEPTION 'finish accepted unrelated History checkpoint'; END IF;
  IF NOT facai.gmail_finish_scan(ws,acct,lease,1,101) THEN RAISE EXCEPTION 'complete proof not accepted'; END IF;
  RESET ROLE;
END
$fixture$;
ROLLBACK;
