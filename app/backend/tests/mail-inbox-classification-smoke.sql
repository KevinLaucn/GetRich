BEGIN;
SELECT facai.upsert_local_nylas_binding('fixture-inbox-app','us','fixture-inbox','inbox@example.test','google');
SELECT facai.upsert_local_nylas_binding('fixture-inbox-app','us','fixture-inbox-b','other@example.test','google');
SELECT facai.write_local_mail_archive('fixture-inbox-app','us','fixture-inbox', body, now())
FROM (VALUES
 ('{"id":"a","thread_id":"important","date":100,"unread":false,"folders":["INBOX","IMPORTANT"]}'::jsonb),
 ('{"id":"b","thread_id":"other","date":90,"unread":true,"folders":["INBOX"]}'::jsonb),
 ('{"id":"c","thread_id":"other","date":80,"unread":false,"folders":["IMPORTANT"]}'::jsonb),
 ('{"id":"d","thread_id":"archived","date":75,"unread":true,"folders":["IMPORTANT"]}'::jsonb),
 ('{"id":"e","thread_id":"spam","date":65,"unread":true,"folders":["SPAM","IMPORTANT"]}'::jsonb),
 ('{"id":"f","thread_id":"trash","date":55,"folders":["TRASH","IMPORTANT"]}'::jsonb),
 ('{"id":"g","thread_id":"sent","date":45,"folders":["SENT"]}'::jsonb)
) AS fixture(body);
SELECT facai.write_local_mail_archive('fixture-inbox-app','us','fixture-inbox-b',
 '{"id":"other-account","thread_id":"other-account","date":200,"folders":["INBOX","IMPORTANT"]}', now());
INSERT INTO facai.mail_sync_state(workspace_id,account_id,sync_scope,last_success_at)
SELECT workspace_id,id,'nylas-archive-v1',now() FROM facai.mail_accounts WHERE provider_application_id='fixture-inbox-app';
SET LOCAL ROLE getrich_mail_app;
DO $$
DECLARE items jsonb;
BEGIN
  items := facai.list_local_mail_threads('fixture-inbox-app','us','fixture-inbox','inbox',NULL,NULL);
  IF items IS NULL OR jsonb_path_query_array(items, '$[*].providerId') <> '["important","other"]'::jsonb
    THEN RAISE EXCEPTION 'Native inbox scope is incorrect: %', items; END IF;
  items := facai.list_local_mail_threads('fixture-inbox-app','us','fixture-inbox','important',NULL,NULL);
  IF items IS NULL OR jsonb_path_query_array(items, '$[*].providerId') <> '["important"]'::jsonb
    THEN RAISE EXCEPTION 'Important must require both labels on an inbox message: %', items; END IF;
  items := facai.list_local_mail_threads('fixture-inbox-app','us','fixture-inbox','other',NULL,NULL);
  IF items IS NULL OR jsonb_path_query_array(items, '$[*].providerId') <> '["other"]'::jsonb
    THEN RAISE EXCEPTION 'Other must retain the inbox thread despite an archived important sibling: %', items; END IF;
  items := facai.list_local_mail_threads('fixture-inbox-app','us','fixture-inbox','archive',NULL,NULL);
  IF items IS NULL OR jsonb_path_query_array(items, '$[*].providerId') <> '["archived"]'::jsonb
    THEN RAISE EXCEPTION 'Gmail archive must exclude inbox threads, sent-only, spam and trash: %', items; END IF;
  IF facai.local_mail_archive_visible_total('fixture-inbox-app','us','fixture-inbox') IS DISTINCT FROM 2::bigint
    THEN RAISE EXCEPTION 'Inbox count includes non-inbox messages'; END IF;
END $$;
ROLLBACK;
