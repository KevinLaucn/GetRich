-- Real PostgreSQL restricted roles. No Gmail calls; workflow cannot mutate provider labels.
BEGIN;
DO $fixture$
DECLARE
  ws uuid; acct uuid; other uuid; generation integer;
  app text:='workflow-gmail-fixture';
  grant_a text:='gmail:workflow-a@example.test';
  grant_b text:='gmail:workflow-b@example.test';
  mid uuid; new_mid uuid; parent uuid:=gen_random_uuid(); rev bigint; watermark timestamptz; batch jsonb; msg jsonb;
BEGIN
  SELECT workspace_id,account_id,auth_generation INTO STRICT ws,acct,generation
    FROM facai.gmail_upsert_account_with_sub(app,grant_a,'workflow-a@example.test','workflow-a',NULL);
  SELECT account_id INTO STRICT other FROM facai.gmail_upsert_account_with_sub(app,grant_b,'workflow-b@example.test','workflow-b',NULL);
  msg:=jsonb_build_object('id','workflow-old','thread_id','workflow-thread','subject','workflow-old','date',1700000000,
    'direction','inbound','body_text','body','unread',true,'label_ids',jsonb_build_array('INBOX','IMPORTANT','UNREAD'));
  mid:=facai.gmail_upsert_message(ws,acct,msg,clock_timestamp());
  PERFORM facai.gmail_upsert_message(ws,other,msg,clock_timestamp());
  SELECT facai.list_desktop_mail_sync_batch(app,'google',grant_a,NULL,NULL,NULL,NULL,25) INTO batch;
  watermark:=(batch->>'serverTime')::timestamptz;
  rev:=facai.gmail_data_revision(ws,acct);

  SET LOCAL ROLE getrich_mail_app;
  IF NOT facai.set_gmail_workflow_archive(app,'google',grant_a,ARRAY['workflow-old'],true,generation)
    THEN RAISE EXCEPTION 'workflow write failed'; END IF;
  IF facai.set_gmail_workflow_archive(app,'google',grant_a,ARRAY['workflow-old'],false,generation+1)
    THEN RAISE EXCEPTION 'stale identity changed workflow'; END IF;
  IF jsonb_array_length(facai.list_local_mail_inbox(app,'google',grant_a,NULL,NULL))<>0
     OR jsonb_array_length(facai.list_local_mail_conversations(app,'google',grant_a,'inbox',NULL,NULL,NULL))<>0
     OR jsonb_array_length(facai.list_local_mail_conversations(app,'google',grant_a,'important',NULL,NULL,NULL))<>0
     OR jsonb_array_length(facai.list_local_mail_conversations(app,'google',grant_a,'inbox','workflow',NULL,NULL))<>0
     OR jsonb_array_length(facai.list_local_mail_conversations(app,'google',grant_a,'archive',NULL,NULL,NULL))<>1
     OR jsonb_array_length(facai.list_local_mail_conversations(app,'google',grant_a,'all',NULL,NULL,NULL))<>1
     OR facai.local_mail_inbox_conversation_total(app,'google',grant_a)<>0
     OR facai.local_mail_inbox_unread_count(app,'google',grant_a)<>0
     OR (SELECT important_count FROM facai.local_mail_sidebar_counts(app,'google',grant_a))<>0
    THEN RAISE EXCEPTION 'archive list or count projection incorrect'; END IF;
  IF jsonb_array_length(facai.list_local_mail_inbox(app,'google',grant_b,NULL,NULL))<>1 THEN
    RAISE EXCEPTION 'another mailbox was modified'; END IF;
  IF facai.gmail_data_revision(ws,acct)<=rev THEN RAISE EXCEPTION 'workflow did not advance semantic revision'; END IF;
  batch:=facai.list_desktop_mail_sync_batch(app,'google',grant_a,NULL,watermark,NULL,NULL,25);
  IF jsonb_array_length(batch->'items')<>1 OR NOT (batch->'items'->0->'folders'?'archive')
      OR (batch->'items'->0->'folders'?'inbox') THEN
    RAISE EXCEPTION 'desktop archive delta missing: %',batch; END IF;
  RESET ROLE;
  IF NOT (SELECT 'INBOX'=ANY(gmail_label_ids) AND getrich_archived FROM facai.mail_messages WHERE id=mid)
    THEN RAISE EXCEPTION 'provider labels rewritten'; END IF;
  -- Same provider snapshot (including INBOX) cannot undo local workflow state.
  PERFORM facai.gmail_upsert_message(ws,acct,msg,clock_timestamp());
  IF NOT (SELECT getrich_archived FROM facai.mail_messages WHERE id=mid)
    THEN RAISE EXCEPTION 'provider replay lost workflow'; END IF;
  -- New inbound has no frozen internal archive marker and reopens immediately.
  new_mid:=facai.gmail_upsert_message(ws,acct,msg || '{"id":"workflow-new","subject":"workflow-new","date":1700000100}',clock_timestamp());
  SET LOCAL ROLE getrich_mail_app;
  IF jsonb_array_length(facai.list_local_mail_conversations(app,'google',grant_a,'inbox',NULL,NULL,NULL))<>1
     OR facai.local_mail_inbox_unread_count(app,'google',grant_a)<>1
     OR jsonb_array_length(facai.list_local_mail_conversations(app,'google',grant_a,'archive',NULL,NULL,NULL))<>0
    THEN RAISE EXCEPTION 'new inbound did not reopen'; END IF;
  IF NOT facai.set_gmail_workflow_archive(app,'google',grant_a,ARRAY['workflow-old','workflow-new'],true,generation)
     OR NOT facai.set_gmail_workflow_archive(app,'google',grant_a,ARRAY['workflow-old','workflow-new'],false,generation)
    THEN RAISE EXCEPTION 'restore workflow write failed'; END IF;
  IF jsonb_array_length(facai.list_local_mail_conversations(app,'google',grant_a,'inbox',NULL,NULL,NULL))<>1
    THEN RAISE EXCEPTION 'restore not visible'; END IF;
  RESET ROLE;
  -- Legacy Google records may have no gmail_label_ids column value yet: use
  -- durable folder roles for compatibility, so a SENT-only message isn't archived.
  PERFORM facai.upsert_local_nylas_binding('workflow-legacy','us','workflow-legacy-grant','workflow-legacy@example.test','google');
  PERFORM facai.save_local_mail_folder_roles('workflow-legacy','us','workflow-legacy-grant',
    '[{"id":"SENT","attributes":["\\sent"]}]');
  PERFORM facai.write_local_mail_archive('workflow-legacy','us','workflow-legacy-grant',
    '{"id":"legacy-sent","thread_id":"legacy-thread","subject":"legacy sent","body":"legacy","date":1700000200,"folders":["SENT"]}',clock_timestamp(),NULL);
  SET LOCAL ROLE getrich_mail_app;
  batch:=facai.list_desktop_mail_sync_batch('workflow-legacy','us','workflow-legacy-grant',NULL,NULL,NULL,NULL,25);
  IF jsonb_array_length(batch->'items')<>1 OR NOT (batch->'items'->0->'folders'?'sent')
    OR (batch->'items'->0->'folders'?'archive') THEN RAISE EXCEPTION 'legacy SENT-only was archived: %',batch; END IF;
  RESET ROLE;
  -- A send's exact frozen members may be archived after confirmed acceptance,
  -- but a later explicit restore must win against a delayed/replayed followup.
  INSERT INTO facai.background_jobs(workspace_id,id,queue,job_type,subject_ref,dedupe_key,status,payload)
  VALUES ('00000000-0000-0000-0000-000000000001',parent,'mail_send','mail.send','fixture-archive','fixture-archive-send','succeeded',
    jsonb_build_object('accountGrant',grant_a,'accountUuid',acct,'authGeneration',generation));
  -- Put the first explicit state before the send admission, then process the followup.
  UPDATE facai.mail_messages SET getrich_archive_changed_at=clock_timestamp()-interval '1 hour' WHERE id=mid;
  SET LOCAL ROLE getrich_mail_sync;
  IF NOT facai.set_gmail_workflow_archive(app,'google',grant_a,ARRAY['workflow-old'],true,generation,parent) THEN
    RAISE EXCEPTION 'authorized send followup failed'; END IF;
  RESET ROLE;
  IF NOT (SELECT getrich_archived FROM facai.mail_messages WHERE id=mid)
     OR (SELECT getrich_archived FROM facai.mail_messages WHERE id=new_mid) THEN
    RAISE EXCEPTION 'send followup changed non-frozen member'; END IF;
  SET LOCAL ROLE getrich_mail_app;
  IF NOT facai.set_gmail_workflow_archive(app,'google',grant_a,ARRAY['workflow-old'],false,generation) THEN
    RAISE EXCEPTION 'later manual restore failed'; END IF;
  RESET ROLE;
  SET LOCAL ROLE getrich_mail_sync;
  IF NOT facai.set_gmail_workflow_archive(app,'google',grant_a,ARRAY['workflow-old'],true,generation,parent) THEN
    RAISE EXCEPTION 'idempotent followup replay failed'; END IF;
  RESET ROLE;
  IF (SELECT getrich_archived FROM facai.mail_messages WHERE id=mid) THEN
    RAISE EXCEPTION 'stale send archive overrode later restore'; END IF;
END
$fixture$;
ROLLBACK;
