-- Reader acknowledgments must update only one scoped message and only with fresh observations.
DO $$
DECLARE
  app_ref text := 'message-unread-fixture';
  region_ref text := 'us';
  a text := 'unread-fixture-account-a';
  b text := 'unread-fixture-account-b';
  now_ts timestamptz := clock_timestamp();
  acct_a uuid;
  acct_b uuid;
  item record;
BEGIN
  PERFORM facai.upsert_local_nylas_binding(app_ref, region_ref, a, 'a@example.test', 'google');
  PERFORM facai.upsert_local_nylas_binding(app_ref, region_ref, b, 'b@example.test', 'google');
  SELECT account_id INTO STRICT acct_a FROM facai.local_tracking_account(app_ref,region_ref,a);
  SELECT account_id INTO STRICT acct_b FROM facai.local_tracking_account(app_ref,region_ref,b);
  FOR item IN SELECT * FROM (VALUES (a,'thread-1','seen'), (a,'thread-1','sibling'),
    (a,'thread-2','other'), (b,'thread-1','seen')) f(grant_ref,thread_id,message_id) LOOP
    PERFORM facai.write_local_mail_archive(app_ref, region_ref, item.grant_ref, jsonb_build_object(
      'id', item.message_id, 'thread_id', item.thread_id, 'date', extract(epoch from now_ts)::bigint,
      'subject', 'Synthetic visibility fixture', 'unread', true, 'body', '<p>Fixture</p>',
      'folders', jsonb_build_array('INBOX')
    ), now_ts - interval '1 second', NULL);
  END LOOP;
  PERFORM facai.patch_local_mail_message_unread(app_ref,region_ref,a,'thread-1','seen',now_ts,false);
  PERFORM facai.patch_local_mail_message_unread(app_ref,region_ref,a,'thread-2','sibling',now_ts,false);
  IF NOT EXISTS (SELECT FROM facai.mail_messages WHERE account_id = acct_a AND external_id = 'seen' AND unread IS FALSE)
    OR (SELECT count(*) FROM facai.mail_messages WHERE account_id IN (acct_a,acct_b) AND unread IS TRUE) <> 3 THEN
    RAISE EXCEPTION 'Read acknowledgment escaped its exact message scope';
  END IF;
  SET LOCAL ROLE getrich_mail_app;
  PERFORM facai.patch_local_mail_thread(app_ref,region_ref,a,'thread-1',now_ts + interval '1 second',true,NULL);
  PERFORM facai.patch_local_mail_message_unread(app_ref,region_ref,a,'thread-1','seen',now_ts,false);
  -- A slow thread action must also keep the observation time from when its
  -- provider request started; arriving last does not make that action newer.
  PERFORM facai.patch_local_mail_thread(app_ref,region_ref,a,'thread-1',now_ts,false,NULL);
  RESET ROLE;
  IF NOT EXISTS (SELECT FROM facai.mail_messages WHERE account_id = acct_a AND external_id = 'seen' AND unread IS TRUE) THEN
    RAISE EXCEPTION 'Old message or thread acknowledgment undid newer manual unread';
  END IF;
  IF has_function_privilege('getrich_mail_sync',
      'facai.patch_local_mail_message_unread(text,text,text,text,text,timestamptz,boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Message read mutation unexpectedly granted to sync role';
  END IF;
END;
$$;
