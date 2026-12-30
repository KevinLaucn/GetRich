\set ON_ERROR_STOP on
BEGIN;
SELECT facai.upsert_local_nylas_binding('tracking-fixture', 'us', 'testing-grant', 'tracking@example.test', 'google');
SET LOCAL ROLE getrich_mail_app;
SELECT facai.prepare_local_mail_receipt('tracking-fixture', 'us', 'testing-grant', repeat('a', 64));
SELECT facai.confirm_local_mail_receipt('tracking-fixture', 'us', 'testing-grant', repeat('a', 64), 'm1', 't1');
DO $$
BEGIN
  IF (SELECT opened FROM facai.list_local_mail_receipts('tracking-fixture','us','testing-grant',ARRAY['t1'],true))
      IS DISTINCT FROM false OR EXISTS (
    SELECT FROM facai.list_local_mail_receipts('tracking-fixture','us','other-grant',ARRAY['m1'],false)
  ) THEN RAISE EXCEPTION 'Incorrect pending status or mailbox scope'; END IF;
END $$;
SET LOCAL ROLE getrich_mail_pixel;
SELECT facai.record_mail_pixel(repeat('b', 64));
SELECT facai.record_mail_pixel(repeat('a', 64));
SELECT facai.record_mail_pixel(repeat('a', 64));
DO $$
BEGIN
  IF has_table_privilege(current_user, 'facai.mail_accounts', 'SELECT')
     OR has_function_privilege(current_user, 'facai.visible_mail_receipts(text,text,text,uuid[])', 'EXECUTE')
     OR has_function_privilege(current_user, 'facai.mail_list_metadata(text,text,text,text[])', 'EXECUTE')
     OR has_function_privilege(current_user, 'facai.list_local_mail_receipts(text,text,text,text[],boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Pixel service must not have mailbox read permissions';
  END IF;
END $$;
SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF (SELECT opened FROM facai.list_local_mail_receipts('tracking-fixture','us','testing-grant',ARRAY['m1'],false))
      IS DISTINCT FROM true THEN RAISE EXCEPTION 'Open timestamp not recorded'; END IF;
END $$;
ROLLBACK;
