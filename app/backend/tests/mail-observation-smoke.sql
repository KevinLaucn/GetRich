-- Synthetic fixtures only. Exercise both archive ordering and desktop catch-up
-- after a read boundary even when upstream observed an earlier timestamp.
DO $test$
DECLARE
  app text := 'smoke-observation-app';
  grant_ref text := 'smoke-observation-grant';
  baseline timestamptz := clock_timestamp() - interval '1 minute';
  watermark timestamptz;
  batch jsonb;
  fixture jsonb := '{
    "id": "fixture-message", "thread_id": "fixture-thread", "subject": "fixture",
    "unread": true, "body": "fixture body", "from": [{"email": "alias@example.test"}],
    "direction": "inbound", "folders": ["INBOX", "SENT"],
    "attachments": [{"id":"png","filename":"test.png","content_type":"image/png",
      "content_disposition":"attachment","is_inline":false,"content_id":"regular-attachment"}]
  }'::jsonb;
BEGIN
  PERFORM facai.upsert_local_nylas_binding(app, 'us', grant_ref, 'primary@example.test', 'google');
  batch := facai.list_desktop_mail_sync_batch(app, 'us', grant_ref, NULL, baseline, NULL, NULL, 10);
  watermark := (batch->>'serverTime')::timestamptz;
  IF jsonb_array_length(batch->'items') <> 0 THEN RAISE EXCEPTION 'expected empty baseline'; END IF;
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,fixture,baseline,NULL);
  batch := facai.list_desktop_mail_sync_batch(app, 'us', grant_ref, NULL, watermark, NULL, NULL, 10);
  IF jsonb_array_length(batch->'items') <> 1 THEN RAISE EXCEPTION 'late commit did not enter delta'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM facai.local_tracking_account(app,'us',grant_ref) a
    JOIN facai.mail_messages m USING (workspace_id,account_id)
    WHERE m.external_id='fixture-message' AND m.direction='outbound'
  ) THEN RAISE EXCEPTION 'provider Sent role did not classify alias'; END IF;
  IF (facai.list_local_mail_conversations(app,'us',grant_ref,'inbox',NULL,NULL,NULL)
      ->0->>'hasAttachments')::boolean IS DISTINCT FROM true
     OR (facai.list_local_mail_threads(app,'us',grant_ref,'inbox',NULL,NULL)
      ->0->>'hasAttachments')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'explicit attachment with Content-ID lost its list badge';
  END IF;
  watermark := (batch->>'serverTime')::timestamptz;
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,fixture,baseline+interval '1 second',NULL);
  batch := facai.list_desktop_mail_sync_batch(app, 'us', grant_ref, NULL, watermark, NULL, NULL, 10);
  IF jsonb_array_length(batch->'items') <> 0 THEN RAISE EXCEPTION 'unchanged provider snapshot produced a delta'; END IF;

  PERFORM facai.mark_local_mail_archive_missing(app,'us',grant_ref,'fixture-message',baseline+interval '3 seconds');
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,fixture-'body',baseline+interval '2 seconds',NULL);
  batch := facai.list_desktop_mail_sync_batch(app, 'us', grant_ref, NULL, watermark, NULL, NULL, 10);
  IF jsonb_array_length(batch->'items') <> 1 OR batch->'items'->0->>'deletedAt' IS NULL THEN
    RAISE EXCEPTION 'stale positive resurrected a deleted message';
  END IF;
  watermark := (batch->>'serverTime')::timestamptz;
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,fixture,baseline+interval '4 seconds',NULL);
  batch := facai.list_desktop_mail_sync_batch(app, 'us', grant_ref, NULL, watermark, NULL, NULL, 10);
  IF jsonb_array_length(batch->'items') <> 1 OR batch->'items'->0->>'deletedAt' IS NOT NULL THEN
    RAISE EXCEPTION 'new authoritative restore did not reach desktop';
  END IF;

  PERFORM facai.mark_local_mail_archive_missing(app,'us',grant_ref,'not-yet-local',baseline+interval '3 seconds');
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,fixture||'{"id":"not-yet-local"}',baseline+interval '2 seconds',NULL);
  IF facai.read_local_mail_archive(app,'us',grant_ref,'fixture-thread','not-yet-local') IS NOT NULL THEN
    RAISE EXCEPTION 'delete before a first archive write was lost';
  END IF;
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,fixture||'{"id":"not-yet-local"}',baseline+interval '4 seconds',NULL);
  IF facai.read_local_mail_archive(app,'us',grant_ref,'fixture-thread','not-yet-local') IS NULL THEN
    RAISE EXCEPTION 'newer positive did not clear absent-ID tombstone';
  END IF;
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,fixture||
    '{"id":"isolated","thread_id":"isolated-thread","folders":["INBOX","TRASH"]}',baseline,NULL);
  IF facai.local_mail_inbox_conversation_total(app,'us',grant_ref) <> 1
     OR jsonb_array_length(facai.list_local_mail_conversations(app,'us',grant_ref,'inbox',NULL,NULL,NULL)) <> 1
  THEN RAISE EXCEPTION 'sidebar count did not follow bin isolation'; END IF;
END
$test$;
