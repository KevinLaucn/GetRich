-- One-time consent correlation for the four non-Gmail OAuth integrations.
-- Persist only digests of browser state/session and a sealed protocol payload
-- (including PKCE verifier). Gmail retains its account-scoped intent machinery.
CREATE TABLE facai.integration_oauth_intents (
  state_digest text PRIMARY KEY CHECK (state_digest ~ '^[0-9a-f]{64}$'),
  provider text NOT NULL REFERENCES facai.integration_settings(provider) ON DELETE CASCADE
    CHECK (provider IN ('meta-facebook','meta-instagram','amazon-ads','etsy')),
  configuration_revision uuid NOT NULL,
  session_binding text NOT NULL CHECK (session_binding ~ '^[0-9a-f]{64}$'),
  origin text NOT NULL CHECK (octet_length(origin) BETWEEN 1 AND 2048),
  encrypted_payload text NOT NULL CHECK (octet_length(encrypted_payload) BETWEEN 1 AND 16000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at)
);
CREATE INDEX integration_oauth_intents_provider_expiration
  ON facai.integration_oauth_intents(provider, expires_at);
REVOKE ALL ON facai.integration_oauth_intents FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON facai.integration_oauth_intents TO getrich_mail_app;
