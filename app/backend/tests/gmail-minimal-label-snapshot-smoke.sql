BEGIN;
DO $fixture$
DECLARE
  ws uuid;
  acct uuid;
  other_acct uuid;
  lease uuid:=gen_random_uuid();
  other_lease uuid:=gen_random_uuid();
  app text:='minimal-label-fixture';
  grant_ref text:='gmail:minimal-label@example.test';
  msg jsonb;
  mid uuid;
  rev bigint;
  first_ctids text[];
  later_ctids text[];
  request_at timestamptz;
BEGIN
  SELECT workspace_id,account_id INTO STRICT ws,acct
    FROM facai.gmail_upsert_account_with_sub(app,grant_ref,'minimal-label@example.test','minimal-label-sub',NULL);
  SELECT account_id INTO STRICT other_acct
    FROM facai.gmail_upsert_account_with_sub(app,'gmail:minimal-other@example.test','minimal-other@example.test','minimal-other-sub',NULL);
  INSERT INTO facai.gmail_mailbox_sync(workspace_id,account_id,sync_lease_token,sync_lease_until)
    VALUES(ws,acct,lease,clock_timestamp()+interval '3 minutes'),
          (ws,other_acct,other_lease,clock_timestamp()+interval '3 minutes')
    ON CONFLICT(workspace_id,account_id) DO UPDATE
    SET sync_lease_token=excluded.sync_lease_token,sync_lease_until=excluded.sync_lease_until;
  msg:=jsonb_build_object('id','cached','thread_id','thread-cached','subject','Label test','date',1700000000,
    'direction','inbound','body_html','<p>Data</p>','body_text','Data',
    'from',jsonb_build_array(jsonb_build_object('email','buyer@example.test','name','Buyer')),
    'attachments',jsonb_build_array(jsonb_build_object('id','file-1','filename','test.pdf','content_type','application/pdf','size',42)),
    'label_ids',jsonb_build_array('INBOX','UNREAD','CUSTOM'),'unread',true,'gmail_history_id','100','expected_lease_token',lease);
  SET LOCAL ROLE getrich_mail_sync;
  mid:=facai.gmail_upsert_message(ws,acct,msg,clock_timestamp());
  rev:=facai.gmail_data_revision(ws,acct);
  RESET ROLE;
  SELECT ARRAY[
    (SELECT ctid::text FROM facai.mail_threads t WHERE t.workspace_id=ws AND t.account_id=acct),
    (SELECT ctid::text FROM facai.mail_message_bodies b WHERE b.message_id=mid),
    (SELECT string_agg(ctid::text,',' ORDER BY address_type,address) FROM facai.mail_message_participants p WHERE p.message_id=mid),
    (SELECT ctid::text FROM facai.mail_attachments a WHERE a.message_id=mid)
  ] INTO first_ctids;
  SET LOCAL ROLE getrich_mail_sync;
  IF has_table_privilege(current_user,'facai.mail_messages','UPDATE') THEN
    RAISE EXCEPTION 'fixture worker has unexpected broad permissions';
  END IF;
  IF facai.gmail_apply_label_snapshot_guarded(ws,acct,other_lease,'cached',101,clock_timestamp(),ARRAY['STARRED']) <> 'stale_lease'
     OR facai.gmail_apply_label_snapshot_guarded(ws,other_acct,other_lease,'cached',101,clock_timestamp(),ARRAY['STARRED']) <> 'full_required'
     OR facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'missing',101,clock_timestamp(),ARRAY['STARRED']) <> 'full_required'
  THEN RAISE EXCEPTION 'missing/scope/lease guards'; END IF;
  IF facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',101,clock_timestamp(),NULL) <> 'full_required'
     OR facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',NULL,clock_timestamp(),ARRAY['INBOX']) <> 'full_required'
     OR facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',101,clock_timestamp(),ARRAY['INBOX',NULL]) <> 'full_required'
     OR facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',101,clock_timestamp(),ARRAY['DRAFT']) <> 'full_required'
     OR facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',101,clock_timestamp(),ARRAY['SENT']) <> 'full_required'
  THEN RAISE EXCEPTION 'uncertain snapshot must use full fetch'; END IF;
  IF facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',101,clock_timestamp(),ARRAY['CUSTOM','INBOX','UNREAD']) <> 'unchanged'
  THEN RAISE EXCEPTION 'metadata-only watermark advance was not a no-op'; END IF;
  IF facai.gmail_data_revision(ws,acct)<>rev THEN RAISE EXCEPTION 'no-op advanced semantic revision'; END IF;
  IF facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',102,clock_timestamp(),ARRAY['CUSTOM','STARRED']) <> 'applied'
  THEN RAISE EXCEPTION 'label change not applied'; END IF;
  IF facai.gmail_data_revision(ws,acct)<=rev THEN RAISE EXCEPTION 'label revision did not advance'; END IF;
  rev:=facai.gmail_data_revision(ws,acct);
  RESET ROLE;
  SELECT ARRAY[
    (SELECT ctid::text FROM facai.mail_threads t WHERE t.workspace_id=ws AND t.account_id=acct),
    (SELECT ctid::text FROM facai.mail_message_bodies b WHERE b.message_id=mid),
    (SELECT string_agg(ctid::text,',' ORDER BY address_type,address) FROM facai.mail_message_participants p WHERE p.message_id=mid),
    (SELECT ctid::text FROM facai.mail_attachments a WHERE a.message_id=mid)
  ] INTO later_ctids;
  IF first_ctids IS DISTINCT FROM later_ctids THEN RAISE EXCEPTION 'minimal update rewrote MIME/participants'; END IF;
  IF NOT EXISTS (SELECT 1 FROM facai.mail_messages m WHERE m.id=mid AND NOT m.unread AND m.starred
    AND m.gmail_history_id=102 AND m.gmail_label_ids=ARRAY['CUSTOM','STARRED'])
    OR (SELECT array_agg(f.external_id ORDER BY f.external_id) FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id) WHERE l.message_id=mid)
       IS DISTINCT FROM ARRAY['CUSTOM','STARRED']
    OR facai.gmail_data_revision(ws,other_acct)<>0
  THEN RAISE EXCEPTION 'differential label projection or account isolation failed'; END IF;

  request_at:=clock_timestamp();
  SET LOCAL ROLE getrich_mail_app;
  PERFORM facai.patch_gmail_message_labels(app,'google',grant_ref,ARRAY['cached'],ARRAY['UNREAD'],'{}');
  RESET ROLE;
  SET LOCAL ROLE getrich_mail_sync;
  IF facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',102,request_at,ARRAY['CUSTOM','STARRED']) <> 'full_required'
     OR facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',99,clock_timestamp(),ARRAY['CUSTOM']) <> 'full_required'
  THEN RAISE EXCEPTION 'older label observation accepted'; END IF;
  PERFORM facai.gmail_upsert_message(ws,acct,(msg - 'body_html' - 'body_text') || '{"id":"body-missing","thread_id":"missing-thread"}',clock_timestamp());
  IF facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'body-missing',103,clock_timestamp(),ARRAY['INBOX']) <> 'full_required'
  THEN RAISE EXCEPTION 'metadata-only message incorrectly accepted'; END IF;
  -- An explicitly empty label set is a valid authoritative snapshot.
  IF facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',103,clock_timestamp(),'{}') <> 'applied'
  THEN RAISE EXCEPTION 'empty label set failed'; END IF;
  PERFORM facai.gmail_mark_message_deleted_with_lease(ws,acct,'cached',clock_timestamp(),lease,false,104);
  rev:=facai.gmail_data_revision(ws,acct);
  IF facai.gmail_apply_label_snapshot_guarded(ws,acct,lease,'cached',105,clock_timestamp(),ARRAY['INBOX']) <> 'full_required'
  THEN RAISE EXCEPTION 'tombstone resurrected via minimal'; END IF;
  IF facai.gmail_data_revision(ws,acct)<>rev THEN RAISE EXCEPTION 'tombstone stale operation changed revision'; END IF;
  RESET ROLE;
END
$fixture$;
ROLLBACK;
