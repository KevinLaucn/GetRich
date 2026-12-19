BEGIN;
SELECT facai.upsert_local_nylas_binding('translation-fixture','us','grant-a','desk@example.test','google');
SELECT facai.upsert_local_nylas_binding('translation-fixture','us','grant-b','other@example.test','google');
INSERT INTO facai.mail_translation_preferences (subject,enabled,mode,provider,target_language,auto_since)
VALUES ('production-admin:translation@example.test',true,'automatic','google','zh-CN',now()-interval '10 minutes'),
       ('production-admin:manual@example.test',true,'manual','google','zh-CN',NULL);

-- Exercise the real archive write as the limited worker; no source text is queued.
SET LOCAL ROLE getrich_mail_sync;
SELECT facai.write_local_mail_archive('translation-fixture','us','grant-a',
  jsonb_build_object('id',m,'thread_id','thread-1','body','fixture confidential '||m,
    'direction',dir,'date',extract(epoch FROM ts)::bigint,'folders',ARRAY[label]), now())
FROM (VALUES
  ('new','inbound',now(),'INBOX'),
  ('old','inbound',now()-interval '20 minutes','INBOX'),
  ('out','outbound',now(),'SENT'),
  ('sent-as-alias','inbound',now(),'SENT'),
  ('spam','inbound',now(),'SPAM'),
  ('draft','inbound',now(),'DRAFT')
) AS messages(m,dir,ts,label);
SET CONSTRAINTS facai.mail_translation_new_inbound IMMEDIATE;
RESET ROLE;

DO $$
BEGIN
  IF (SELECT count(*) FROM facai.background_jobs WHERE queue='mail_translation') <> 1
     OR NOT EXISTS (
       SELECT 1 FROM facai.mail_translations t JOIN facai.mail_messages m ON m.id=t.message_id
       WHERE m.external_id='new' AND t.provider='google' AND t.automatic
     ) OR EXISTS (SELECT 1 FROM facai.background_jobs WHERE queue='mail_translation' AND payload IS NOT NULL)
  THEN RAISE EXCEPTION 'Only eligible inbound arriving after activation may enqueue, by reference'; END IF;
END $$;

SET LOCAL ROLE getrich_mail_app;
DO $$
DECLARE job record; actor text := 'production-admin:translation@example.test';
BEGIN
  IF (SELECT status FROM facai.read_local_mail_translation('translation-fixture','us','grant-a','thread-1','new',actor))
      IS DISTINCT FROM 'pending'
    OR EXISTS (SELECT 1 FROM facai.read_local_mail_translation('translation-fixture','us','grant-b','thread-1','new',actor))
    OR EXISTS (SELECT 1 FROM facai.read_local_mail_translation('translation-fixture','us','grant-a','other-thread','new',actor))
    OR EXISTS (SELECT 1 FROM facai.read_local_mail_translation('translation-fixture','us','grant-a','thread-1','new','production-admin:manual@example.test'))
  THEN RAISE EXCEPTION 'Status must be read-only, actor/mailbox/thread scoped'; END IF;
  PERFORM facai.request_local_mail_translation('translation-fixture','us','grant-a','thread-1','new',actor,true);
  IF (SELECT count(*) FROM facai.background_jobs WHERE queue='mail_translation') <> 1
  THEN RAISE EXCEPTION 'Concurrent automatic and explicit requests must reuse the outstanding task'; END IF;

  UPDATE facai.background_jobs j SET status='running',lease_token=gen_random_uuid(),lease_until=now()+interval '1 minute'
    WHERE queue='mail_translation' RETURNING j.id,j.lease_token,j.subject_ref::uuid AS ref INTO job;
  IF EXISTS (
    SELECT 1 FROM facai.local_mail_translation_job_source(job.ref,job.id,gen_random_uuid(),actor,'translation-fixture','us')
  ) OR NOT EXISTS (
    SELECT 1 FROM facai.local_mail_translation_job_source(job.ref,job.id,job.lease_token,actor,'translation-fixture','us')
    WHERE body='fixture confidential new'
  ) THEN RAISE EXCEPTION 'Body access requires the active lease'; END IF;
  IF NOT facai.finish_local_mail_translation(job.ref,job.id,job.lease_token,actor,'translation-fixture','us','fixture translation')
    THEN RAISE EXCEPTION 'Translation must persist under the current source/lease'; END IF;
  UPDATE facai.background_jobs SET status='succeeded' WHERE id=job.id;
  IF (SELECT translated_text FROM facai.read_local_mail_translation('translation-fixture','us','grant-a','thread-1','new',actor))
      IS DISTINCT FROM 'fixture translation'
  THEN RAISE EXCEPTION 'Completed translation unavailable'; END IF;

  PERFORM facai.request_local_mail_translation('translation-fixture','us','grant-a','thread-1','new',actor,true);
  IF NOT EXISTS (
    SELECT 1 FROM facai.read_local_mail_translation('translation-fixture','us','grant-a','thread-1','new',actor)
    WHERE status='pending' AND translated_text='fixture translation'
  ) THEN RAISE EXCEPTION 'Retry must keep previous valid text'; END IF;

  PERFORM facai.request_local_mail_translation(
    'translation-fixture','us','grant-a','thread-1','old','production-admin:manual@example.test',false);
  IF NOT EXISTS (SELECT 1 FROM facai.read_local_mail_translation(
    'translation-fixture','us','grant-a','thread-1','old','production-admin:manual@example.test') WHERE status='pending')
  THEN RAISE EXCEPTION 'User-requested historical mail should translate'; END IF;
END $$;
RESET ROLE;

UPDATE facai.mail_message_bodies b SET original_body='changed original'
FROM facai.mail_messages m
WHERE m.id=b.message_id AND m.external_id='new' AND m.account_id=(
  SELECT account_id FROM facai.local_tracking_account('translation-fixture','us','grant-a')
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM facai.read_local_mail_translation('translation-fixture','us','grant-a','thread-1','new',
              'production-admin:translation@example.test'))
  THEN RAISE EXCEPTION 'A changed source must invalidate old translation and outstanding jobs'; END IF;
END $$;
ROLLBACK;
