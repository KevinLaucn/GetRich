-- Compare the dedicated inbox against the established query, including cursor
-- ties and pages whose display rows span more than one provider thread.
BEGIN;
DO $$
DECLARE
  aid text := 'inbox-optimization-fixture';
  gid text := 'inbox-optimization-gmail';
  w uuid;
  acc uuid;
  conv uuid;
  page jsonb;
  old_page jsonb;
  cursor_at timestamptz;
  cursor_id uuid;
  seen integer := 0;
  i integer;
BEGIN
  IF facai.list_local_mail_inbox(aid,'us',gid,NULL,NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Unknown mailbox must allow provider fallback';
  END IF;
  PERFORM facai.upsert_local_nylas_binding(aid,'us',gid,'inbox-fixture@example.test','google');
  PERFORM facai.save_local_mail_folder_roles(aid,'us',gid,
    '[{"id":"INBOX","attributes":[]},{"id":"also-inbox","attributes":["\\inbox"]},{"id":"remove-native","attributes":["\\trash"]},{"id":"SPAM","attributes":[]},{"id":"SENT","attributes":[]}]');
  SELECT workspace_id, account_id INTO STRICT w, acc FROM facai.local_tracking_account(aid,'us',gid);
  IF facai.list_local_mail_inbox(aid,'us',gid,NULL,NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Unsynced empty mailbox must allow provider fallback';
  END IF;
  FOR i IN 1..61 LOOP
    PERFORM facai.write_local_mail_archive(aid,'us',gid,jsonb_build_object(
      'id','message-'||i,'thread_id','thread-'||i,'subject','fixture subject '||i,
      'snippet','fixture preview '||i,'body','fixture body','date',1700000000 + (i / 3),
      'folders',jsonb_build_array('INBOX','also-inbox'),'unread',i % 3 = 0
    ),now(),NULL);
  END LOOP;
  PERFORM facai.write_local_mail_archive(aid,'us',gid,
    '{"id":"sent","thread_id":"thread-60","subject":"sent sibling","date":1800000000,"folders":["SENT"],"starred":true,"unread":true,"attachments":[{"id":"sent-file","filename":"test.pdf","content_type":"application/pdf"}]}',now(),NULL);
  PERFORM facai.write_local_mail_archive(aid,'us',gid,
    '{"id":"junk","thread_id":"thread-61","subject":"junk sibling","date":1900000000,"folders":["INBOX","SPAM"]}',now(),NULL);
  PERFORM facai.write_local_mail_archive(aid,'us',gid,
    '{"id":"trash","thread_id":"thread-61","subject":"trash sibling","date":1900000001,"folders":["INBOX","remove-native"]}',now(),NULL);
  UPDATE facai.mail_messages SET deleted_at=now()
    WHERE (workspace_id,account_id,external_id)=(w,acc,'message-3');
  UPDATE facai.mail_messages SET message_at=NULL
    WHERE (workspace_id,account_id,external_id)=(w,acc,'message-4');
  INSERT INTO facai.mail_conversations(workspace_id,account_id,custom_subject)
    VALUES(w,acc,'merged logical title') RETURNING id INTO conv;
  INSERT INTO facai.mail_conversation_threads(workspace_id,account_id,conversation_id,thread_id,link_source)
    SELECT w,acc,conv,id,'manual' FROM facai.mail_threads
    WHERE (workspace_id,account_id)=(w,acc) AND external_id IN ('thread-60','thread-61');
  LOOP
    old_page := facai.list_local_mail_conversations(aid,'us',gid,'inbox',NULL,cursor_at,cursor_id);
    page := facai.list_local_mail_inbox(aid,'us',gid,cursor_at,cursor_id);
    IF page IS DISTINCT FROM old_page THEN
      RAISE EXCEPTION 'Inbox projection mismatch at %, %',cursor_at,cursor_id;
    END IF;
    IF seen=0 AND NOT page @> '[{"subject":"merged logical title","count":3,"providerThreadCount":2,"unread":true,"starred":true,"hasAttachments":true}]' THEN
      RAISE EXCEPTION 'Merged fixture failed to cover flags: %',page->0;
    END IF;
    EXIT WHEN jsonb_array_length(page)=0;
    seen := seen + jsonb_array_length(page);
    SELECT (page->-1->>'sortAt')::timestamptz,(page->-1->>'localId')::uuid INTO cursor_at,cursor_id;
    IF seen > 60 THEN RAISE EXCEPTION 'Repeated rows on the cursor boundary'; END IF;
  END LOOP;
  IF seen <> 59 THEN RAISE EXCEPTION 'Expected 59 logical rows, got %',seen; END IF;
  IF facai.list_local_mail_inbox(aid,'eu',gid,NULL,NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Inbox escaped grant/region scope';
  END IF;
  IF facai.list_local_mail_inbox(aid,'us',gid,'1900-01-01',cursor_id) IS DISTINCT FROM '[]'::jsonb THEN
    RAISE EXCEPTION 'Known mailbox, no page matches should be an empty array, not fallback';
  END IF;
END $$;
ROLLBACK;
