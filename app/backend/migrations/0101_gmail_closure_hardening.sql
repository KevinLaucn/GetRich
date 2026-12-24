-- Gmail closure hardening:
-- 1. S07: camelCase rfcMessageId alignment, multi-recipient DSN PK, early DSN pending correlation
-- 2. A1-A6: OAuth client_id + auth_generation, watch topic/client/generation, persistent PKCE state
-- 3. H1/H3: least-privilege webhook SECURITY DEFINER helpers + sync scan baseline persistence

-- =====================================================================
-- 1. S07: Multi-recipient DSN & camelCase rfcMessageId correlation
-- =====================================================================
ALTER TABLE facai.mail_delivery_failures
  ADD COLUMN IF NOT EXISTS recipient_key text NOT NULL DEFAULT '';

UPDATE facai.mail_delivery_failures
SET recipient_key = lower(btrim(coalesce(final_recipient, '')))
WHERE recipient_key = ''
  AND final_recipient IS NOT NULL
  AND btrim(final_recipient) <> '';

ALTER TABLE facai.mail_delivery_failures
  DROP CONSTRAINT IF EXISTS mail_delivery_failures_pkey;

ALTER TABLE facai.mail_delivery_failures
  ADD PRIMARY KEY (workspace_id, account_id, provider_message_id, recipient_key);

CREATE TABLE IF NOT EXISTS facai.mail_pending_dsn_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  original_rfc_message_id text NOT NULL,
  dsn_gmail_message_id text NOT NULL,
  event_digest text NOT NULL CHECK (event_digest ~ '^[a-f0-9]{64}$'),
  smtp_code smallint NOT NULL CHECK (smtp_code BETWEEN 400 AND 599),
  failure_kind text NOT NULL CHECK (failure_kind IN ('permanent', 'transient', 'ambiguous')),
  action text,
  dsn_status text,
  final_recipient text,
  reported_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (workspace_id, account_id, event_digest),
  FOREIGN KEY (workspace_id, account_id)
    REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);
REVOKE ALL ON facai.mail_pending_dsn_events FROM PUBLIC;

CREATE INDEX IF NOT EXISTS mail_pending_dsn_events_lookup
  ON facai.mail_pending_dsn_events (workspace_id, account_id, original_rfc_message_id);

CREATE INDEX IF NOT EXISTS background_accepted_mail_rfc_message_camel
  ON facai.background_jobs (
    (payload->>'app_id'),
    (payload->>'region'),
    (payload->>'account_id'),
    (coalesce(nullif(payload->>'rfcMessageId', ''), payload->>'rfc_message_id'))
  )
  WHERE queue = 'mail_send'
    AND job_type = 'mail.send'
    AND status = 'succeeded'
    AND coalesce(nullif(payload->>'rfcMessageId', ''), payload->>'rfc_message_id') IS NOT NULL;

CREATE OR REPLACE FUNCTION facai.recent_mail_outbox_bounces(
  app_id text,
  region text,
  grant_ref text,
  owner_ref text
)
RETURNS TABLE (job_id uuid, smtp_code smallint, reported_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT DISTINCT ON (j.id) j.id, f.smtp_code, f.reported_at
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_delivery_failures f USING (workspace_id, account_id)
  JOIN facai.background_jobs j ON j.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND j.queue = 'mail_send'
    AND j.job_type = 'mail.send'
    AND j.status = 'succeeded'
    AND (j.payload->>'app_id', j.payload->>'region', j.payload->>'account_id') = (app_id, region, grant_ref)
    AND (
      j.payload->>'provider_message_id' = f.provider_message_id
      OR (
        f.original_rfc_message_id IS NOT NULL
        AND coalesce(nullif(j.payload->>'rfcMessageId', ''), j.payload->>'rfc_message_id') = f.original_rfc_message_id
      )
    )
    AND j.payload ? 'owner_scope'
    AND j.payload->>'owner_scope' = owner_ref
  WHERE f.reported_at >= statement_timestamp() - interval '7 days'
  ORDER BY j.id DESC,
    CASE f.failure_kind WHEN 'permanent' THEN 0 WHEN 'transient' THEN 1 ELSE 2 END,
    f.reported_at DESC
  LIMIT 41
$fn$;
REVOKE ALL ON FUNCTION facai.recent_mail_outbox_bounces(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.recent_mail_outbox_bounces(text, text, text, text) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.get_mail_delivery_failure(
  app_id text,
  region text,
  grant_ref text,
  target_job_id uuid
)
RETURNS TABLE (smtp_code smallint, reported_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT f.smtp_code, f.reported_at
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_delivery_failures f USING (workspace_id, account_id)
  JOIN facai.background_jobs j ON j.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND j.id = target_job_id
    AND j.queue = 'mail_send'
    AND j.job_type = 'mail.send'
    AND j.status = 'succeeded'
    AND (j.payload->>'app_id', j.payload->>'region', j.payload->>'account_id') = (app_id, region, grant_ref)
    AND (
      j.payload->>'provider_message_id' = f.provider_message_id
      OR (
        f.original_rfc_message_id IS NOT NULL
        AND coalesce(nullif(j.payload->>'rfcMessageId', ''), j.payload->>'rfc_message_id') = f.original_rfc_message_id
      )
    )
  ORDER BY
    CASE f.failure_kind WHEN 'permanent' THEN 0 WHEN 'transient' THEN 1 ELSE 2 END,
    f.reported_at DESC
  LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION facai.get_mail_delivery_failure(text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.get_mail_delivery_failure(text, text, text, uuid) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.record_gmail_delivery_failure(
  app_id text,
  region text,
  grant_ref text,
  orig_rfc_msg_id text,
  dsn_msg_id text,
  digest text,
  code smallint,
  kind text,
  action_val text,
  status_val text,
  recipient_val text,
  reported timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_ws uuid;
  v_acct uuid;
  v_provider_msg_id text;
  v_match_count integer;
  v_recip_key text;
  v_effective_kind text;
BEGIN
  IF orig_rfc_msg_id IS NULL OR length(btrim(orig_rfc_msg_id)) = 0 THEN
    RETURN false;
  END IF;

  SELECT workspace_id, account_id
  INTO v_ws, v_acct
  FROM facai.local_tracking_account(app_id, region, grant_ref)
  LIMIT 1;
  IF v_ws IS NULL OR v_acct IS NULL THEN
    RETURN false;
  END IF;

  SELECT count(*),
         max(coalesce(
           nullif(payload->>'provider_message_id', ''),
           nullif(payload->>'gmailMessageId', ''),
           nullif(payload->>'rfcMessageId', ''),
           payload->>'rfc_message_id'
         ))
  INTO v_match_count, v_provider_msg_id
  FROM facai.background_jobs
  WHERE workspace_id = '00000000-0000-0000-0000-000000000001'
    AND queue = 'mail_send'
    AND job_type = 'mail.send'
    AND status = 'succeeded'
    AND payload->>'app_id' = app_id
    AND payload->>'region' = region
    AND payload->>'account_id' = grant_ref
    AND coalesce(nullif(payload->>'rfcMessageId', ''), payload->>'rfc_message_id') = orig_rfc_msg_id;

  IF v_match_count = 0 OR v_provider_msg_id IS NULL THEN
    INSERT INTO facai.mail_pending_dsn_events (
      workspace_id, account_id, original_rfc_message_id, dsn_gmail_message_id,
      event_digest, smtp_code, failure_kind, action, dsn_status, final_recipient, reported_at
    )
    VALUES (
      v_ws, v_acct, orig_rfc_msg_id, dsn_msg_id,
      digest, code, kind, action_val, status_val, recipient_val, coalesce(reported, statement_timestamp())
    )
    ON CONFLICT (workspace_id, account_id, event_digest) DO NOTHING;
    RETURN true;
  END IF;

  v_recip_key := lower(btrim(coalesce(recipient_val, '')));
  v_effective_kind := CASE WHEN v_match_count > 1 THEN 'ambiguous' ELSE kind END;

  INSERT INTO facai.mail_delivery_failures (
    workspace_id, account_id, provider_message_id, recipient_key, event_digest,
    smtp_code, failure_kind, action, dsn_status, final_recipient,
    original_rfc_message_id, dsn_gmail_message_id, reported_at
  )
  VALUES (
    v_ws, v_acct, v_provider_msg_id, v_recip_key, digest,
    code, v_effective_kind, action_val, status_val, recipient_val,
    orig_rfc_msg_id, dsn_msg_id, coalesce(reported, statement_timestamp())
  )
  ON CONFLICT (workspace_id, account_id, provider_message_id, recipient_key) DO UPDATE
  SET
    smtp_code = CASE
      WHEN facai.mail_delivery_failures.failure_kind = 'permanent' AND EXCLUDED.failure_kind <> 'permanent'
        THEN facai.mail_delivery_failures.smtp_code
      ELSE EXCLUDED.smtp_code
    END,
    failure_kind = CASE
      WHEN facai.mail_delivery_failures.failure_kind = 'permanent' AND EXCLUDED.failure_kind <> 'permanent'
        THEN facai.mail_delivery_failures.failure_kind
      ELSE EXCLUDED.failure_kind
    END,
    action = coalesce(EXCLUDED.action, facai.mail_delivery_failures.action),
    dsn_status = coalesce(EXCLUDED.dsn_status, facai.mail_delivery_failures.dsn_status),
    final_recipient = coalesce(EXCLUDED.final_recipient, facai.mail_delivery_failures.final_recipient),
    dsn_gmail_message_id = coalesce(EXCLUDED.dsn_gmail_message_id, facai.mail_delivery_failures.dsn_gmail_message_id),
    reported_at = GREATEST(facai.mail_delivery_failures.reported_at, EXCLUDED.reported_at);

  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.record_gmail_delivery_failure(text, text, text, text, text, text, smallint, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.record_gmail_delivery_failure(text, text, text, text, text, text, smallint, text, text, text, text, timestamptz)
  TO getrich_mail_sync, getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.correlate_pending_gmail_dsns(
  app_id text,
  region text,
  grant_ref text
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_ws uuid;
  v_acct uuid;
  v_row record;
  v_count integer := 0;
BEGIN
  SELECT workspace_id, account_id
  INTO v_ws, v_acct
  FROM facai.local_tracking_account(app_id, region, grant_ref)
  LIMIT 1;
  IF v_ws IS NULL OR v_acct IS NULL THEN
    RETURN 0;
  END IF;

  FOR v_row IN
    SELECT p.*,
           coalesce(
             nullif(j.payload->>'provider_message_id', ''),
             nullif(j.payload->>'gmailMessageId', ''),
             nullif(j.payload->>'rfcMessageId', ''),
             j.payload->>'rfc_message_id'
           ) AS matched_provider_id
    FROM facai.mail_pending_dsn_events p
    JOIN facai.background_jobs j ON j.workspace_id = '00000000-0000-0000-0000-000000000001'
      AND j.queue = 'mail_send'
      AND j.job_type = 'mail.send'
      AND j.status = 'succeeded'
      AND j.payload->>'app_id' = app_id
      AND j.payload->>'region' = region
      AND j.payload->>'account_id' = grant_ref
      AND coalesce(nullif(j.payload->>'rfcMessageId', ''), j.payload->>'rfc_message_id') = p.original_rfc_message_id
    WHERE p.workspace_id = v_ws AND p.account_id = v_acct
  LOOP
    INSERT INTO facai.mail_delivery_failures (
      workspace_id, account_id, provider_message_id, recipient_key, event_digest,
      smtp_code, failure_kind, action, dsn_status, final_recipient,
      original_rfc_message_id, dsn_gmail_message_id, reported_at
    )
    VALUES (
      v_ws, v_acct, v_row.matched_provider_id, lower(btrim(coalesce(v_row.final_recipient, ''))),
      v_row.event_digest, v_row.smtp_code, v_row.failure_kind, v_row.action,
      v_row.dsn_status, v_row.final_recipient, v_row.original_rfc_message_id,
      v_row.dsn_gmail_message_id, v_row.reported_at
    )
    ON CONFLICT (workspace_id, account_id, provider_message_id, recipient_key) DO NOTHING;

    DELETE FROM facai.mail_pending_dsn_events WHERE id = v_row.id;
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END
$fn$;
REVOKE ALL ON FUNCTION facai.correlate_pending_gmail_dsns(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.correlate_pending_gmail_dsns(text, text, text)
  TO getrich_mail_sync, getrich_mail_app;

-- =====================================================================
-- 2. A1-A6: OAuth client/sub/generation, watch metadata, persistent PKCE
-- =====================================================================
ALTER TABLE facai.gmail_oauth_credentials
  ADD COLUMN IF NOT EXISTS oauth_client_id text,
  ADD COLUMN IF NOT EXISTS auth_generation integer NOT NULL DEFAULT 1;

ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN IF NOT EXISTS watch_client_id text,
  ADD COLUMN IF NOT EXISTS watch_topic text,
  ADD COLUMN IF NOT EXISTS watch_generation integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS scan_generation bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS baseline_history_id numeric(20, 0),
  ADD COLUMN IF NOT EXISTS scan_page_token text;

CREATE TABLE IF NOT EXISTS facai.gmail_oauth_pending_states (
  state text PRIMARY KEY,
  origin text NOT NULL,
  session_email text NOT NULL,
  client_id text NOT NULL,
  expected_email text,
  code_verifier text NOT NULL,
  return_to text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON facai.gmail_oauth_pending_states FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.gmail_create_oauth_state(
  p_state text,
  p_origin text,
  p_session_email text,
  p_client_id text,
  p_expected_email text,
  p_code_verifier text,
  p_return_to text,
  p_ttl_seconds integer
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  DELETE FROM facai.gmail_oauth_pending_states WHERE expires_at < clock_timestamp();
  INSERT INTO facai.gmail_oauth_pending_states (
    state, origin, session_email, client_id, expected_email, code_verifier, return_to, expires_at
  )
  VALUES (
    p_state, p_origin, p_session_email, p_client_id, p_expected_email, p_code_verifier,
    p_return_to, clock_timestamp() + make_interval(secs => greatest(p_ttl_seconds, 30))
  );
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_create_oauth_state(text, text, text, text, text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_create_oauth_state(text, text, text, text, text, text, text, integer) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.gmail_consume_oauth_state(p_state text)
RETURNS TABLE (
  state text,
  origin text,
  session_email text,
  client_id text,
  expected_email text,
  code_verifier text,
  return_to text
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  DELETE FROM facai.gmail_oauth_pending_states
  WHERE state = p_state AND expires_at >= clock_timestamp()
  RETURNING state, origin, session_email, client_id, expected_email, code_verifier, return_to
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_consume_oauth_state(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_consume_oauth_state(text) TO getrich_mail_app;

-- =====================================================================
-- 3. H1: Least-privilege Pub/Sub webhook grants & SECURITY DEFINER
-- =====================================================================
GRANT EXECUTE ON FUNCTION facai.gmail_resolve_account_by_email(text) TO getrich_mail_webhook;

CREATE OR REPLACE FUNCTION facai.gmail_enqueue_pubsub_notification(
  target_email text,
  target_history_id numeric(20, 0),
  target_message_id text,
  target_publish_time timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  inserted_count integer;
BEGIN
  INSERT INTO facai.gmail_pubsub_notifications
    (email_address, history_id, message_id, publish_time)
  VALUES (lower(btrim(target_email)), target_history_id, target_message_id, target_publish_time)
  ON CONFLICT (email_address, message_id) DO NOTHING;
  GET DIAGNOSTICS inserted_count = ROW_COUNT;
  RETURN inserted_count = 1;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_enqueue_pubsub_notification(text, numeric, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_enqueue_pubsub_notification(text, numeric, text, timestamptz)
  TO getrich_mail_webhook, getrich_mail_sync, getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.gmail_record_observed_history_id(
  target_workspace_id uuid,
  target_account_id uuid,
  target_history_id numeric(20, 0)
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  UPDATE facai.gmail_mailbox_sync
  SET observed_latest_history_id = GREATEST(
        COALESCE(observed_latest_history_id, 0),
        target_history_id
      ),
      last_observed_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE workspace_id = target_workspace_id AND account_id = target_account_id
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_record_observed_history_id(uuid, uuid, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_record_observed_history_id(uuid, uuid, numeric)
  TO getrich_mail_webhook, getrich_mail_sync, getrich_mail_app;
