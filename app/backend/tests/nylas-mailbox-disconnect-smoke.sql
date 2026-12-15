-- Run as migration owner in a transaction; never use real grants or mail data.
SELECT facai.upsert_local_nylas_binding('disconnect-fixture','eu','disconnect-old','old@example.test','google');
SELECT facai.upsert_local_nylas_binding('disconnect-fixture','eu','disconnect-other','other@example.test','imap');
SELECT facai.write_local_mail_archive('disconnect-fixture','eu','disconnect-old',
  '{"id":"disconnect-m1","thread_id":"disconnect-t1","date":1790000000,"body":"archive preserved"}', now());
SELECT facai.enqueue_nylas_webhook('disconnect-fixture','eu','disconnect-old',repeat('f',64),'disconnect-m1','message.updated');
SELECT facai.claim_nylas_webhook('disconnect-fixture','eu','00000000-0000-0000-0000-000000000014');

SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF EXISTS (SELECT FROM facai.lock_local_nylas_disconnect('disconnect-fixture','us','disconnect-old','old@example.test'))
     OR EXISTS (SELECT FROM facai.lock_local_nylas_disconnect('wrong-app','eu','disconnect-old','old@example.test'))
     OR EXISTS (SELECT FROM facai.lock_local_nylas_disconnect('disconnect-fixture','eu','disconnect-old','other@example.test'))
     OR facai.finish_local_nylas_disconnect('disconnect-fixture','eu','disconnect-old','other@example.test')
  THEN RAISE EXCEPTION 'Incorrect scope can lock or disconnect a mailbox'; END IF;
  IF NOT EXISTS (SELECT FROM facai.lock_local_nylas_disconnect('disconnect-fixture','eu','disconnect-old','old@example.test') WHERE NOT disconnected)
     OR NOT facai.finish_local_nylas_disconnect('disconnect-fixture','eu','disconnect-old','old@example.test')
     OR NOT EXISTS (SELECT FROM facai.lock_local_nylas_disconnect('disconnect-fixture','eu','disconnect-old','old@example.test') WHERE disconnected)
  THEN RAISE EXCEPTION 'Active binding could not be disconnected'; END IF;
  IF (SELECT array_agg(id) FROM facai.list_local_nylas_signature_accounts('disconnect-fixture','eu')) IS DISTINCT FROM ARRAY['disconnect-other']
     OR facai.read_local_mail_archive('disconnect-fixture','eu','disconnect-old','disconnect-t1','disconnect-m1') IS NOT NULL
     OR facai.commit_local_mail_archive('disconnect-fixture','eu','disconnect-old','fixture-lease','{}')
  THEN RAISE EXCEPTION 'The archive or binding remains accessible to a disconnected grant'; END IF;
  BEGIN
    PERFORM facai.upsert_local_nylas_binding('disconnect-fixture','eu','disconnect-old','old@example.test','google');
    RAISE EXCEPTION USING MESSAGE = 'A stale OAuth callback reopened the old binding', ERRCODE = 'P0014';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  -- Explicit OAuth with a new grant is allowed without inheriting the old archive.
  PERFORM facai.upsert_local_nylas_binding('disconnect-fixture','eu','disconnect-new','old@example.test','google');
  IF facai.read_local_mail_archive('disconnect-fixture','eu','disconnect-new','disconnect-t1','disconnect-m1') IS NOT NULL
  THEN RAISE EXCEPTION 'New grant inherited the wrong archive'; END IF;
END
$$;
RESET ROLE;

SET LOCAL ROLE getrich_mail_webhook;
SELECT facai.enqueue_nylas_webhook('disconnect-fixture','eu','disconnect-old',repeat('e',64),'disconnect-m2','message.created');
DO $$
BEGIN
  IF has_function_privilege(current_user,'facai.finish_local_nylas_disconnect(text,text,text,text)','EXECUTE')
  THEN RAISE EXCEPTION 'Webhook ingress can disconnect mailboxes'; END IF;
END
$$;
RESET ROLE;

SET LOCAL ROLE getrich_mail_sync;
SELECT facai.mark_local_mail_archive_missing('disconnect-fixture','eu','disconnect-old','disconnect-m1',now()+interval '1 day');
DO $$
BEGIN
  IF EXISTS (SELECT FROM facai.claim_nylas_webhook('disconnect-fixture','eu','00000000-0000-0000-0000-000000000015'))
     OR has_function_privilege(current_user,'facai.lock_local_nylas_disconnect(text,text,text,text)','EXECUTE')
  THEN RAISE EXCEPTION 'Worker has access to disconnected mailbox operations'; END IF;
END
$$;
RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS(
    SELECT FROM facai.mail_messages m
      JOIN facai.mail_message_bodies b ON b.workspace_id=m.workspace_id AND b.account_id=m.account_id AND b.message_id=m.id
    WHERE m.external_id='disconnect-m1' AND m.deleted_at IS NULL AND b.original_body='archive preserved'
  ) OR NOT EXISTS (
    SELECT FROM facai.nylas_webhook_jobs WHERE delivery_digest=repeat('f',64)
      AND finished_at IS NOT NULL AND lease_token IS NULL AND last_error='account_disconnected'
  ) OR EXISTS (SELECT FROM facai.nylas_webhook_jobs WHERE delivery_digest=repeat('e',64))
  THEN RAISE EXCEPTION 'Disconnect modified the archive or failed to stop webhook work'; END IF;
END
$$;
