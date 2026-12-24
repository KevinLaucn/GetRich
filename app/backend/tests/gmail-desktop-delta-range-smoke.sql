-- A rolling cutoff limits backfill, not changes to retained desktop rows.
BEGIN;
DO $fixture$
DECLARE
  ws uuid;
  acct uuid;
  other_acct uuid;
  app text := 'desktop-delta-fixture';
  grant_a text := 'gmail:desktop-delta-a@example.test';
  grant_b text := 'gmail:desktop-delta-b@example.test';
  old_date bigint := extract(epoch FROM clock_timestamp() - interval '91 days')::bigint;
  cutoff timestamptz := clock_timestamp() - interval '90 days';
  watermark timestamptz;
  batch jsonb;
BEGIN
  SELECT workspace_id,account_id INTO STRICT ws,acct
  FROM facai.gmail_upsert_account_with_sub(app, grant_a, 'desktop-delta-a@example.test', 'desktop-delta-sub-a', NULL);
  SELECT account_id INTO STRICT other_acct
  FROM facai.gmail_upsert_account_with_sub(app, grant_b, 'desktop-delta-b@example.test', 'desktop-delta-sub-b', NULL);
  PERFORM facai.gmail_upsert_message(ws,acct,jsonb_build_object(
    'id','old-label','thread_id','old-label-thread','date',old_date,
    'subject','old','body_text','preserved content','direction','inbound','label_ids',jsonb_build_array('INBOX')),clock_timestamp());
  PERFORM facai.gmail_upsert_message(ws,acct,jsonb_build_object(
    'id','old-delete','thread_id','old-delete-thread','date',old_date,
    'subject','old','body_text','deleted content','direction','inbound','label_ids',jsonb_build_array('INBOX')),clock_timestamp());
  PERFORM facai.gmail_upsert_message(ws,other_acct,jsonb_build_object(
    'id','other','thread_id','other-thread','date',old_date,
    'subject','other','body_text','other content','direction','inbound','label_ids',jsonb_build_array('INBOX')),clock_timestamp());

  batch := facai.list_desktop_mail_sync_batch(app,'google',grant_a,cutoff,NULL,NULL,NULL,25);
  IF jsonb_array_length(batch->'items') <> 0 THEN RAISE EXCEPTION 'Range leaked into backfill'; END IF;
  watermark := (batch->>'serverTime')::timestamptz;

  PERFORM facai.patch_gmail_message_labels(app,'google',grant_a,ARRAY['old-label'],ARRAY['TRASH'],ARRAY['INBOX']);
  PERFORM facai.gmail_mark_message_deleted_with_lease(ws,acct,'old-delete',clock_timestamp(),NULL,false,NULL);
  PERFORM facai.patch_gmail_message_labels(app,'google',grant_b,ARRAY['other'],ARRAY['TRASH'],ARRAY['INBOX']);
  SET LOCAL ROLE getrich_mail_app;
  batch := facai.list_desktop_mail_sync_batch(app,'google',grant_a,cutoff,watermark,NULL,NULL,1);
  IF NOT (batch->>'hasMore')::boolean OR batch->'items'->0->>'providerMessageId' <> 'old-label'
    OR NOT (batch->'items'->0->'folders' ? 'trash')
    OR batch->'items'->0->>'body' <> 'preserved content'
  THEN RAISE EXCEPTION 'Missing retained label delta: %',batch; END IF;
  batch := facai.list_desktop_mail_sync_batch(app,'google',grant_a,cutoff,watermark,
    (batch->>'nextCursorTs')::timestamptz,(batch->>'nextCursorId')::uuid,1);
  IF (batch->>'hasMore')::boolean OR batch->'items'->0->>'providerMessageId' <> 'old-delete'
    OR batch->'items'->0->>'deletedAt' IS NULL OR batch->'items'->0->>'body' IS NOT NULL
  THEN RAISE EXCEPTION 'Missing bounded tombstone delta: %',batch; END IF;
  RESET ROLE;
END
$fixture$;
ROLLBACK;
