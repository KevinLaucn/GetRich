BEGIN;
DO $fixture$
DECLARE
  ws uuid; acct uuid; other_acct uuid;
  lease uuid:=gen_random_uuid();
  app text:='semantic-outbox-fixture'; grant_ref text:='gmail:semantic-outbox@example.test';
  msg jsonb; mid uuid; changed boolean;
  r1 timestamptz; r2 timestamptz;
BEGIN
  SELECT workspace_id,account_id INTO STRICT ws,acct
    FROM facai.gmail_upsert_account_with_sub(app,grant_ref,'semantic-outbox@example.test','semantic-outbox-sub',NULL);
  SELECT account_id INTO STRICT other_acct
    FROM facai.gmail_upsert_account_with_sub(app,'gmail:outbox-other@example.test','outbox-other@example.test','outbox-other-sub',NULL);
  INSERT INTO facai.gmail_mailbox_sync(workspace_id,account_id,sync_lease_token,sync_lease_until)
    VALUES(ws,acct,lease,clock_timestamp()+interval '3 minutes')
    ON CONFLICT(workspace_id,account_id) DO UPDATE SET
    sync_lease_token=excluded.sync_lease_token,sync_lease_until=excluded.sync_lease_until;
  msg:=jsonb_build_object('id','outbox-message','thread_id','outbox-thread','date',1700000000,
    'subject','test','body_text','fixture','direction','inbound','unread',true,'label_ids',ARRAY['INBOX','UNREAD'],
    'gmail_history_id','100','expected_lease_token',lease);
  SET LOCAL ROLE getrich_mail_sync;
  SELECT u.message_id,u.changed INTO mid,changed FROM facai.gmail_upsert_message_with_change(ws,acct,msg,clock_timestamp()) u;
  IF NOT changed THEN RAISE EXCEPTION 'first write must invalidate'; END IF;
  SELECT p.revision INTO STRICT r1 FROM facai.gmail_pending_cache_invalidations(32) p WHERE p.account_id=acct;
  IF EXISTS(SELECT 1 FROM facai.gmail_pending_cache_invalidations(32) p WHERE p.account_id=other_acct) THEN
    RAISE EXCEPTION 'scope leaked'; END IF;
  SELECT u.changed INTO changed FROM facai.gmail_upsert_message_with_change(ws,acct,msg,clock_timestamp()) u;
  IF changed THEN RAISE EXCEPTION 'identical replay invalidated'; END IF;
  IF (SELECT p.revision FROM facai.gmail_cache_revision_for_scope(app,'google',grant_ref) p) IS DISTINCT FROM r1 THEN
    RAISE EXCEPTION 'identical replay changed pending revision'; END IF;
  -- A new real commit races a previous successful Redis bump.
  msg:=msg || '{"unread":false,"label_ids":["INBOX"],"gmail_history_id":"101"}';
  SELECT u.changed INTO changed FROM facai.gmail_upsert_message_with_change(ws,acct,msg,clock_timestamp()) u;
  IF NOT changed THEN RAISE EXCEPTION 'unread change missing'; END IF;
  SELECT p.revision INTO STRICT r2 FROM facai.gmail_pending_cache_invalidations(32) p WHERE p.account_id=acct;
  IF r2<=r1 THEN RAISE EXCEPTION 'revision did not advance'; END IF;
  PERFORM facai.gmail_ack_cache_revision(ws,acct,r1);
  IF (SELECT p.revision FROM facai.gmail_cache_revision_for_scope(app,'google',grant_ref) p) IS DISTINCT FROM r2 THEN
    RAISE EXCEPTION 'old ACK erased new pending revision'; END IF;
  PERFORM facai.gmail_ack_cache_revision(ws,acct,r2);
  IF EXISTS(SELECT 1 FROM facai.gmail_cache_revision_for_scope(app,'google',grant_ref)) THEN
    RAISE EXCEPTION 'ACK did not clear pending'; END IF;
  IF NOT facai.gmail_mark_message_deleted_with_change(ws,acct,'outbox-message',clock_timestamp(),lease,102) THEN
    RAISE EXCEPTION 'first tombstone did not invalidate'; END IF;
  IF facai.gmail_mark_message_deleted_with_change(ws,acct,'outbox-message',clock_timestamp(),lease,102) THEN
    RAISE EXCEPTION 'tombstone replay invalidated'; END IF;
  RESET ROLE;
  SET LOCAL ROLE getrich_mail_app;
  IF NOT EXISTS(SELECT 1 FROM facai.gmail_cache_revision_for_scope(app,'google',grant_ref)) THEN
    RAISE EXCEPTION 'app role cannot recover durable committed revision'; END IF;
  RESET ROLE;
END
$fixture$;
ROLLBACK;
