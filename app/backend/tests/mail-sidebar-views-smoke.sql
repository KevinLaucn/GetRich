-- Same membership and granularity between All Mail / Important lists and badges.
BEGIN;
DO $$
DECLARE
  aid text := 'sidebar-fixture';
  gid text := 'sidebar-gmail';
  counts record;
  all_rows jsonb;
  important_rows jsonb;
  junk_rows jsonb;
  item record;
BEGIN
  PERFORM facai.upsert_local_nylas_binding(aid,'us',gid,'sidebar@example.test','google');
  PERFORM facai.save_local_mail_folder_roles(aid,'us',gid,
    '[{"id":"INBOX","attributes":["\\inbox"]},{"id":"SPAM","attributes":["\\junk"]},{"id":"TRASH","attributes":["\\trash"]},{"id":"SENT","attributes":["\\sent"]},{"id":"IMPORTANT","attributes":[]}]');
  SELECT * INTO counts FROM facai.local_mail_sidebar_counts(aid,'us',gid);
  IF counts.all_count IS NOT NULL THEN RAISE EXCEPTION 'Unsynced count must be unknown'; END IF;
  FOR item IN
    SELECT * FROM (VALUES
      ('important-1','important-thread',ARRAY['INBOX','IMPORTANT'],10),
      ('important-2','important-thread',ARRAY['INBOX','IMPORTANT'],11),
      ('plain','mixed-thread',ARRAY['INBOX'],12),
      ('trashed-sibling','mixed-thread',ARRAY['TRASH','INBOX','IMPORTANT'],20),
      ('archive-important','archived-thread',ARRAY['IMPORTANT'],13),
      ('outgoing','sent-thread',ARRAY['SENT'],14),
      ('junk','junk-thread',ARRAY['SPAM','IMPORTANT','INBOX'],15),
      ('trash','trashed-thread',ARRAY['TRASH'],16),
      ('tombstone','removed-thread',ARRAY['INBOX','IMPORTANT'],17)
    ) v(mid, tid, folders, stamp)
  LOOP
    PERFORM facai.write_local_mail_archive(aid,'us',gid,jsonb_build_object(
      'id',item.mid,'thread_id',item.tid,'subject',item.mid,'body','fixture only',
      'folders',to_jsonb(item.folders),'date',1700000000+item.stamp
    ),now(),NULL);
  END LOOP;
  UPDATE facai.mail_messages SET deleted_at=now() WHERE external_id='tombstone'
    AND account_id=(SELECT account_id FROM facai.local_tracking_account(aid,'us',gid));
  SELECT * INTO counts FROM facai.local_mail_sidebar_counts(aid,'us',gid);
  all_rows := facai.list_local_mail_conversations(aid,'us',gid,'all',NULL,NULL,NULL);
  important_rows := facai.list_local_mail_conversations(aid,'us',gid,'important',NULL,NULL,NULL);
  junk_rows := facai.list_local_mail_conversations(aid,'us',gid,'junk',NULL,NULL,NULL);
  IF counts.all_count IS DISTINCT FROM 4::bigint OR jsonb_array_length(all_rows) IS DISTINCT FROM 4
     OR counts.important_count IS DISTINCT FROM 1::bigint OR jsonb_array_length(important_rows) IS DISTINCT FROM 1
     OR jsonb_array_length(junk_rows) IS DISTINCT FROM 1
     OR NOT all_rows @> '[{"subject":"outgoing"},{"subject":"archive-important"},{"subject":"plain","count":1}]'
     OR all_rows @> '[{"subject":"junk"}]'
     OR NOT junk_rows @> '[{"subject":"junk"}]'
     OR NOT important_rows @> '[{"subject":"important-2","count":2}]' THEN
    RAISE EXCEPTION 'Sidebar membership/count mismatch: %, %, %, %',counts,all_rows,important_rows,junk_rows;
  END IF;
  IF EXISTS (SELECT 1 FROM facai.local_mail_sidebar_counts(aid,'eu',gid)) THEN
    RAISE EXCEPTION 'Count escaped region scope';
  END IF;
  -- A non-Gmail custom folder called TRASH is not a native Trash folder.
  PERFORM facai.upsert_local_nylas_binding(aid,'us','native-trash','native@example.test','microsoft');
  PERFORM facai.save_local_mail_folder_roles(aid,'us','native-trash',
    '[{"id":"folder-9","attributes":["\\trash"]},{"id":"TRASH","attributes":[]}]');
  PERFORM facai.write_local_mail_archive(aid,'us','native-trash',
    '{"id":"native-deleted","thread_id":"nd","subject":"native-deleted","date":1700000000,"folders":["folder-9"]}',now(),NULL);
  PERFORM facai.write_local_mail_archive(aid,'us','native-trash',
    '{"id":"custom-folder","thread_id":"nc","subject":"custom-folder","date":1700000000,"folders":["TRASH"]}',now(),NULL);
  SELECT * INTO counts FROM facai.local_mail_sidebar_counts(aid,'us','native-trash');
  IF counts.all_count IS DISTINCT FROM 1::bigint OR counts.important_count IS NOT NULL OR NOT
    facai.list_local_mail_conversations(aid,'us','native-trash','all',NULL,NULL,NULL) @> '[{"subject":"custom-folder"}]' THEN
    RAISE EXCEPTION 'Provider-specific folder membership/count unsafe';
  END IF;
END $$;
ROLLBACK;
