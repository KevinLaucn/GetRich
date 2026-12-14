-- Move existing settings in place; prior health flags did not identify the probed configuration.
ALTER TABLE public.frankfurter_settings SET SCHEMA facai;
UPDATE facai.frankfurter_settings SET last_status = 'unverified', last_checked_at = NULL;
REVOKE ALL ON TABLE facai.frankfurter_settings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE facai.frankfurter_settings TO getrich_mail_app;
