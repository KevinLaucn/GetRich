-- Web session authority survives application replacement. Cookies are never stored.
CREATE TABLE facai.web_account_sessions (
  session_scope text NOT NULL,
  token_digest text NOT NULL CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  email text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (session_scope, token_digest)
);

REVOKE ALL ON facai.web_account_sessions FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON facai.web_account_sessions TO getrich_mail_app;
