-- Two unread inbound messages in one thread remain distinct notifications.
BEGIN;
DO $fixture$
DECLARE
  ws uuid;
  acct uuid;
  other_acct uuid;
  app text := 'notification-preview-fixture';
  grant_a text := 'gmail:notice-a@example.test';
  grant_b text := 'gmail:notice-b@example.test';
  stamp bigint := extract(epoch FROM clock_timestamp())::bigint;
  ids text[];
  tids uuid[];
BEGIN
  SELECT workspace_id,account_id INTO STRICT ws,acct
  FROM facai.gmail_upsert_account_with_sub(app, grant_a, 'notice-a@example.test', 'notice-preview-sub-a', NULL);
  SELECT account_id INTO STRICT other_acct
  FROM facai.gmail_upsert_account_with_sub(app, grant_b, 'notice-b@example.test', 'notice-preview-sub-b', NULL);
  PERFORM facai.gmail_upsert_message(ws,acct,jsonb_build_object(
    'id','inbound-1','thread_id','same-thread','date',stamp-5,'subject','one',
    'direction','inbound','unread',true,'label_ids',jsonb_build_array('INBOX','UNREAD')),clock_timestamp());
  PERFORM facai.gmail_upsert_message(ws,acct,jsonb_build_object(
    'id','inbound-2','thread_id','same-thread','date',stamp,'subject','two',
    'direction','inbound','unread',true,'label_ids',jsonb_build_array('INBOX','UNREAD')),clock_timestamp());
  PERFORM facai.gmail_upsert_message(ws,acct,jsonb_build_object(
    'id','spam','thread_id','same-thread','date',stamp,'subject','spam',
    'direction','inbound','unread',true,'label_ids',jsonb_build_array('SPAM','UNREAD')),clock_timestamp());
  PERFORM facai.gmail_upsert_message(ws,acct,jsonb_build_object(
    'id','sent','thread_id','same-thread','date',stamp,'subject','sent',
    'direction','outbound','unread',true,'label_ids',jsonb_build_array('SENT','INBOX','UNREAD')),clock_timestamp());
  PERFORM facai.gmail_upsert_message(ws,other_acct,jsonb_build_object(
    'id','other-mail','thread_id','other-thread','date',stamp,'subject','other',
    'direction','inbound','unread',true,'label_ids',jsonb_build_array('INBOX','UNREAD')),clock_timestamp());
  SET LOCAL ROLE getrich_mail_app;
  SELECT array_agg(external_message_id ORDER BY ts DESC), array_agg(local_thread_id ORDER BY ts DESC)
    INTO ids,tids FROM facai.read_gmail_notification_preview(app,'google',grant_a);
  IF ids IS DISTINCT FROM ARRAY['inbound-2','inbound-1']::text[]
    OR tids[1] IS NULL OR tids[1] IS DISTINCT FROM tids[2] THEN
    RAISE EXCEPTION 'Expected two distinct unread messages in same canonical thread; got %, %',ids,tids;
  END IF;
  IF EXISTS (SELECT FROM facai.read_gmail_notification_preview('wrong-app','google',grant_a)) THEN
    RAISE EXCEPTION 'Cross-application notification leak';
  END IF;
END
$fixture$;
ROLLBACK;
