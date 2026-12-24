\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE getrich_mail_app;
DO $$
DECLARE
  first_id uuid;
  second_id uuid;
  second_grant text;
  repeated_id uuid;
  renamed_id uuid;
  restored_id uuid;
  second_gen integer;
  repeated_gen integer;
BEGIN
  IF has_function_privilege(
    current_user, 'facai.gmail_upsert_account(text,text,text,text)', 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'Unverified mailbox binding helper exposed to runtime role';
  END IF;

  SELECT account_id INTO STRICT first_id
  FROM facai.gmail_upsert_account_with_sub(
    'identity-fixture-client', 'gmail:identity-smoke@example.test',
    'identity-smoke@example.test', 'identity-fixture-sub-A', NULL);

  BEGIN
    PERFORM facai.gmail_upsert_account_with_sub(
      'identity-fixture-client', 'gmail:identity-smoke@example.test',
      'identity-smoke@example.test', 'identity-fixture-sub-B', NULL);
    RAISE EXCEPTION 'Expected verified subject mismatch';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'identity_mismatch' THEN RAISE; END IF;
  END;

  IF NOT facai.gmail_disconnect_account('gmail:identity-smoke@example.test') THEN
    RAISE EXCEPTION 'Could not disconnect A';
  END IF;
  SELECT account_id, auth_generation INTO STRICT second_id, second_gen
  FROM facai.gmail_upsert_account_with_sub(
    'identity-fixture-client', 'gmail:identity-smoke@example.test',
    'identity-smoke@example.test', 'identity-fixture-sub-B', NULL);
  SELECT grant_id INTO STRICT second_grant FROM facai.gmail_list_accounts()
  WHERE account_id = second_id;
  IF second_id = first_id OR second_grant = 'gmail:identity-smoke@example.test' OR
      EXISTS (SELECT 1 FROM facai.gmail_resolve_account_identity('gmail:identity-smoke@example.test')) THEN
    RAISE EXCEPTION 'New subject reused old account or grant';
  END IF;

  SELECT account_id, auth_generation INTO STRICT repeated_id, repeated_gen
  FROM facai.gmail_upsert_account_with_sub(
    'identity-fixture-client', 'gmail:identity-smoke@example.test',
    'IDENTITY-SMOKE@example.test', 'identity-fixture-sub-B', NULL);
  IF repeated_id <> second_id OR repeated_gen <> second_gen OR
      (SELECT count(*) FROM facai.gmail_list_accounts() WHERE email = 'identity-smoke@example.test') <> 1 OR
      (SELECT account_id FROM facai.gmail_resolve_account_by_email('identity-smoke@example.test')) <> second_id THEN
    RAISE EXCEPTION 'Repeated OAuth created another active mailbox partition';
  END IF;

  -- An address change under the same Google subject is not a new identity.
  SELECT account_id INTO STRICT renamed_id
  FROM facai.gmail_upsert_account_with_sub(
    'identity-fixture-client', 'gmail:identity-new@example.test',
    'identity-new@example.test', 'identity-fixture-sub-B', NULL);
  IF renamed_id <> second_id OR
      EXISTS (SELECT 1 FROM facai.gmail_resolve_account_by_email('identity-smoke@example.test')) OR
      NOT EXISTS (
        SELECT 1 FROM facai.gmail_list_accounts()
        WHERE account_id = second_id AND grant_id = second_grant
        AND email = 'identity-new@example.test'
      ) THEN
    RAISE EXCEPTION 'Google subject address change did not preserve canonical account';
  END IF;

  -- Same verified A can reconnect its retained partition. B remains isolated.
  SELECT account_id INTO STRICT restored_id
  FROM facai.gmail_upsert_account_with_sub(
    'identity-fixture-client', 'gmail:identity-smoke@example.test',
    'identity-smoke@example.test', 'identity-fixture-sub-A', NULL);
  IF restored_id <> first_id OR
      (SELECT account_id FROM facai.gmail_resolve_account_by_email('identity-smoke@example.test')) <> first_id OR
      (SELECT account_id FROM facai.gmail_resolve_account_by_email('identity-new@example.test')) <> second_id THEN
    RAISE EXCEPTION 'Returning verified subject did not recover its own partition';
  END IF;
END $$;
ROLLBACK;
