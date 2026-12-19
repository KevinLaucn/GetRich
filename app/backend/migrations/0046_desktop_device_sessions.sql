-- A device credential is hashed before persistence and can only issue a short account session.
CREATE TABLE facai.desktop_device_sessions (
  token_digest text PRIMARY KEY CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  email text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  absolute_expires_at timestamptz NOT NULL DEFAULT (now() + interval '90 days')
);
CREATE INDEX desktop_device_sessions_expires_at ON facai.desktop_device_sessions (expires_at);

REVOKE ALL ON facai.desktop_device_sessions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.desktop_device_sessions TO getrich_mail_app;
