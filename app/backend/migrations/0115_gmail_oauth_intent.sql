-- Gmail grants may only be committed by an unexpired intent from the initiating
-- admin session and not after the target account's consent/link state changed.
ALTER TABLE facai.mail_accounts
  ADD COLUMN gmail_oauth_changed_at timestamptz;

ALTER TABLE facai.gmail_oauth_pending_states ADD COLUMN session_binding text;

CREATE FUNCTION facai.gmail_create_oauth_intent(
  p_state text, p_origin text, p_session_binding text, p_client_id text,
  p_expected_email text, p_code_verifier text, p_return_to text, p_ttl_seconds integer
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  DELETE FROM facai.gmail_oauth_pending_states WHERE expires_at < clock_timestamp();
  INSERT INTO facai.gmail_oauth_pending_states (
    state, origin, session_email, session_binding, client_id, expected_email,
    code_verifier, return_to, expires_at
  ) VALUES (
    p_state, p_origin, '', p_session_binding, p_client_id, p_expected_email,
    p_code_verifier, p_return_to, clock_timestamp() + make_interval(secs => greatest(p_ttl_seconds, 30))
  );
END
$fn$;

CREATE FUNCTION facai.gmail_consume_oauth_intent(
  p_state text, p_origin text, p_session_binding text
) RETURNS TABLE (
  client_id text, expected_email text, code_verifier text, return_to text,
  issued_at timestamptz, expires_at timestamptz
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  DELETE FROM facai.gmail_oauth_pending_states AS s
  WHERE s.state = p_state AND s.origin = p_origin AND s.session_binding = p_session_binding
    AND s.expires_at >= clock_timestamp()
  RETURNING s.client_id, s.expected_email, s.code_verifier, s.return_to, s.created_at, s.expires_at
$fn$;

CREATE FUNCTION facai.gmail_commit_oauth_intent(
  p_client_id text, p_grant text, p_email text, p_sub text, p_sender_name text,
  p_issued_at timestamptz, p_expires_at timestamptz
) RETURNS TABLE (
  workspace_id uuid, account_id uuid, auth_generation integer, identity_reset boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  changed record;
BEGIN
  SELECT w.id INTO STRICT ws FROM facai.workspaces w WHERE w.slug = 'studio';
  PERFORM pg_advisory_xact_lock(hashtextextended('getrich-gmail-identity:' || ws::text, 0));

  IF p_issued_at IS NULL OR p_expires_at IS NULL OR p_expires_at < clock_timestamp()
     OR EXISTS (
       SELECT 1 FROM facai.mail_accounts a
       WHERE a.workspace_id = ws AND a.connector = 'gmail'
         AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
         AND (a.google_sub = btrim(p_sub) OR lower(btrim(a.address)) = lower(btrim(p_email)))
         AND (a.disconnected_at >= p_issued_at OR a.gmail_oauth_changed_at >= p_issued_at)
     )
  THEN
    RAISE EXCEPTION 'stale_oauth_intent';
  END IF;

  SELECT i.* INTO STRICT changed FROM facai.gmail_upsert_account_with_sub(
    p_client_id, p_grant, p_email, p_sub, p_sender_name
  ) i;

  UPDATE facai.mail_accounts a SET gmail_oauth_changed_at = clock_timestamp()
  WHERE a.workspace_id = changed.workspace_id AND a.id = changed.account_id;

  RETURN QUERY SELECT changed.workspace_id, changed.account_id, changed.auth_generation, changed.identity_reset;
END
$fn$;

REVOKE ALL ON FUNCTION facai.gmail_create_oauth_intent(text, text, text, text, text, text, text, integer),
  facai.gmail_consume_oauth_intent(text, text, text),
  facai.gmail_commit_oauth_intent(text, text, text, text, text, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_create_oauth_intent(text, text, text, text, text, text, text, integer),
  facai.gmail_consume_oauth_intent(text, text, text),
  facai.gmail_commit_oauth_intent(text, text, text, text, text, timestamptz, timestamptz) TO getrich_mail_app;
