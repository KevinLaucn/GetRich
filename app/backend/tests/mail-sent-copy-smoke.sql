DO $test$
DECLARE
  app constant text := 'sent-copy-app';
  grant_ref constant text := 'sent-copy-grant';
  other_grant constant text := 'sent-copy-neighbor';
  ws constant uuid := '00000000-0000-0000-0000-000000000001';
  job uuid := gen_random_uuid();
  unknown_job uuid := gen_random_uuid();
  snapshot jsonb := '{"id":"exact-sent-id","thread_id":"same-thread","subject":"Same subject","direction":"outbound","body":"test only","folders":["INBOX"]}';
BEGIN
  PERFORM facai.upsert_local_nylas_binding(app,'us',grant_ref,'sender@example.test','google');
  PERFORM facai.upsert_local_nylas_binding(app,'us',other_grant,'neighbor@example.test','google');
  INSERT INTO facai.background_jobs(workspace_id,id,queue,job_type,subject_ref,status,dedupe_key,payload)
  VALUES
    (ws,job,'mail_send','mail.send','fixture-accepted','succeeded','sent-copy-accepted',
     jsonb_build_object('app_id',app,'region','us','account_id',grant_ref,'provider_message_id','exact-sent-id')),
    (ws,unknown_job,'mail_send','mail.send','fixture-unknown','blocked','sent-copy-unknown',
     jsonb_build_object('app_id',app,'region','us','account_id',grant_ref,'request_key','sent-copy-unknown'));

  -- Right subject/thread alone, right ID outside Sent, right ID in a different
  -- grant, and same mailbox's custom folder named Sent all fail closed.
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,snapshot,clock_timestamp(),NULL);
  PERFORM facai.write_local_mail_archive(app,'us',other_grant,snapshot||'{"folders":["SENT"]}',clock_timestamp(),NULL);
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,
    snapshot||'{"id":"different-message","folders":["SENT"]}',clock_timestamp(),NULL);
  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,snapshot||'{"folders":["Sent"]}',clock_timestamp(),NULL);
  IF facai.confirm_synced_mail_sent_copies(app,'us',grant_ref) <> 0
    OR facai.confirm_synced_mail_sent_copies(app,'us',other_grant) <> 0
    OR facai.confirm_synced_mail_sent_copies(app,'eu',grant_ref) <> 0 THEN
    RAISE EXCEPTION 'wrong ID/role or grant produced positive evidence';
  END IF;

  PERFORM facai.write_local_mail_archive(app,'us',grant_ref,snapshot||'{"folders":["SENT"]}',clock_timestamp(),NULL);
  IF facai.confirm_synced_mail_sent_copies(app,'us',grant_ref) <> 1
    OR facai.confirm_synced_mail_sent_copies(app,'us',grant_ref) <> 0 THEN
    RAISE EXCEPTION 'exact copy was not recorded once';
  END IF;
  PERFORM facai.mark_local_mail_archive_missing(app,'us',grant_ref,'exact-sent-id',clock_timestamp());
  IF NOT EXISTS(SELECT FROM facai.background_jobs WHERE id=job AND status='succeeded' AND payload ? 'sent_copy_confirmed_at')
    OR NOT EXISTS(SELECT FROM facai.background_jobs WHERE id=unknown_job AND status='blocked' AND NOT (payload ? 'sent_copy_confirmed_at'))
    OR has_function_privilege('getrich_mail_app','facai.confirm_synced_mail_sent_copies(text,text,text,text)','EXECUTE')
    OR NOT has_function_privilege('getrich_mail_sync','facai.confirm_synced_mail_sent_copies(text,text,text,text)','EXECUTE')
  THEN RAISE EXCEPTION 'evidence regressed or permissions widened'; END IF;
END
$test$;
