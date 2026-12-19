ALTER TABLE facai.integration_settings
  DROP CONSTRAINT integration_settings_provider_check,
  ADD CONSTRAINT integration_settings_provider_check
    CHECK (provider IN (
      'nylas', 'zernio', 'openai-codex', 'openai-translate', 'google-translate',
      'amazon-sp-api', 'amazon-ads', 'etsy', 'medusa', 'fedex', 'ups', 'yuntu'
    ));
