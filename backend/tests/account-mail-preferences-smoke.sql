BEGIN;
SET LOCAL ROLE getrich_mail_app;
DO $$
DECLARE
  first_account text := 'local-preview:' || gen_random_uuid() || '@example.test';
  second_account text := 'local-preview:' || gen_random_uuid() || '@example.test';
  saved record;
BEGIN
  IF has_table_privilege(current_user, 'facai.account_mail_preferences', 'SELECT')
    OR has_table_privilege(current_user, 'facai.users', 'SELECT')
  THEN RAISE EXCEPTION 'Preference connection role has unexpected direct table access';
  END IF;

  SELECT * INTO STRICT saved FROM facai.read_local_account_mail_preferences(first_account);
  IF saved.remote_images_enabled OR saved.open_tracking_enabled
  THEN RAISE EXCEPTION 'Expected privacy-safe defaults';
  END IF;

  PERFORM facai.update_local_account_mail_preferences(first_account, true, NULL);
  PERFORM facai.update_local_account_mail_preferences(second_account, NULL, true);
  SELECT * INTO STRICT saved FROM facai.read_local_account_mail_preferences(first_account);
  IF NOT saved.remote_images_enabled OR saved.open_tracking_enabled
  THEN RAISE EXCEPTION 'Settings are not isolated by account';
  END IF;

  SELECT * INTO STRICT saved FROM facai.update_local_account_mail_preferences(first_account, NULL, true);
  IF NOT saved.remote_images_enabled OR NOT saved.open_tracking_enabled
  THEN RAISE EXCEPTION 'Partial update overwrote another option';
  END IF;

  SELECT * INTO STRICT saved FROM facai.update_local_account_mail_preferences(first_account, false, NULL);
  IF saved.remote_images_enabled OR NOT saved.open_tracking_enabled
  THEN RAISE EXCEPTION 'Expected one toggle to be turned off independently';
  END IF;
END;
$$;
ROLLBACK;
