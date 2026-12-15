-- Run as migration owner inside a transaction; uses only synthetic IDs.
SELECT facai.upsert_local_nylas_binding('fixture-webhook-app','us','fixture-webhook-grant','testing@example.test','google');
SET LOCAL ROLE getrich_mail_webhook;
SELECT facai.enqueue_nylas_webhook('fixture-webhook-app','us','fixture-webhook-grant', repeat('a',64),'message-1','message.created');
SELECT facai.enqueue_nylas_webhook('fixture-webhook-app','us','fixture-webhook-grant', repeat('a',64),'message-1','message.created');
SELECT facai.enqueue_nylas_webhook('fixture-webhook-app','us','unknown-grant', repeat('b',64),'message-2','message.created');
DO $$
BEGIN
  IF has_table_privilege(current_user, 'facai.mail_message_bodies','SELECT') OR
     has_function_privilege(current_user, 'facai.claim_nylas_webhook(text,text,uuid)','EXECUTE')
  THEN RAISE EXCEPTION 'Ingress can do more than enqueue'; END IF;
END
$$;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT count(*) FROM facai.nylas_webhook_jobs WHERE delivery_digest IN (repeat('a',64),repeat('b',64))) <> 1 THEN
    RAISE EXCEPTION 'Duplicate or unknown grant was not ignored';
  END IF;
END
$$;
SET LOCAL ROLE getrich_mail_sync;
DO $$
DECLARE job_id uuid;
BEGIN
  IF has_function_privilege(current_user,'facai.upsert_local_nylas_binding(text,text,text,text,text)','EXECUTE') OR
     has_table_privilege(current_user, 'facai.mail_message_bodies','SELECT')
  THEN RAISE EXCEPTION 'Worker has excessive permissions'; END IF;
  IF EXISTS (SELECT FROM facai.claim_nylas_webhook('fixture-webhook-app','eu','00000000-0000-0000-0000-000000000001'))
  THEN RAISE EXCEPTION 'Wrong region can claim'; END IF;
  SELECT id INTO STRICT job_id FROM facai.claim_nylas_webhook('fixture-webhook-app','us','00000000-0000-0000-0000-000000000001');
  IF EXISTS (SELECT FROM facai.claim_nylas_webhook('fixture-webhook-app','us','00000000-0000-0000-0000-000000000002'))
  THEN RAISE EXCEPTION 'Double claim'; END IF;
  IF facai.finish_nylas_webhook(job_id,'00000000-0000-0000-0000-000000000002',null,null)
  THEN RAISE EXCEPTION 'Wrong token finished queue job'; END IF;
  IF NOT facai.finish_nylas_webhook(job_id,'00000000-0000-0000-0000-000000000001',null,null)
  THEN RAISE EXCEPTION 'Active token could not finish'; END IF;
END
$$;
RESET ROLE;
