-- Deployment-scoped credentials. Only the authenticated application role can
-- access or update these sealed records; the isolated mail roles cannot.
CREATE TABLE facai.integration_settings (
  provider text PRIMARY KEY CHECK (provider IN ('nylas', 'zernio')),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  encrypted_config text NOT NULL CHECK (octet_length(encrypted_config) BETWEEN 1 AND 90000)
);
REVOKE ALL ON facai.integration_settings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON facai.integration_settings TO getrich_mail_app;
