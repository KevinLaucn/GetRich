-- 0049_integrations_translate_commerce_shipping.sql
-- Extend integration_settings provider allowlist for translation, commerce, and shipping integrations.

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
    'zernio',
    'openai-codex',
    'google-translate',
    'amazon-sp-api',
    'amazon-ads',
    'etsy',
    'medusa',
    'fedex',
    'ups',
    'yuntu'
  ));
