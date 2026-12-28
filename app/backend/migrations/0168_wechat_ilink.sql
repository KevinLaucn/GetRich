-- One active authorization per iLink Bot. Unbinding drops secrets, never chat history.
ALTER TABLE facai.chat_connections
  DROP CONSTRAINT chat_connections_channel_check,
  DROP CONSTRAINT chat_connections_provider_check,
  ADD CONSTRAINT chat_connections_channel_check
    CHECK (channel IN ('website','facebook','instagram','whatsapp','wechat')),
  ADD CONSTRAINT chat_connections_provider_check
    CHECK (provider IN ('native_website','meta','zernio','wechat_ilink')),
  ADD CONSTRAINT chat_connections_wechat_binding CHECK (
    (channel = 'wechat') = (provider = 'wechat_ilink')
    AND (provider = 'wechat_ilink') = (provider_integration_ref = 'wechat-bot')
  );

CREATE TABLE facai.wechat_bot_settings (
  workspace_id uuid PRIMARY KEY REFERENCES facai.workspaces(id),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  enabled boolean NOT NULL DEFAULT false,
  latest_version text,
  check_after timestamptz NOT NULL DEFAULT now()
);
INSERT INTO facai.wechat_bot_settings(workspace_id)
SELECT id FROM facai.workspaces WHERE slug = 'studio';

CREATE TABLE facai.wechat_bot_accounts (
  workspace_id uuid NOT NULL REFERENCES facai.wechat_bot_settings(workspace_id),
  connection_id uuid PRIMARY KEY,
  credential_id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id text NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 512),
  encrypted_token text NOT NULL,
  encrypted_context text,
  context_ms bigint,
  cursor_value text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT true,
  accept_after timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_poll_at timestamptz NOT NULL DEFAULT now(),
  poll_lease uuid,
  failures integer NOT NULL DEFAULT 0,
  FOREIGN KEY (workspace_id, connection_id)
    REFERENCES facai.chat_connections(workspace_id, connection_id) ON DELETE RESTRICT,
  UNIQUE (workspace_id, owner_id)
);
REVOKE ALL ON facai.wechat_bot_settings, facai.wechat_bot_accounts FROM PUBLIC;
GRANT SELECT, UPDATE ON facai.wechat_bot_settings TO getrich_mail_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.wechat_bot_accounts TO getrich_mail_app;
