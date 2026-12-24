-- Fence terminal credential transitions and disconnection against reauthorization.
-- Lock account before credentials, matching gmail_upsert_account_with_sub.
CREATE FUNCTION facai.gmail_mark_auth_revoked_guarded(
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
  FOR UPDATE OF a;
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
REVOKE ALL ON FUNCTION facai.gmail_mark_auth_revoked_guarded(uuid, uuid, bigint, integer, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_mark_auth_revoked_guarded(uuid, uuid, bigint, integer, text, text, text) TO getrich_mail_app, getrich_mail_sync;

CREATE FUNCTION facai.gmail_disconnect_account_guarded(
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
  FOR UPDATE OF a;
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
REVOKE ALL ON FUNCTION facai.gmail_disconnect_account_guarded(text, uuid, uuid, integer, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_disconnect_account_guarded(text, uuid, uuid, integer, bigint) TO getrich_mail_app;
