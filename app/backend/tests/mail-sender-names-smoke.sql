\set ON_ERROR_STOP on
BEGIN;
SELECT facai.upsert_local_nylas_binding('nick-fixture','us','nick-grant-a','a@example.test','google');
SELECT facai.upsert_local_nylas_binding('nick-fixture','us','nick-grant-b','b@example.test','imap');
SET LOCAL ROLE getrich_mail_app;
SELECT facai.set_local_mail_sender_name('nick-fixture','us','nick-grant-a','测试发件人');
DO $$
BEGIN
  IF (SELECT "senderName" FROM facai.list_local_nylas_mail_accounts('nick-fixture','us') WHERE id='nick-grant-a') IS DISTINCT FROM '测试发件人'
    OR (SELECT "senderName" FROM facai.list_local_nylas_mail_accounts('nick-fixture','us') WHERE id='nick-grant-b') IS DISTINCT FROM ''
    OR facai.set_local_mail_sender_name('another-app','us','nick-grant-a','Wrong') IS NOT NULL
  THEN RAISE EXCEPTION 'Sender name scope failed'; END IF;
END $$;
SELECT facai.set_local_mail_sender_name('nick-fixture','us','nick-grant-a','');
ROLLBACK;
