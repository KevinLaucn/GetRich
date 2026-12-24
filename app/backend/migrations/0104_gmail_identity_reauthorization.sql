-- A Gmail grant is an opaque stable local partition, not a derivation of the
-- current email address. Google sub is the authoritative mailbox identity.
-- Fail closed on existing duplicates instead of guessing which mailbox owns data.
CREATE UNIQUE INDEX gmail_active_workspace_email_unique
  ON facai.mail_accounts (workspace_id, lower(btrim(address)))
  WHERE connector = 'gmail' AND disconnected_at IS NULL
    AND owner_user_id IS NULL AND visibility = 'workspace';
CREATE UNIQUE INDEX gmail_active_workspace_sub_unique
  ON facai.mail_accounts (workspace_id, google_sub)
  WHERE connector = 'gmail' AND disconnected_at IS NULL
    AND owner_user_id IS NULL AND visibility = 'workspace'
    AND google_sub IS NOT NULL AND btrim(google_sub) <> '';

CREATE OR REPLACE FUNCTION facai.gmail_upsert_account_with_sub(
  app_client_id text,
  account_grant text,
  account_email text,
  google_sub_val text,
  sender_name_val text DEFAULT NULL
)
RETURNS TABLE (
  workspace_id uuid,
  account_id uuid,
  auth_generation integer,
  identity_reset boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  ws uuid;
  acct uuid;
  clean_email text;
  clean_sub text;
  existing_rec record;
  address_rec record;
  effective_grant text := account_grant;
  next_gen integer := 1;
  did_reset boolean := false;
BEGIN
  clean_email := lower(btrim(coalesce(account_email, '')));
  clean_sub := btrim(coalesce(google_sub_val, ''));
  IF char_length(coalesce(app_client_id, '')) NOT BETWEEN 1 AND 256
    OR char_length(coalesce(account_grant, '')) NOT BETWEEN 1 AND 1024
    OR char_length(clean_email) NOT BETWEEN 3 AND 254
    OR position('@' IN clean_email) < 2
    OR char_length(clean_sub) = 0
  THEN
    RAISE EXCEPTION 'Invalid Gmail mailbox identity';
  END IF;

  SELECT w.id INTO STRICT ws FROM facai.workspaces w WHERE w.slug = 'studio';
  -- Serialize identity changes, including disconnect, across both email and sub.
  -- The caller holds this transaction lock through credential storage.
  PERFORM pg_advisory_xact_lock(hashtextextended('getrich-gmail-identity:' || ws::text, 0));

  SELECT a.id, a.google_sub INTO address_rec
  FROM facai.mail_accounts a
  WHERE a.workspace_id = ws AND a.connector = 'gmail'
    AND lower(btrim(a.address)) = clean_email
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  FOR UPDATE;

  IF FOUND AND address_rec.google_sub IS DISTINCT FROM clean_sub THEN
    -- A different or unverifiable active identity must be explicitly disconnected.
    RAISE EXCEPTION 'identity_mismatch';
  END IF;

  -- A successful reauthorization (even after a previous same-address subject
  -- replacement) finds the actual account by sub, not the incoming bare grant.
  -- Preserve its opaque grant and UUID, including email address changes by Google.
  SELECT a.id, a.auth_generation, a.disconnected_at, a.provider_application_id
  INTO existing_rec
  FROM facai.mail_accounts a
  WHERE a.workspace_id = ws AND a.connector = 'gmail'
    AND a.google_sub = clean_sub AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  ORDER BY (a.disconnected_at IS NULL) DESC, a.disconnected_at DESC NULLS FIRST, a.id
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    acct := existing_rec.id;
    did_reset := existing_rec.provider_application_id IS DISTINCT FROM app_client_id;
    IF existing_rec.disconnected_at IS NOT NULL OR did_reset THEN
      next_gen := existing_rec.auth_generation + 1;
    ELSE
      next_gen := existing_rec.auth_generation;
    END IF;

    UPDATE facai.mail_accounts
    SET address = clean_email,
        provider_application_id = app_client_id,
        provider_region = 'google',
        auth_status = 'active',
        reauth_reason = NULL,
        disconnected_at = NULL,
        auth_generation = next_gen
    WHERE facai.mail_accounts.workspace_id = ws
      AND facai.mail_accounts.id = acct;
  ELSE
    -- Never recycle a previous partition or use ON CONFLICT to overwrite a
    -- different subject. Reserve the old grant even after disconnection.
    IF EXISTS (
      SELECT 1 FROM facai.mail_accounts a
      WHERE a.workspace_id = ws AND a.connector = 'gmail'
        AND (a.grant_id = account_grant OR lower(btrim(a.address)) = clean_email)
    ) THEN
      did_reset := true;
      effective_grant := 'gmail:' || clean_email || '#' || gen_random_uuid()::text;
    END IF;

    INSERT INTO facai.mail_accounts
      (workspace_id, address, provider, connector, grant_id, visibility,
       provider_application_id, provider_region, auth_status, reauth_reason,
       disconnected_at, google_sub, auth_generation)
    VALUES
      (ws, clean_email, 'google', 'gmail', effective_grant, 'workspace',
       app_client_id, 'google', 'active', NULL, NULL, clean_sub, next_gen)
    RETURNING id INTO acct;
  END IF;

  IF sender_name_val IS NOT NULL AND btrim(sender_name_val) <> '' THEN
    UPDATE facai.mail_accounts
    SET sender_display_name = CASE WHEN sender_display_name = '' THEN left(btrim(sender_name_val), 100) ELSE sender_display_name END
    WHERE facai.mail_accounts.workspace_id = ws AND facai.mail_accounts.id = acct;
  END IF;

  -- Do not redirect a previously audited legacy link to a different identity.
  INSERT INTO facai.mail_account_rebindings (workspace_id, legacy_account_id, gmail_account_id, verified_email)
  SELECT ws, legacy.id, acct, clean_email
  FROM facai.mail_accounts legacy
  WHERE legacy.workspace_id = ws
    AND legacy.connector = 'nylas'
    AND lower(btrim(legacy.address)) = clean_email
  ON CONFLICT (workspace_id, legacy_account_id) DO NOTHING;

  RETURN QUERY SELECT ws, acct, next_gen, did_reset;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_upsert_account_with_sub(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_upsert_account_with_sub(text, text, text, text, text) TO getrich_mail_app;
-- The pre-sub helper is retained for database-owner fixtures/migration history,
-- but no runtime role may create or reactivate an account without a verified sub.
REVOKE ALL ON FUNCTION facai.gmail_upsert_account(text, text, text, text) FROM getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.gmail_disconnect_account(target_grant_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  ws uuid;
  acct uuid;
BEGIN
  SELECT w.id INTO STRICT ws FROM facai.workspaces w WHERE w.slug = 'studio';
  PERFORM pg_advisory_xact_lock(hashtextextended('getrich-gmail-identity:' || ws::text, 0));

  SELECT a.id INTO acct
  FROM facai.mail_accounts a
  WHERE a.workspace_id = ws
    AND a.connector = 'gmail'
    AND a.grant_id = target_grant_id
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE facai.mail_accounts
  SET disconnected_at = clock_timestamp(),
      auth_status = 'disconnected',
      reauth_reason = 'user_disconnected',
      auth_generation = auth_generation + 1
  WHERE workspace_id = ws AND id = acct;

  DELETE FROM facai.gmail_oauth_credentials
  WHERE workspace_id = ws AND account_id = acct;

  UPDATE facai.gmail_mailbox_sync
  SET watch_expiration = NULL,
      watch_topic = NULL,
      watch_client_id = NULL,
      watch_generation = watch_generation + 1,
      sync_lease_token = NULL,
      sync_lease_until = NULL,
      sync_status = 'auth_blocked',
      bootstrap_page_token = NULL,
      scan_page_token = NULL,
      baseline_history_id = NULL,
      scan_generation = scan_generation + 1,
      history_page_token = NULL,
      history_target_id = NULL,
      updated_at = clock_timestamp()
  WHERE workspace_id = ws AND account_id = acct;

  UPDATE facai.background_jobs
  SET status = 'blocked',
      payload = payload - 'rawMimeB64' - 'payload' - 'archive_snapshot',
      lease_token = NULL,
      lease_until = NULL,
      next_run_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE workspace_id = '00000000-0000-0000-0000-000000000001'
    AND queue = 'mail_send'
    AND job_type IN ('mail.send', 'mail.send_followup')
    AND status IN ('pending', 'running')
    AND payload->>'account_id' = target_grant_id;

  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_disconnect_account(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_disconnect_account(text) TO getrich_mail_app;
