-- Dedicated encrypted Cloud API settings, independent from Zernio bindings.
ALTER TABLE facai.integration_settings
  DROP CONSTRAINT integration_settings_provider_check,
  ADD CONSTRAINT integration_settings_provider_check
    CHECK (provider IN (
      'nylas', 'gmail', 'zernio', 'meta-facebook', 'meta-instagram', 'meta-threads', 'meta-whatsapp',
      'openai-codex', 'openai-translate', 'google-translate',
      'amazon-sp-api', 'amazon-ads', 'etsy', 'medusa', 'fedex', 'ups', 'yuntu'
    ));
