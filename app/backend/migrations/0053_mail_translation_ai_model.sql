ALTER TABLE facai.mail_translation_preferences
  ADD COLUMN IF NOT EXISTS ai_provider_id text NULL,
  ADD COLUMN IF NOT EXISTS ai_model_id text NULL;
