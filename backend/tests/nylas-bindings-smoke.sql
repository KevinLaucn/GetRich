BEGIN;
SET LOCAL ROLE getrich_mail_app;

DO $test$
BEGIN
  IF has_table_privilege('facai.mail_accounts', 'SELECT')
     OR has_table_privilege('facai.mail_accounts', 'INSERT')
     OR has_table_privilege('facai.mail_accounts', 'DELETE')
     OR has_table_privilege('facai.users', 'SELECT') THEN
    RAISE EXCEPTION 'Mailbox role has direct table access';
  END IF;
  PERFORM facai.upsert_local_nylas_binding(
    'test-local-mail', 'us', 'test-local-grant', 'fixture@example.test', 'google'
  );
  PERFORM facai.upsert_local_nylas_binding(
    'test-local-mail', 'us', 'test-local-grant', 'fixture2@example.test', 'google'
  );
  IF (SELECT count(*) FROM facai.list_local_nylas_bindings('test-local-mail', 'us')) <> 1
     OR NOT EXISTS (SELECT FROM facai.list_local_nylas_bindings('test-local-mail', 'us')
                    WHERE email = 'fixture2@example.test')
     OR EXISTS (SELECT FROM facai.list_local_nylas_bindings('test-local-mail', 'eu'))
     OR EXISTS (SELECT FROM facai.list_local_nylas_bindings('test-other-app', 'us')) THEN
    RAISE EXCEPTION 'Mailbox scope or upsert is incorrect';
  END IF;
  BEGIN
    PERFORM facai.upsert_local_nylas_binding(
      'test-local-mail', 'eu', 'test-local-grant', 'fixture@example.test', 'imap'
    );
    RAISE EXCEPTION 'Incorrect scope was allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Mailbox binding unavailable for this installation' THEN RAISE; END IF;
  END;
END
$test$;

ROLLBACK;
