-- Synthetic mail only; rollback all subscriptions, deliveries and preferences.
BEGIN;
SELECT facai.upsert_local_nylas_binding('fixture-push-app','us','fixture-push-mailbox','push-fixture@example.test','google');
SELECT * FROM facai.update_local_account_mail_preferences_v4('local-preview:push@example.test',NULL,NULL,NULL,true,
  'fixture-account-key',false,NULL,NULL,NULL,NULL,true);
SELECT facai.put_local_mail_push('local-preview:push@example.test','c12d44f7-affb-4da1-aaaa-cc7705b029c2','fixture-hash','sealed','Asia/Shanghai');
UPDATE facai.mail_push_subscriptions SET created_at=now()-interval '4 minutes' WHERE endpoint_hash='fixture-hash';
SELECT facai.write_local_mail_archive('fixture-push-app','us','fixture-push-mailbox',jsonb_build_object(
  'id','inbox','thread_id','thread','subject','private fixture','snippet','bounded preview fixture','body','full body not for push','from',jsonb_build_array(jsonb_build_object('email','sender@example.test')),
  'direction','inbound','folders',jsonb_build_array('box'), 'date',extract(epoch from now()-interval '2 minutes')::bigint),now());
SELECT facai.write_local_mail_archive('fixture-push-app','us','fixture-push-mailbox',jsonb_build_object(
  'id','history','thread_id','thread','direction','inbound','folders',jsonb_build_array('box'),
  'date',extract(epoch from now()-interval '6 minutes')::bigint),now());
SELECT facai.write_local_mail_archive('fixture-push-app','us','fixture-push-mailbox',jsonb_build_object(
  'id','outgoing','thread_id','thread','direction','outbound','folders',jsonb_build_array('box'),
  'date',extract(epoch from now()-interval '2 minutes')::bigint),now());
SET LOCAL ROLE getrich_mail_app;
DO $$
DECLARE item record;
BEGIN
  IF EXISTS (SELECT FROM facai.read_my_local_mail_push('local-preview:other@example.test','c12d44f7-affb-4da1-aaaa-cc7705b029c2'))
    THEN RAISE EXCEPTION 'Subscription ownership was not enforced'; END IF;
  IF EXISTS (SELECT FROM facai.claim_local_mail_push_v2('fixture-push-app','us','fixture-push-mailbox','wrong-key','box',
    '07bdc004-7b07-4324-8646-9189c2a3ab6f') WHERE device='c12d44f7-affb-4da1-aaaa-cc7705b029c2') THEN RAISE EXCEPTION 'Mailbox scope leaked'; END IF;
  IF EXISTS (SELECT FROM facai.claim_local_mail_push_v2('fixture-push-app','us','fixture-push-mailbox','fixture-account-key','wrong-folder',
    '07bdc004-7b07-4324-8646-9189c2a3ab6f') WHERE device='c12d44f7-affb-4da1-aaaa-cc7705b029c2') THEN RAISE EXCEPTION 'Other folders leaked'; END IF;
  SELECT * INTO STRICT item FROM facai.claim_local_mail_push_v2('fixture-push-app','us','fixture-push-mailbox','fixture-account-key','box',
    '07bdc004-7b07-4324-8646-9189c2a3ab6f') WHERE device='c12d44f7-affb-4da1-aaaa-cc7705b029c2';
  IF item.preview OR item.sender IS NOT NULL OR item.subject IS NOT NULL OR item.snippet IS NOT NULL OR item.thread_id IS NULL OR item.attempts <> 1
    THEN RAISE EXCEPTION 'Privacy or thread projection is incorrect'; END IF;
  IF EXISTS (SELECT FROM facai.claim_local_mail_push_v2('fixture-push-app','us','fixture-push-mailbox','fixture-account-key','box',
    '25b94f29-7eaa-486f-83ca-9af8404b6d45') WHERE device='c12d44f7-affb-4da1-aaaa-cc7705b029c2') THEN RAISE EXCEPTION 'Duplicate live claim'; END IF;
  PERFORM facai.finish_local_mail_push(item.device,item.ws,item.message_id,'07bdc004-7b07-4324-8646-9189c2a3ab6f','gone');
  IF EXISTS (SELECT FROM facai.read_my_local_mail_push('local-preview:push@example.test',item.device))
    THEN RAISE EXCEPTION 'Expired subscription not removed'; END IF;
END $$;
RESET ROLE;
SELECT * FROM facai.update_local_account_mail_preferences_v4('local-preview:push@example.test',NULL,NULL,NULL,true,
  'fixture-account-key',true,NULL,NULL,NULL,NULL,true);
SELECT facai.put_local_mail_push('local-preview:push@example.test','c12d44f7-affb-4da1-aaaa-cc7705b029c2','fixture-hash','sealed','Asia/Shanghai');
UPDATE facai.mail_push_subscriptions SET created_at=now()-interval '4 minutes' WHERE endpoint_hash='fixture-hash';
SET LOCAL ROLE getrich_mail_app;
DO $$
DECLARE item record;
BEGIN
  SELECT * INTO STRICT item FROM facai.claim_local_mail_push_v2('fixture-push-app','us','fixture-push-mailbox','fixture-account-key','box',
    '07bdc004-7b07-4324-8646-9189c2a3ab6f') WHERE device='c12d44f7-affb-4da1-aaaa-cc7705b029c2';
  IF NOT item.preview OR item.sender <> 'sender@example.test' OR item.subject <> 'private fixture'
    OR item.snippet <> 'bounded preview fixture' OR row_to_json(item)::text LIKE '%full body not for push%'
    THEN RAISE EXCEPTION 'Wrong push preview projection'; END IF;
END $$;
ROLLBACK;
