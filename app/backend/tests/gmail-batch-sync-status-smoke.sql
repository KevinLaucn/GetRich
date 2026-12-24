-- One batch preserves the single-mailbox semantic count/revision and rejects
-- unscoped, disconnected, unknown and oversized batches at the SQL boundary.
BEGIN;
DO $fixture$
DECLARE
  ws uuid;
  a uuid;
  b uuid;
  disconnected uuid;
  other_app uuid;
  app text := 'batch-status-fixture';
  stamp bigint := extract(epoch FROM clock_timestamp())::bigint;
  n bigint;
  row_a record;
  row_b record;
BEGIN
  SELECT workspace_id,account_id INTO STRICT ws,a
  FROM facai.gmail_upsert_account_with_sub(app,'gmail:batch-a@example.test','batch-a@example.test','batch-stat-sub-a',NULL);
  SELECT account_id INTO STRICT b
  FROM facai.gmail_upsert_account_with_sub(app,'gmail:batch-b@example.test','batch-b@example.test','batch-stat-sub-b',NULL);
  SELECT account_id INTO STRICT disconnected
  FROM facai.gmail_upsert_account_with_sub(app,'gmail:batch-d@example.test','batch-d@example.test','batch-stat-sub-d',NULL);
  SELECT account_id INTO STRICT other_app
  FROM facai.gmail_upsert_account_with_sub('other-batch-app','gmail:batch-x@example.test','batch-x@example.test','batch-stat-sub-x',NULL);
  UPDATE facai.mail_accounts m SET disconnected_at=clock_timestamp() WHERE m.id=disconnected;
  PERFORM facai.gmail_upsert_message(ws,a,jsonb_build_object(
    'id','batch-a1','thread_id','batch-thread','date',stamp,'subject','one','direction','inbound',
    'body_text','fixture','body_html','<p>fixture</p>','label_ids',jsonb_build_array('INBOX')),clock_timestamp());

  INSERT INTO facai.gmail_mailbox_sync(workspace_id,account_id,provider_messages_total,provider_total_checked_at)
    VALUES(ws,a,9000,clock_timestamp())
    ON CONFLICT(workspace_id,account_id) DO UPDATE SET provider_messages_total=9000,provider_total_checked_at=clock_timestamp();
  SET LOCAL ROLE getrich_mail_app;
  SELECT * INTO STRICT row_a FROM facai.gmail_batch_sync_status_v2(app,ARRAY[a,b]) s WHERE s.account_id=a;
  SELECT * INTO STRICT row_b FROM facai.gmail_batch_sync_status_v2(app,ARRAY[a,b]) s WHERE s.account_id=b;
  IF row_a.provider_messages_total IS DISTINCT FROM 9000 OR row_b.provider_messages_total IS NOT NULL
     OR row_a.synced_count<>1 THEN RAISE EXCEPTION 'provider count is not mailbox-scoped'; END IF;
  IF EXISTS(SELECT FROM facai.gmail_batch_sync_status_v2('wrong-app',ARRAY[a,b]))
     OR EXISTS(SELECT FROM facai.gmail_account_authorization_info('wrong-app',a))
     OR NOT EXISTS(SELECT FROM facai.gmail_account_authorization_info(app,a))
  THEN RAISE EXCEPTION 'authorization info scope violation'; END IF;
  SELECT count(*) INTO n FROM facai.gmail_batch_sync_status(app,ARRAY[a,b,disconnected,other_app,gen_random_uuid()]);
  IF n<>2 THEN RAISE EXCEPTION 'unexpected scoped row count %',n; END IF;
  SELECT * INTO STRICT row_a FROM facai.gmail_batch_sync_status(app,ARRAY[a,b]) s WHERE s.account_id=a;
  SELECT * INTO STRICT row_b FROM facai.gmail_batch_sync_status(app,ARRAY[a,b]) s WHERE s.account_id=b;
  IF row_a.synced_count<>1 OR row_b.synced_count<>0 OR row_a.data_revision<=0 OR row_b.data_revision<>0
     OR row_a.data_revision<>facai.gmail_data_revision(ws,a)
     OR row_a.synced_count<>(facai.status_local_mail_archive(app,'google','gmail:batch-a@example.test')->>'syncedCount')::bigint
  THEN RAISE EXCEPTION 'batch/single count revision mismatch'; END IF;
  IF NOT row_a.cache_invalidation_pending OR row_b.cache_invalidation_pending THEN
    RAISE EXCEPTION 'pending cache revision not captured with mailbox status';
  END IF;
  PERFORM facai.gmail_ack_cache_revision(ws,a,(SELECT revision FROM facai.gmail_cache_revision_for_scope(app,'google','gmail:batch-a@example.test')));
  SELECT * INTO STRICT row_a FROM facai.gmail_batch_sync_status(app,ARRAY[a]) s WHERE s.account_id=a;
  IF row_a.cache_invalidation_pending THEN RAISE EXCEPTION 'acknowledged revision remains pending'; END IF;
  IF EXISTS(SELECT FROM facai.gmail_batch_sync_status('wrong-app',ARRAY[a,b])) THEN
    RAISE EXCEPTION 'cross-application mailbox returned';
  END IF;
  IF EXISTS(SELECT FROM facai.gmail_batch_sync_status(app,array_fill(a,ARRAY[17]))) THEN
    RAISE EXCEPTION 'oversized SQL batch was accepted';
  END IF;
  RESET ROLE;
END
$fixture$;
ROLLBACK;
