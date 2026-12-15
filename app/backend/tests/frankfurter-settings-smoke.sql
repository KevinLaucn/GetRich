-- The application role must be able to persist workspace settings, not create tables.
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.frankfurter_settings') IS NOT NULL OR
     to_regclass('facai.frankfurter_settings') IS NULL THEN
    RAISE EXCEPTION 'Frankfurter settings must be scoped to facai';
  END IF;
  IF has_schema_privilege('getrich_mail_app', 'facai', 'CREATE') OR
     has_table_privilege('getrich_mail_app', 'facai.frankfurter_settings', 'DELETE') OR
     has_table_privilege('public', 'facai.frankfurter_settings', 'SELECT') THEN
    RAISE EXCEPTION 'Frankfurter runtime privileges are too broad';
  END IF;
END $$;
SET LOCAL ROLE getrich_mail_app;
INSERT INTO facai.frankfurter_settings (subject, enabled) VALUES ('fixture:workspace-settings', false);
UPDATE facai.frankfurter_settings SET enabled = true WHERE subject = 'fixture:workspace-settings';
DO $$
BEGIN
  IF (SELECT enabled FROM facai.frankfurter_settings WHERE subject = 'fixture:workspace-settings') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Frankfurter settings update did not persist';
  END IF;
  IF (SELECT api_url FROM facai.frankfurter_settings WHERE subject = 'fixture:workspace-settings')
    IS DISTINCT FROM 'https://api.frankfurter.dev/v2' THEN
    RAISE EXCEPTION 'Frankfurter default endpoint did not persist';
  END IF;
END $$;
ROLLBACK;
