-- Only explicit offline credential rotation records a cutover fingerprint.
-- No runtime secret, plaintext credential, or old decryption material is stored.
CREATE TABLE facai.credential_key_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  encryption_key_id text NOT NULL CHECK (encryption_key_id ~ '^[0-9a-f]{24}$'),
  stable_id_key_id text NOT NULL CHECK (stable_id_key_id ~ '^[0-9a-f]{24}$'),
  visitor_signing_key_id text NOT NULL CHECK (visitor_signing_key_id ~ '^[0-9a-f]{24}$'),
  separated boolean NOT NULL
);
REVOKE ALL ON facai.credential_key_state FROM PUBLIC;
GRANT SELECT ON facai.credential_key_state TO getrich_mail_app;
