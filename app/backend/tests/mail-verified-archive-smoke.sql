CREATE FUNCTION pg_temp.fixture_archive_folders(app_id text, grant_ref text, message_ref text)
RETURNS text[] LANGUAGE sql AS $fn$
  SELECT coalesce(array_agg(f.external_id ORDER BY f.external_id),ARRAY[]::text[])
  FROM facai.local_tracking_account(app_id,'us',grant_ref) a
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  JOIN facai.mail_message_folders l ON (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
  JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
  WHERE m.external_id=message_ref
$fn$;

DO $test$
DECLARE
  app text := 'verified-archive-app';
  grant_id text := 'verified-archive-gmail';
  other_grant text := 'verified-archive-other';
  one_folder_grant text := 'verified-archive-microsoft';
  before_write timestamptz := clock_timestamp()-interval '1 minute';
  proof_time timestamptz := clock_timestamp();
  fixture jsonb := '{"thread_id":"target","body":"fixture","folders":["INBOX","STARRED"],"unread":true}';
BEGIN
  PERFORM facai.upsert_local_nylas_binding(app,'us',grant_id,'fixture@example.test','google');
  PERFORM facai.upsert_local_nylas_binding(app,'us',other_grant,'other@example.test','google');
  PERFORM facai.upsert_local_nylas_binding(app,'us',one_folder_grant,'folder@example.test','microsoft');
  PERFORM facai.write_local_mail_archive(app,'us',grant_id,fixture||'{"id":"confirmed"}',before_write,NULL);
  -- These two represent an unenumerated sibling arriving mid-request and a
  -- re-inboxed message observed after an older archive PUT was started.
  PERFORM facai.write_local_mail_archive(app,'us',grant_id,fixture||'{"id":"new-sibling"}',proof_time+interval '1 second',NULL);
  PERFORM facai.write_local_mail_archive(app,'us',grant_id,fixture||'{"id":"re-inboxed"}',proof_time+interval '1 second',NULL);
  PERFORM facai.write_local_mail_archive(app,'us',other_grant,fixture||'{"id":"confirmed"}',before_write,NULL);
  PERFORM facai.write_local_mail_archive(app,'us',one_folder_grant,
    fixture||'{"id":"confirmed", "folders":["ms-inbox"]}',before_write,NULL);
  -- A send-and-archive job runs as the sync role. It may mirror verified
  -- members but must not use the interactive thread-wide mutation.
  SET LOCAL ROLE getrich_mail_sync;
  IF has_function_privilege(current_user,
      'facai.patch_local_mail_thread(text,text,text,text,timestamptz,boolean,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'The send worker can unexpectedly mutate the whole thread';
  END IF;
  PERFORM facai.patch_verified_mail_archive_members(app,'us',grant_id,'target','INBOX',NULL,
    jsonb_build_array(jsonb_build_object('id','confirmed','observed_at',proof_time),
                      jsonb_build_object('id','re-inboxed','observed_at',proof_time)));
  RESET ROLE;
  IF pg_temp.fixture_archive_folders(app,grant_id,'confirmed') IS DISTINCT FROM ARRAY['STARRED']
     OR NOT 'INBOX'=ANY(pg_temp.fixture_archive_folders(app,grant_id,'new-sibling'))
     OR NOT 'INBOX'=ANY(pg_temp.fixture_archive_folders(app,grant_id,'re-inboxed'))
     OR NOT 'INBOX'=ANY(pg_temp.fixture_archive_folders(app,other_grant,'confirmed'))
  THEN RAISE EXCEPTION 'exact archive mirror changed a sibling, newer observation, or other grant'; END IF;
  -- Manual archive uses the application's separate database role.
  SET LOCAL ROLE getrich_mail_app;
  PERFORM facai.patch_verified_mail_archive_members(app,'us',one_folder_grant,'target','ms-inbox','ms-archive',
    jsonb_build_array(jsonb_build_object('id','confirmed','observed_at',proof_time)));
  RESET ROLE;
  IF pg_temp.fixture_archive_folders(app,one_folder_grant,'confirmed')
     IS DISTINCT FROM ARRAY['ms-archive']
  THEN RAISE EXCEPTION 'single folder archive did not record the confirmed destination'; END IF;
END
$test$;
