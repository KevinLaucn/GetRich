-- Threads has separate app credentials and OAuth grants, never a chat connection.
ALTER TABLE facai.integration_settings
  DROP CONSTRAINT integration_settings_provider_check,
  ADD CONSTRAINT integration_settings_provider_check
    CHECK (provider IN (
      'nylas', 'gmail', 'zernio', 'meta-facebook', 'meta-instagram', 'meta-threads',
      'openai-codex', 'openai-translate', 'google-translate',
      'amazon-sp-api', 'amazon-ads', 'etsy', 'medusa', 'fedex', 'ups', 'yuntu'
    ));

ALTER TABLE facai.integration_oauth_intents
  DROP CONSTRAINT integration_oauth_intents_provider_check,
  ADD CONSTRAINT integration_oauth_intents_provider_check
    CHECK (provider IN ('meta-facebook','meta-instagram','meta-threads','amazon-ads','etsy'));
