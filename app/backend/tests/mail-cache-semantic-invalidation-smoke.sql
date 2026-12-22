BEGIN;
DO $$
DECLARE
  app text := 'cache-semantic-fixture';
  grant_ref text := 'cache-semantic-mailbox';
  data jsonb := '{"id":"fixture-message","thread_id":"fixture-thread","subject":"fixture title",
    "body":"fixture body","folders":["INBOX"],"unread":true,"starred":false,"date":1700000000}';
  ts timestamptz := '2026-01-01 00:00Z';
BEGIN
  PERFORM facai.upsert_local_nylas_binding(app,'us',grant_ref,'fixtures@example.test','google');
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data,ts,NULL) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'New message did not invalidate';
  END IF;
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data,ts+interval '1 second',ts) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'Duplicate observation or sweep incorrectly invalidated';
  END IF;
  data := data || '{"unread":false}';
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data,ts+interval '2 seconds',NULL) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Unread change did not invalidate';
  END IF;
  data := data || '{"body":"new fixture body"}';
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data,ts+interval '3 seconds',NULL) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Body-only change did not invalidate';
  END IF;
  data := data || '{"attachments":[{"id":"fixture-file","filename":"test.pdf","content_type":"application/pdf"}]}';
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data,ts+interval '4 seconds',NULL) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Attachment change did not invalidate';
  END IF;
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data,ts+interval '5 seconds',NULL) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'Exact attachment replay incorrectly invalidated';
  END IF;
  data := data || '{"folders":["TRASH"]}';
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data,ts+interval '6 seconds',NULL) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Folder move did not invalidate';
  END IF;
  data := data || '{"direction":"outbound"}';
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data,ts+interval '7 seconds',NULL) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Direction change did not invalidate';
  END IF;
  IF facai.write_local_mail_archive_with_change(app,'us',grant_ref,data || '{"unread":true}',ts,NULL) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'Stale metadata replay incorrectly invalidated';
  END IF;
END
$$;
ROLLBACK;
