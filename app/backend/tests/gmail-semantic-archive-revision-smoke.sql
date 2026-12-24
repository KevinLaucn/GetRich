-- Replay under the same restricted worker role used by production.
BEGIN;
DO $fixture$
DECLARE
  ws uuid;
  acct uuid;
  other_acct uuid;
  lease uuid:=gen_random_uuid();
  app text:='semantic-gmail-fixture';
  msg jsonb;
  mid uuid;
  rev bigint;
  first_ctids text[];
  later_ctids text[];
  observed timestamptz:=clock_timestamp();
BEGIN
  SELECT workspace_id,account_id INTO STRICT ws,acct
    FROM facai.gmail_upsert_account_with_sub(app,'gmail:semantic@example.test','semantic@example.test','semantic-sub',NULL);
  SELECT account_id INTO STRICT other_acct
    FROM facai.gmail_upsert_account_with_sub(app,'gmail:semantic-other@example.test','semantic-other@example.test','semantic-other-sub',NULL);
  INSERT INTO facai.gmail_mailbox_sync(workspace_id,account_id,sync_lease_token,sync_lease_until)
    VALUES(ws,acct,lease,clock_timestamp()+interval '3 minutes')
    ON CONFLICT(workspace_id,account_id) DO UPDATE
    SET sync_lease_token=excluded.sync_lease_token,sync_lease_until=excluded.sync_lease_until;
  msg:=jsonb_build_object('id','semantic-msg','thread_id','semantic-thread','subject','test',
    'date',1700000000,'gmail_internal_date_ms','1700000000000','direction','inbound','body_html','<p>Hello</p>',
    'body_text','Hello','from',jsonb_build_array(jsonb_build_object('email','buyer@example.test','name','Buyer')),
    'to',jsonb_build_array(jsonb_build_object('email','semantic@example.test')),
    'attachments',jsonb_build_array(jsonb_build_object('id','file-1','filename','test.pdf','content_type','application/pdf','size',42)),
    'label_ids',jsonb_build_array('INBOX','UNREAD'),'unread',true,'gmail_history_id','200','expected_lease_token',lease);

  SET LOCAL ROLE getrich_mail_sync;
  IF facai.gmail_data_revision(ws,acct)<>0 THEN RAISE EXCEPTION 'empty account revision'; END IF;
  mid:=facai.gmail_upsert_message(ws,acct,msg,observed);
  rev:=facai.gmail_data_revision(ws,acct);
  IF rev<=0 OR facai.gmail_data_revision(ws,other_acct)<>0 THEN RAISE EXCEPTION 'insert/scope revision'; END IF;
  RESET ROLE;

  SELECT ARRAY[
    (SELECT ctid::text FROM facai.mail_threads t WHERE t.workspace_id=ws AND t.account_id=acct),
    (SELECT ctid::text FROM facai.mail_message_bodies b WHERE b.message_id=mid),
    (SELECT string_agg(ctid::text,',' ORDER BY address_type,address) FROM facai.mail_message_participants p WHERE p.message_id=mid),
    (SELECT ctid::text FROM facai.mail_attachments a WHERE a.message_id=mid),
    (SELECT string_agg(ctid::text,',' ORDER BY folder_id) FROM facai.mail_message_folders f WHERE f.message_id=mid)
  ] INTO first_ctids;

  SET LOCAL ROLE getrich_mail_sync;
  IF facai.gmail_upsert_message(ws,acct,msg || '{"gmail_history_id":"201","label_ids":["UNREAD","INBOX"]}',observed+interval '1 second')<>mid THEN
    RAISE EXCEPTION 'replay changed message identity';
  END IF;
  IF facai.gmail_data_revision(ws,acct)<>rev THEN RAISE EXCEPTION 'observation-only replay advanced semantic revision'; END IF;
  RESET ROLE;

  SELECT ARRAY[
    (SELECT ctid::text FROM facai.mail_threads t WHERE t.workspace_id=ws AND t.account_id=acct),
    (SELECT ctid::text FROM facai.mail_message_bodies b WHERE b.message_id=mid),
    (SELECT string_agg(ctid::text,',' ORDER BY address_type,address) FROM facai.mail_message_participants p WHERE p.message_id=mid),
    (SELECT ctid::text FROM facai.mail_attachments a WHERE a.message_id=mid),
    (SELECT string_agg(ctid::text,',' ORDER BY folder_id) FROM facai.mail_message_folders f WHERE f.message_id=mid)
  ] INTO later_ctids;
  IF first_ctids IS DISTINCT FROM later_ctids THEN RAISE EXCEPTION 'identical replay rewrote child rows: % vs %',first_ctids,later_ctids; END IF;
  IF NOT EXISTS(SELECT 1 FROM facai.mail_messages m WHERE m.id=mid AND m.gmail_history_id=201
    AND m.provider_observed_at=observed+interval '1 second') THEN RAISE EXCEPTION 'watermark not retained'; END IF;

  SET LOCAL ROLE getrich_mail_sync;
  msg:=msg || '{"gmail_history_id":"202","body_text":"Text repaired"}';
  PERFORM facai.gmail_upsert_message(ws,acct,msg,observed+interval '2 seconds');
  IF facai.gmail_data_revision(ws,acct)<=rev THEN RAISE EXCEPTION 'body text-only change not visible'; END IF;
  rev:=facai.gmail_data_revision(ws,acct);
  msg:=msg || '{"gmail_history_id":"203","label_ids":["INBOX"],"unread":false}';
  PERFORM facai.gmail_upsert_message(ws,acct,msg,observed+interval '3 seconds');
  IF facai.gmail_data_revision(ws,acct)<=rev THEN RAISE EXCEPTION 'label change not visible'; END IF;
  rev:=facai.gmail_data_revision(ws,acct);
  msg:=msg || '{"gmail_history_id":"204","attachments":[{"id":"file-1","filename":"changed.pdf","content_type":"application/pdf","size":43}]}';
  PERFORM facai.gmail_upsert_message(ws,acct,msg,observed+interval '4 seconds');
  IF facai.gmail_data_revision(ws,acct)<=rev THEN RAISE EXCEPTION 'attachment change not visible'; END IF;
  rev:=facai.gmail_data_revision(ws,acct);
  PERFORM facai.gmail_mark_message_deleted_with_lease(ws,acct,'semantic-msg',observed+interval '5 seconds',lease,false,205);
  IF facai.gmail_data_revision(ws,acct)<=rev THEN RAISE EXCEPTION 'tombstone change not visible'; END IF;
  rev:=facai.gmail_data_revision(ws,acct);
  PERFORM facai.gmail_upsert_message(ws,acct,msg,observed+interval '6 seconds');
  IF facai.gmail_data_revision(ws,acct)<>rev THEN RAISE EXCEPTION 'stale tombstone replay advanced revision'; END IF;
  RESET ROLE;
  SET LOCAL ROLE getrich_mail_app;
  IF facai.gmail_data_revision(ws,acct)<>rev OR facai.gmail_data_revision(ws,other_acct)<>0 THEN
    RAISE EXCEPTION 'app role could not read scoped revision';
  END IF;
  RESET ROLE;
END
$fixture$;
ROLLBACK;
