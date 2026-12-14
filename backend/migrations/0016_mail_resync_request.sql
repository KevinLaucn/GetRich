-- A manual resync schedules the existing missing-only ID repair. It never clears the archive.
CREATE FUNCTION facai.request_local_mail_archive_repair(app_id text, region text, grant_ref text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE ws uuid; acct uuid; cp jsonb; requested_at timestamptz := clock_timestamp();
BEGIN
  SELECT a.workspace_id,a.account_id INTO STRICT ws,acct FROM facai.local_tracking_account(app_id,region,grant_ref) a;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text,115));
  INSERT INTO facai.mail_sync_state (workspace_id,account_id,sync_scope)
    VALUES(ws,acct,'nylas-archive-v1') ON CONFLICT DO NOTHING;
  SELECT s.checkpoint INTO STRICT cp FROM facai.mail_sync_state s
    WHERE s.workspace_id=ws AND s.account_id=acct AND s.sync_scope='nylas-archive-v1' FOR UPDATE;
  -- Keep active pages, cursors and retry backoff intact. Repeated clicks do not create jobs.
  IF (cp->>'leaseUntil')::timestamptz > requested_at OR cp->>'mode' IS NOT NULL THEN RETURN false; END IF;
  cp := (cp - 'nextAt' - 'error' - 'finishedAt' - 'cursor' - 'folders' - 'receivedAfter' - 'repairRefs' - 'repairNextCursor')
    || jsonb_build_object('mode','repair','phase','listing','folderIndex',0,'state','running','attempts',0,
      'runStartedAt',requested_at,'manualRequestedAt',requested_at);
  UPDATE facai.mail_sync_state s SET checkpoint=cp
    WHERE s.workspace_id=ws AND s.account_id=acct AND s.sync_scope='nylas-archive-v1';
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.request_local_mail_archive_repair(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.request_local_mail_archive_repair(text,text,text) TO getrich_mail_app;
