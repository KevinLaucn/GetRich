-- Phase 3: Chat Core unified connections, multi-provider receipts, and Website Native chat columns.
-- Preserves all historical tables and migrations without modifying published SQL.

ALTER TABLE facai.integration_settings
  DROP CONSTRAINT integration_settings_provider_check,
  ADD CONSTRAINT integration_settings_provider_check
    CHECK (provider IN (
      'nylas', 'gmail', 'zernio', 'meta-facebook', 'meta-instagram',
      'openai-codex', 'openai-translate', 'google-translate',
      'amazon-sp-api', 'amazon-ads', 'etsy', 'medusa', 'fedex', 'ups', 'yuntu'
    ));

-- Unified Channel Connection registry: separates business channel from接入 provider.
CREATE TABLE facai.chat_connections (
  connection_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES facai.workspaces(id) ON DELETE RESTRICT,
  account_subject text,
  channel text NOT NULL CHECK (channel IN ('website', 'facebook', 'instagram', 'whatsapp')),
  provider text NOT NULL CHECK (provider IN ('native_website', 'meta', 'zernio')),
  provider_integration_ref text NOT NULL,
  provider_account_id text NOT NULL,
  native_account_ref text,
  display_name text NOT NULL,
  avatar_url text,
  enabled boolean NOT NULL DEFAULT true,
  authorization_state text NOT NULL DEFAULT 'authorized'
    CHECK (authorization_state IN (
      'authorized', 'unconfigured', 'expired',
      'insufficient_permissions', 'billing_limited', 'unavailable'
    )),
  connection_state text NOT NULL DEFAULT 'connected'
    CHECK (connection_state IN ('connected', 'disconnected', 'disabled', 'pending_verification')),
  auth_generation uuid NOT NULL DEFAULT gen_random_uuid(),
  configuration_revision uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, provider_integration_ref, provider_account_id),
  UNIQUE (workspace_id, connection_id)
);

CREATE INDEX idx_chat_connections_ws_channel
  ON facai.chat_connections (workspace_id, channel, enabled);

REVOKE ALL ON facai.chat_connections FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.chat_connections TO getrich_mail_app;

-- Preserve legacy Zernio receipt schema/consumers. Unified receipts use a separate,
-- explicitly scoped identity; generation also isolates authorization incarnations.
CREATE TABLE facai.chat_webhook_receipts (
  provider text NOT NULL CHECK (provider IN ('native_website', 'meta', 'zernio')),
  hook_generation uuid NOT NULL,
  account_id text NOT NULL DEFAULT '',
  event_id text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 512),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider, hook_generation, account_id, event_id)
);
REVOKE ALL ON facai.chat_webhook_receipts FROM PUBLIC;
GRANT SELECT, INSERT ON facai.chat_webhook_receipts TO getrich_mail_app;

-- Workspace-scoped monotonic display_number sequence for internal conversations (Website Native & mapped threads).
CREATE SEQUENCE IF NOT EXISTS facai.chat_conversation_display_seq START 1;
REVOKE ALL ON SEQUENCE facai.chat_conversation_display_seq FROM PUBLIC;
GRANT USAGE, SELECT ON SEQUENCE facai.chat_conversation_display_seq TO getrich_mail_app;

-- Extend historical facai.chat_conversations & facai.chat_messages for Website Native authoritative storage.
ALTER TABLE facai.chat_conversations
  ADD COLUMN IF NOT EXISTS connection_id uuid,
  ADD COLUMN IF NOT EXISTS display_number bigint,
  ADD COLUMN IF NOT EXISTS visitor_token_hash text,
  ADD COLUMN IF NOT EXISTS visitor_name text,
  ADD COLUMN IF NOT EXISTS last_message_preview text,
  ADD COLUMN IF NOT EXISTS last_message_at timestamptz,
  ADD COLUMN IF NOT EXISTS unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  ADD COLUMN IF NOT EXISTS visitor_presence text CHECK (visitor_presence IN ('online', 'offline')),
  ADD COLUMN IF NOT EXISTS visitor_last_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT chat_conversations_connection_scope
    FOREIGN KEY (workspace_id, connection_id) REFERENCES facai.chat_connections(workspace_id, connection_id) ON DELETE RESTRICT,
  ADD CONSTRAINT chat_conversations_scoped_identity UNIQUE (workspace_id, connection_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_conversations_display_num
  ON facai.chat_conversations (workspace_id, display_number)
  WHERE display_number IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_conversations_visitor_token
  ON facai.chat_conversations (workspace_id, connection_id, visitor_token_hash)
  WHERE visitor_token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_conversations_updated
  ON facai.chat_conversations (workspace_id, connection_id, (COALESCE(last_message_at, created_at)) DESC, id DESC);

ALTER TABLE facai.chat_messages
  ADD COLUMN IF NOT EXISTS connection_id uuid,
  ADD COLUMN IF NOT EXISTS delivery_status text NOT NULL DEFAULT 'sent'
    CHECK (delivery_status IN ('pending', 'sending', 'accepted', 'sent', 'delivered', 'read', 'failed', 'unknown')),
  ADD COLUMN IF NOT EXISTS client_idempotency_key text,
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  ADD CONSTRAINT chat_messages_conversation_scope
    FOREIGN KEY (workspace_id, connection_id, conversation_id)
    REFERENCES facai.chat_conversations(workspace_id, connection_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT chat_messages_idempotency_scope
    CHECK (client_idempotency_key IS NULL OR
           (connection_id IS NOT NULL AND octet_length(client_idempotency_key) BETWEEN 1 AND 256));

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_idempotency
  ON facai.chat_messages (workspace_id, connection_id, conversation_id, sender_kind, visibility, client_idempotency_key)
  WHERE client_idempotency_key IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON facai.chat_channels TO getrich_mail_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.chat_conversations TO getrich_mail_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.chat_messages TO getrich_mail_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.chat_attachments TO getrich_mail_app;

-- Meta Graph messaging does not provide an upstream idempotency key. A durable
-- pre-submit fence prevents a crash or uncertain response from producing duplicates.
-- A client UUID may never be reused across a different generation or payload.
CREATE TABLE facai.chat_send_intents (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  auth_generation uuid NOT NULL,
  external_thread_key text NOT NULL CHECK (octet_length(external_thread_key) BETWEEN 1 AND 512),
  request_id uuid NOT NULL,
  content_digest text NOT NULL CHECK (content_digest ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('claimed', 'accepted', 'refused', 'uncertain', 'resolved')),
  receipt jsonb CHECK (receipt IS NULL OR jsonb_typeof(receipt) = 'object'),
  resolution text CHECK (resolution IN ('user_confirmed_sent', 'user_confirmed_not_sent')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, connection_id, external_thread_key, request_id),
  FOREIGN KEY (workspace_id, connection_id)
    REFERENCES facai.chat_connections(workspace_id, connection_id) ON DELETE RESTRICT,
  CHECK ((status = 'accepted') = (receipt IS NOT NULL)),
  CHECK ((status = 'resolved') = (resolution IS NOT NULL))
);
CREATE INDEX idx_chat_send_intents_unresolved
  ON facai.chat_send_intents (workspace_id, connection_id, external_thread_key, content_digest, created_at, request_id)
  WHERE status IN ('claimed', 'uncertain');
REVOKE ALL ON facai.chat_send_intents FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON facai.chat_send_intents TO getrich_mail_app;
