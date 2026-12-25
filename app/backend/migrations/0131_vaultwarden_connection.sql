-- Optional external password-vault service. This table holds only a public
-- service origin and verification metadata, never credentials or vault data.
CREATE TABLE facai.vaultwarden_connection (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  origin text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  verified_version text,
  CHECK (NOT enabled OR verified_version IS NOT NULL)
);
GRANT SELECT, INSERT, UPDATE ON facai.vaultwarden_connection TO getrich_mail_app;
