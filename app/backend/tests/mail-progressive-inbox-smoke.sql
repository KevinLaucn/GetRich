BEGIN;
SELECT facai.upsert_local_nylas_binding('fixture-progress-app','us','fixture-progress','progress@example.test','google');
SELECT facai.upsert_local_nylas_binding('fixture-progress-app','us','fixture-progress-b','other@example.test','google');
SELECT facai.upsert_local_nylas_binding('fixture-progress-app','us','fixture-progress-imap','imap@example.test','imap');

SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','important',NULL,NULL) IS NOT NULL
    THEN RAISE EXCEPTION 'Classified projection should be unavailable until the worker has created its checkpoint'; END IF;
END $$;
RESET ROLE;

INSERT INTO facai.mail_sync_state(workspace_id,account_id,sync_scope,checkpoint)
SELECT workspace_id,id,'nylas-archive-v1','{"state":"running"}'::jsonb
FROM facai.mail_accounts WHERE provider_application_id='fixture-progress-app';

SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','important',NULL,NULL) IS DISTINCT FROM '[]'::jsonb
    OR facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','other',NULL,NULL) IS DISTINCT FROM '[]'::jsonb
    THEN RAISE EXCEPTION 'An active initial scan with no committed messages should yield an empty classified projection'; END IF;
END $$;
RESET ROLE;

SELECT facai.write_local_mail_archive('fixture-progress-app','us','fixture-progress', body, now())
FROM (VALUES
 ('{"id":"inbox-a","thread_id":"open","date":100,"unread":true,"folders":["INBOX"]}'::jsonb),
 ('{"id":"unknown","thread_id":"no-label-evidence","date":99}'::jsonb),
 ('{"id":"archived-sibling","thread_id":"open","date":95,"folders":["IMPORTANT"]}'::jsonb),
 ('{"id":"inbox-important","thread_id":"important","date":90,"folders":["INBOX","IMPORTANT"]}'::jsonb),
 ('{"id":"archived","thread_id":"archived","date":80,"folders":["IMPORTANT"]}'::jsonb),
 ('{"id":"spam","thread_id":"spam","date":70,"folders":["SPAM","IMPORTANT"]}'::jsonb),
 ('{"id":"trash","thread_id":"trash","date":60,"folders":["TRASH","IMPORTANT"]}'::jsonb)
) AS fixture(body);
SELECT facai.write_local_mail_archive('fixture-progress-app','us','fixture-progress-b',
 '{"id":"inbox-important","thread_id":"foreign-important","date":200,"folders":["INBOX","IMPORTANT"]}', now());
SELECT facai.write_local_mail_archive('fixture-progress-app','us','fixture-progress-imap',
 '{"id":"inbox-important","thread_id":"unsupported-important","date":200,"folders":["INBOX","IMPORTANT"]}', now());

SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF jsonb_path_query_array(facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','important',NULL,NULL), '$[*].providerId')
    IS DISTINCT FROM '["important"]'::jsonb
    THEN RAISE EXCEPTION 'Partial Important must include its committed inbox message only'; END IF;
  IF jsonb_path_query_array(facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','other',NULL,NULL), '$[*].providerId')
    IS DISTINCT FROM '["open"]'::jsonb
    THEN RAISE EXCEPTION 'Partial Other must ignore unknown labels, archived siblings and other accounts'; END IF;
  IF facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress-imap','important',NULL,NULL) IS NOT NULL
    OR facai.list_local_mail_threads('fixture-progress-app','eu','fixture-progress','important',NULL,NULL) IS NOT NULL
    THEN RAISE EXCEPTION 'Partial reads must preserve provider, grant and region scoping'; END IF;
END $$;
RESET ROLE;

-- Existing archive rows are still readable if the backend has never scheduled an archive job.
DELETE FROM facai.mail_sync_state
WHERE account_id=(SELECT account_id FROM facai.local_tracking_account('fixture-progress-app','us','fixture-progress'));

SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF jsonb_path_query_array(facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','important',NULL,NULL), '$[*].providerId')
      IS DISTINCT FROM '["important"]'::jsonb
    OR jsonb_path_query_array(facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','other',NULL,NULL), '$[*].providerId')
      IS DISTINCT FROM '["open"]'::jsonb
    OR jsonb_path_query_array(facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','inbox',NULL,NULL), '$[*].providerId')
      IS DISTINCT FROM '["open","important"]'::jsonb
    OR jsonb_path_query_array(facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','junk',NULL,NULL), '$[*].providerId')
      IS DISTINCT FROM '["spam"]'::jsonb
    OR facai.local_mail_archive_visible_total('fixture-progress-app','us','fixture-progress') IS DISTINCT FROM 2::bigint
    THEN RAISE EXCEPTION 'Existing Gmail archive must remain readable and countable without a synchronization checkpoint'; END IF;
END $$;
RESET ROLE;

-- An inbox sibling found in the next page can move the thread, unlike an archived sibling.
SELECT facai.write_local_mail_archive('fixture-progress-app','us','fixture-progress',
 '{"id":"important-inbox-sibling","thread_id":"open","date":85,"folders":["INBOX","IMPORTANT"]}', now());
INSERT INTO facai.mail_sync_state(workspace_id,account_id,sync_scope,last_success_at,checkpoint)
SELECT workspace_id,account_id,'nylas-archive-v1',now(),'{"state":"complete"}'::jsonb
FROM facai.local_tracking_account('fixture-progress-app','us','fixture-progress');

SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF jsonb_path_query_array(facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','important',NULL,NULL), '$[*].providerId')
    IS DISTINCT FROM '["open","important"]'::jsonb
    OR facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','other',NULL,NULL) IS DISTINCT FROM '[]'::jsonb
    THEN RAISE EXCEPTION 'Completed classification must use all known inbox messages'; END IF;
  IF jsonb_path_query_array(facai.list_local_mail_threads('fixture-progress-app','us','fixture-progress','inbox',NULL,NULL), '$[*].providerId')
    IS DISTINCT FROM '["open","important"]'::jsonb
    THEN RAISE EXCEPTION 'Native inbox must still be ready after successful sync'; END IF;
END $$;
ROLLBACK;
