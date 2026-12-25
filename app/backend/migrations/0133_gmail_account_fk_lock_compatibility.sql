-- A leased archive/notice transaction locks gmail_mailbox_sync and then
-- inserts mail_threads/mail_messages (or notice receipts), whose account FK
-- obtains KEY SHARE on mail_accounts. Ingress/auth operations must continue
-- serializing identity changes before updating credentials/sync, but SELECT
-- FOR UPDATE on the account conflicts with that FK lock and closes a cycle.
-- FOR NO KEY UPDATE keeps concurrent identity writers mutually exclusive
-- (including disconnect/reauth/revocation and account generation updates)
-- while allowing the archive FK KEY SHARE to commit first. The actual FK
-- key columns (workspace_id,id and workspace_id,connector,grant_id) are not
-- changed by these operations. Credential-row FOR UPDATE is unchanged.
-- Same lock contract as 0122/0125. Preserve published functions' signatures,
-- SECURITY DEFINER, grants, checks, and transactional queue/watermark behavior.


CREATE OR REPLACE FUNCTION facai.gmail_enqueue_pubsub_notification_scoped(
  target_email text, target_history_id numeric(20, 0), target_message_id text,
  target_publish_time timestamptz, expected_client_id text
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE identity record; inserted_count integer;
BEGIN
  SELECT a.workspace_id, a.id, a.auth_generation, a.gmail_bound_at
  INTO identity
  FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector = 'gmail'
    AND lower(btrim(a.address)) = lower(btrim(target_email))
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.auth_status = 'active'
    AND (expected_client_id IS NULL OR a.provider_application_id = expected_client_id)
  FOR NO KEY UPDATE OF a;
  IF NOT FOUND THEN RETURN 'unknown_mailbox'; END IF;

  -- A queued signed notification can arrive after a mailbox is rebound. When
  -- the provider supplies publishTime, it must not predate this identity epoch.
  IF target_publish_time IS NOT NULL AND target_publish_time < identity.gmail_bound_at THEN
    RETURN 'stale_notification';
  END IF;

  INSERT INTO facai.gmail_pubsub_notifications
    (email_address, history_id, message_id, publish_time, workspace_id, account_id, auth_generation)
  VALUES (lower(btrim(target_email)), target_history_id, target_message_id,
          target_publish_time, identity.workspace_id, identity.id, identity.auth_generation)
  ON CONFLICT (email_address, message_id) DO NOTHING;
  GET DIAGNOSTICS inserted_count = ROW_COUNT;
  IF inserted_count = 0 THEN RETURN 'duplicate'; END IF;

  -- Queue and upstream watermark are committed together; duplicate delivery
  -- from an old binding cannot update the currently authorized mailbox.
  PERFORM facai.gmail_record_observed_history_id(identity.workspace_id, identity.id, target_history_id);
  RETURN 'inserted';
END
$fn$;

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
  FOR NO KEY UPDATE;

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
  FOR NO KEY UPDATE;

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
  FOR NO KEY UPDATE;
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

CREATE OR REPLACE FUNCTION facai.gmail_mark_auth_revoked_guarded(
    target_workspace uuid,
    target_account uuid,
    expected_version bigint,
    expected_generation integer,
    expected_client_id text,
    next_state text,
    next_reason text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  PERFORM 1
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE a.workspace_id = target_workspace
    AND a.id = target_account AND w.slug = 'studio'
    AND a.connector = 'gmail' AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.auth_generation = expected_generation
    AND a.auth_status = 'active'
  FOR NO KEY UPDATE OF a;
  IF NOT FOUND THEN RETURN false; END IF;

  UPDATE facai.gmail_oauth_credentials c
  SET auth_state = next_state, last_error = next_reason,
      token_version = c.token_version + 1,
      updated_at = clock_timestamp()
  WHERE c.workspace_id = target_workspace AND c.account_id = target_account
    AND c.token_version = expected_version
    AND c.auth_generation = expected_generation
    AND c.oauth_client_id IS NOT DISTINCT FROM expected_client_id
    AND c.auth_state = 'active';
  IF NOT FOUND THEN RETURN false; END IF;

  UPDATE facai.mail_accounts a
  SET auth_status = 'revoked', reauth_reason = next_reason
  WHERE a.workspace_id = target_workspace AND a.id = target_account;

  UPDATE facai.gmail_mailbox_sync s
  SET sync_status = 'auth_blocked', last_error = next_reason,
      sync_lease_token = NULL, sync_lease_until = NULL,
      watch_expiration = NULL, watch_topic = NULL, watch_client_id = NULL,
      watch_generation = s.watch_generation + 1,
      updated_at = clock_timestamp()
  WHERE s.workspace_id = target_workspace AND s.account_id = target_account;
  RETURN true;
END
$fn$;

CREATE OR REPLACE FUNCTION facai.gmail_disconnect_account_guarded(
    target_grant_id text,
    target_workspace uuid,
    target_account uuid,
    expected_generation integer,
    expected_version bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  -- Same workspace identity serialization and account->credential lock order
  -- as OAuth upsert. No stale operation can disconnect a replacement identity.
  PERFORM pg_advisory_xact_lock(hashtextextended('getrich-gmail-identity:' || target_workspace::text, 0));
  PERFORM 1
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE a.workspace_id = target_workspace AND a.id = target_account
    AND w.slug = 'studio' AND a.connector = 'gmail'
    AND a.grant_id = target_grant_id AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.auth_generation = expected_generation
  FOR NO KEY UPDATE OF a;
  IF NOT FOUND THEN RETURN false; END IF;

  IF expected_version IS NOT NULL THEN
    PERFORM 1 FROM facai.gmail_oauth_credentials c
    WHERE c.workspace_id = target_workspace AND c.account_id = target_account
      AND c.auth_generation = expected_generation
      AND c.token_version = expected_version
    FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;

  IF NOT facai.gmail_disconnect_account(target_grant_id) THEN
    RETURN false;
  END IF;
  UPDATE facai.gmail_mailbox_sync s
  SET sync_lease_token = NULL, sync_lease_until = NULL,
      sync_status = 'auth_blocked', last_error = 'user_disconnected',
      updated_at = clock_timestamp()
  WHERE s.workspace_id = target_workspace AND s.account_id = target_account;
  RETURN true;
END
$fn$;
