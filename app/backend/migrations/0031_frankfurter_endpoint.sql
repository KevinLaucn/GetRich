ALTER TABLE facai.frankfurter_settings
  ADD COLUMN api_url text NOT NULL DEFAULT 'https://api.frankfurter.dev/v2',
  ADD CONSTRAINT frankfurter_official_endpoint CHECK (api_url = 'https://api.frankfurter.dev/v2');
