-- Non-destructive forward migration from Nylas to native Gmail API.
-- Preserves all historical mail archives, CRM/task links, drafts, send history,
-- and reconciliation records. Marks legacy Nylas bindings as requiring Gmail
-- reauthorization and blocks any pending/unconfirmed legacy Nylas send jobs
-- so they are never re-sent via Gmail.

-- 1. Extend integration_settings provider allowlist to include 'gmail'.
DO $$
DECLARE
  con_name text;
BEGIN
  SELECT c.conname INTO con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'facai'
    AND t.relname = 'integration_settings'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%provider%';
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE facai.integration_settings DROP CONSTRAINT %I', con_name);
  END IF;
END $$;

ALTER TABLE facai.integration_settings
  ADD CONSTRAINT integration_settings_provider_check
  CHECK (provider IN (
    'nylas',
    'gmail',
    'zernio',
    'openai-codex',
    'openai-translate',
    'google-translate',
    'amazon-sp-api',
    'amazon-ads',
    'etsy',
    'medusa',
    'fedex',
    'ups',
    'yuntu'
  ));

-- 2. Extend mail_accounts for Gmail native bindings and mark legacy Nylas accounts.
ALTER TABLE facai.mail_accounts
  ADD COLUMN IF NOT EXISTS auth_status text NOT NULL DEFAULT 'active'
    CHECK (auth_status IN ('active', 'reauth_required', 'revoked', 'disconnected')),
  ADD COLUMN IF NOT EXISTS reauth_reason text;

UPDATE facai.mail_accounts
SET
  auth_status = CASE
    WHEN disconnected_at IS NOT NULL THEN 'disconnected'
    ELSE 'reauth_required'
  END,
  reauth_reason = CASE
    WHEN disconnected_at IS NOT NULL THEN COALESCE(reauth_reason, 'disconnected')
    ELSE 'nylas_migrated_to_gmail'
  END
WHERE connector = 'nylas';

ALTER TABLE facai.mail_accounts
  DROP CONSTRAINT IF EXISTS mail_accounts_provider_scope;

ALTER TABLE facai.mail_accounts
  ADD CONSTRAINT mail_accounts_provider_scope CHECK (
    (provider_application_id IS NULL AND provider_region IS NULL)
    OR (
      connector = 'nylas'
      AND provider_application_id IS NOT NULL
      AND provider_application_id ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$'
      AND provider_region IS NOT NULL
      AND provider_region IN ('us', 'eu')
    )
    OR (
      connector = 'gmail'
      AND provider_application_id IS NOT NULL
      AND char_length(provider_application_id) BETWEEN 1 AND 256
      AND (provider_region IS NULL OR provider_region = 'google')
    )
  );

-- 3. Extend mail_messages with native RFC & Gmail metadata columns.
ALTER TABLE facai.mail_messages
  ADD COLUMN IF NOT EXISTS rfc_message_id text,
  ADD COLUMN IF NOT EXISTS in_reply_to text,
  ADD COLUMN IF NOT EXISTS references_header text,
  ADD COLUMN IF NOT EXISTS gmail_history_id bigint,
  ADD COLUMN IF NOT EXISTS gmail_internal_date_ms bigint,
  ADD COLUMN IF NOT EXISTS gmail_label_ids text[];

CREATE INDEX IF NOT EXISTS mail_messages_rfc_message_id_idx
  ON facai.mail_messages (workspace_id, account_id, rfc_message_id)
  WHERE rfc_message_id IS NOT NULL;

-- 4. Legacy Nylas mail_send jobs (where payload->>'provider' IS DISTINCT FROM 'gmail')
--    remain untouched in background_jobs for audit/history and are strictly
--    rejected/blocked at runtime by the Gmail send worker so they can never be
--    re-submitted through Gmail.

-- 5. Encrypted Google OAuth credentials per Gmail account.
CREATE TABLE facai.gmail_oauth_credentials (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  google_sub text,
  verified_email text NOT NULL,
  encrypted_tokens text NOT NULL CHECK (octet_length(encrypted_tokens) BETWEEN 1 AND 65536),
  token_version bigint NOT NULL DEFAULT 1,
  auth_state text NOT NULL DEFAULT 'active'
    CHECK (auth_state IN ('active', 'refreshing', 'revoked', 'expired')),
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, account_id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);

REVOKE ALL ON facai.gmail_oauth_credentials FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.gmail_oauth_credentials TO getrich_mail_app, getrich_mail_sync;

-- 6. Gmail sync watermark & Pub/Sub watch state per Gmail account.
CREATE TABLE facai.gmail_mailbox_sync (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  history_id bigint,
  watch_expiration timestamptz,
  watch_topic text,
  last_history_sync_at timestamptz,
  last_full_sync_at timestamptz,
  sync_status text NOT NULL DEFAULT 'idle'
    CHECK (sync_status IN ('idle', 'bootstrapping', 'syncing', 'history_expired', 'auth_blocked', 'error')),
  last_error text,
  cooldown_until timestamptz,
  bootstrap_page_token text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, account_id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);

REVOKE ALL ON facai.gmail_mailbox_sync FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.gmail_mailbox_sync TO getrich_mail_app, getrich_mail_sync;

-- 7. Durable Pub/Sub push notification ingress queue (persist before ACK).
CREATE TABLE facai.gmail_pubsub_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email_address text NOT NULL,
  history_id bigint NOT NULL,
  message_id text NOT NULL,
  publish_time timestamptz,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'done', 'ignored', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  last_error text,
  UNIQUE (email_address, message_id)
);

CREATE INDEX gmail_pubsub_notifications_pending_idx
  ON facai.gmail_pubsub_notifications (available_at, received_at, id)
  WHERE status IN ('pending', 'processing');

REVOKE ALL ON facai.gmail_pubsub_notifications FROM PUBLIC;
GRANT INSERT, SELECT ON facai.gmail_pubsub_notifications TO getrich_mail_webhook;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.gmail_pubsub_notifications TO getrich_mail_app, getrich_mail_sync;

-- 8. Dead-letter / bad message isolation so one malformed message never stalls sync.
CREATE TABLE facai.gmail_bad_messages (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  external_message_id text NOT NULL,
  error_code text NOT NULL,
  error_detail text,
  attempts integer NOT NULL DEFAULT 1,
  first_failed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_failed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  PRIMARY KEY (workspace_id, account_id, external_message_id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);

REVOKE ALL ON facai.gmail_bad_messages FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.gmail_bad_messages TO getrich_mail_app, getrich_mail_sync;

-- 9. Audited rebinding evidence table linking legacy Nylas accounts to verified Gmail accounts.
CREATE TABLE facai.mail_account_rebindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  legacy_account_id uuid NOT NULL,
  gmail_account_id uuid NOT NULL,
  verified_email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (workspace_id, legacy_account_id),
  FOREIGN KEY (workspace_id, legacy_account_id) REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, gmail_account_id) REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);

REVOKE ALL ON facai.mail_account_rebindings FROM PUBLIC;
GRANT SELECT, INSERT ON facai.mail_account_rebindings TO getrich_mail_app;

-- 10. Helper SECURITY DEFINER functions for Gmail bindings and archive writes
--     by least-privilege app & sync roles.
CREATE FUNCTION facai.gmail_upsert_account(
  app_client_id text,
  account_grant text,
  account_email text,
  sender_name_val text DEFAULT NULL
)
RETURNS TABLE (workspace_id uuid, account_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  ws uuid;
  acct uuid;
  clean_email text;
BEGIN
  clean_email := lower(btrim(coalesce(account_email, '')));
  IF char_length(coalesce(app_client_id, '')) NOT BETWEEN 1 AND 256
    OR char_length(coalesce(account_grant, '')) NOT BETWEEN 1 AND 1024
    OR char_length(clean_email) NOT BETWEEN 3 AND 254
    OR position('@' IN clean_email) < 2
  THEN
    RAISE EXCEPTION 'Invalid Gmail mailbox binding';
  END IF;

  SELECT w.id INTO STRICT ws FROM facai.workspaces w WHERE w.slug = 'studio';

  INSERT INTO facai.mail_accounts AS a
    (workspace_id, address, provider, connector, grant_id, visibility,
     provider_application_id, provider_region, auth_status, reauth_reason, disconnected_at)
  VALUES
    (ws, clean_email, 'google', 'gmail', account_grant, 'workspace',
     app_client_id, 'google', 'active', NULL, NULL)
  ON CONFLICT (workspace_id, connector, grant_id) DO UPDATE SET
    address = EXCLUDED.address,
    provider_application_id = EXCLUDED.provider_application_id,
    provider_region = 'google',
    auth_status = 'active',
    reauth_reason = NULL,
    disconnected_at = NULL
  RETURNING a.id INTO acct;

  IF sender_name_val IS NOT NULL AND btrim(sender_name_val) <> '' THEN
    UPDATE facai.mail_accounts
    SET sender_display_name = CASE WHEN sender_display_name = '' THEN left(btrim(sender_name_val), 100) ELSE sender_display_name END
    WHERE facai.mail_accounts.workspace_id = ws AND facai.mail_accounts.id = acct;
  END IF;

  -- Record audited rebinding for any unlinked legacy Nylas account with matching verified email.
  INSERT INTO facai.mail_account_rebindings (workspace_id, legacy_account_id, gmail_account_id, verified_email)
  SELECT ws, legacy.id, acct, clean_email
  FROM facai.mail_accounts legacy
  WHERE legacy.workspace_id = ws
    AND legacy.connector = 'nylas'
    AND lower(btrim(legacy.address)) = clean_email
  ON CONFLICT (workspace_id, legacy_account_id) DO NOTHING;

  RETURN QUERY SELECT ws, acct;
END
$fn$;

REVOKE ALL ON FUNCTION facai.gmail_upsert_account(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_upsert_account(text, text, text, text) TO getrich_mail_app;

CREATE FUNCTION facai.gmail_list_accounts()
RETURNS TABLE (
  account_id uuid,
  grant_id text,
  email text,
  auth_status text,
  reauth_reason text,
  sender_name text,
  signature_html text,
  reply_to text,
  aliases text[],
  default_new_signature boolean,
  default_reply_signature boolean
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT
    a.id,
    a.grant_id,
    a.address,
    a.auth_status,
    a.reauth_reason,
    a.sender_display_name,
    a.signature_html,
    a.reply_to,
    a.send_aliases,
    a.default_new_signature,
    a.default_reply_signature
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio'
    AND a.connector = 'gmail'
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  ORDER BY lower(a.address), a.id
$fn$;

REVOKE ALL ON FUNCTION facai.gmail_list_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_list_accounts() TO getrich_mail_app, getrich_mail_sync;

CREATE FUNCTION facai.gmail_legacy_accounts_status()
RETURNS TABLE (
  account_id uuid,
  email text,
  auth_status text,
  reauth_reason text,
  rebound_gmail_account_id uuid
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT
    a.id,
    a.address,
    a.auth_status,
    a.reauth_reason,
    r.gmail_account_id
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  LEFT JOIN facai.mail_account_rebindings r
    ON r.workspace_id = a.workspace_id AND r.legacy_account_id = a.id
  WHERE w.slug = 'studio'
    AND a.connector = 'nylas'
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  ORDER BY lower(a.address), a.id
$fn$;

REVOKE ALL ON FUNCTION facai.gmail_legacy_accounts_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_legacy_accounts_status() TO getrich_mail_app;

CREATE FUNCTION facai.gmail_resolve_account_scope(account_grant text)
RETURNS TABLE (workspace_id uuid, account_id uuid, email text, auth_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.workspace_id, a.id, a.address, a.auth_status
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio'
    AND a.connector = 'gmail'
    AND a.grant_id = account_grant
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  LIMIT 1
$fn$;

CREATE FUNCTION facai.gmail_resolve_account_by_email(target_email text)
RETURNS TABLE (workspace_id uuid, account_id uuid, grant_id text, auth_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.workspace_id, a.id, a.grant_id, a.auth_status
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio'
    AND a.connector = 'gmail'
    AND lower(btrim(a.address)) = lower(btrim(target_email))
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  LIMIT 1
$fn$;

CREATE FUNCTION facai.gmail_set_account_auth_status(
  target_account_id uuid,
  next_status text,
  next_reason text DEFAULT NULL
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_accounts a
  SET auth_status = next_status,
      reauth_reason = next_reason
  FROM facai.workspaces w
  WHERE w.id = a.workspace_id
    AND w.slug = 'studio'
    AND a.id = target_account_id
    AND a.connector = 'gmail'
$fn$;

CREATE FUNCTION facai.gmail_disconnect_account(target_grant_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  ws uuid;
  acct uuid;
BEGIN
  SELECT a.workspace_id, a.id INTO ws, acct
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio'
    AND a.connector = 'gmail'
    AND a.grant_id = target_grant_id
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace';
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE facai.mail_accounts
  SET disconnected_at = clock_timestamp(),
      auth_status = 'disconnected',
      reauth_reason = 'user_disconnected'
  WHERE workspace_id = ws AND id = acct;

  DELETE FROM facai.gmail_oauth_credentials
  WHERE workspace_id = ws AND account_id = acct;

  RETURN true;
END
$fn$;

CREATE FUNCTION facai.gmail_set_sender_name(target_grant_id text, display_name text)
RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_accounts a
  SET sender_display_name = display_name
  FROM facai.gmail_resolve_account_scope(target_grant_id) scope
  WHERE a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  RETURNING a.sender_display_name
$fn$;

CREATE FUNCTION facai.gmail_set_signature(target_grant_id text, markup text)
RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_accounts a
  SET signature_html = markup
  FROM facai.gmail_resolve_account_scope(target_grant_id) scope
  WHERE a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  RETURNING a.signature_html
$fn$;

CREATE FUNCTION facai.gmail_set_sender_defaults(
  target_grant_id text,
  next_reply_to text,
  next_aliases text[],
  next_new_sig boolean,
  next_reply_sig boolean
)
RETURNS TABLE (
  "replyTo" text,
  aliases text[],
  "defaultNewSignature" boolean,
  "defaultReplySignature" boolean
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_accounts a
  SET
    reply_to = next_reply_to,
    send_aliases = next_aliases,
    default_new_signature = next_new_sig,
    default_reply_signature = next_reply_sig
  FROM facai.gmail_resolve_account_scope(target_grant_id) scope
  WHERE a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  RETURNING
    a.reply_to,
    a.send_aliases,
    a.default_new_signature,
    a.default_reply_signature
$fn$;

REVOKE ALL ON FUNCTION
  facai.gmail_resolve_account_scope(text),
  facai.gmail_resolve_account_by_email(text),
  facai.gmail_set_account_auth_status(uuid, text, text),
  facai.gmail_disconnect_account(text),
  facai.gmail_set_sender_name(text, text),
  facai.gmail_set_signature(text, text),
  facai.gmail_set_sender_defaults(text, text, text[], boolean, boolean)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  facai.gmail_resolve_account_scope(text),
  facai.gmail_resolve_account_by_email(text),
  facai.gmail_set_account_auth_status(uuid, text, text)
TO getrich_mail_app, getrich_mail_sync;

GRANT EXECUTE ON FUNCTION
  facai.gmail_disconnect_account(text),
  facai.gmail_set_sender_name(text, text),
  facai.gmail_set_signature(text, text),
  facai.gmail_set_sender_defaults(text, text, text[], boolean, boolean)
TO getrich_mail_app;
