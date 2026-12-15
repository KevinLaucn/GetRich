ALTER TABLE facai.account_mail_preferences
  ADD COLUMN IF NOT EXISTS remote_images_mode text NOT NULL DEFAULT 'manual'
  CHECK (remote_images_mode IN ('manual', 'always', 'never'));

UPDATE facai.account_mail_preferences
SET remote_images_mode = CASE WHEN remote_images_enabled THEN 'always' ELSE 'manual' END
WHERE remote_images_mode = 'manual' AND remote_images_enabled = true;

CREATE OR REPLACE FUNCTION facai.read_local_account_mail_preferences_v2(subject text)
RETURNS TABLE (remote_images_enabled boolean, remote_images_mode text, open_tracking_enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT
    coalesce(p.remote_images_enabled, false),
    coalesce(p.remote_images_mode, CASE WHEN coalesce(p.remote_images_enabled, false) THEN 'always' ELSE 'manual' END),
    coalesce(p.open_tracking_enabled, false)
  FROM (VALUES (subject)) s(auth_subject)
  LEFT JOIN facai.users u USING (auth_subject)
  LEFT JOIN facai.account_mail_preferences p ON p.user_id = u.id
$fn$;

CREATE OR REPLACE FUNCTION facai.update_local_account_mail_preferences_v2(
  subject text, images_mode text, tracking boolean
)
RETURNS TABLE (remote_images_enabled boolean, remote_images_mode text, open_tracking_enabled boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  account_id uuid;
BEGIN
  IF subject IS NULL OR subject !~ '^local-preview:[^@[:space:]]+@[^@[:space:]]+$'
    OR char_length(subject) > 268 OR (images_mode IS NULL AND tracking IS NULL)
    OR (images_mode IS NOT NULL AND images_mode NOT IN ('manual', 'always', 'never'))
  THEN
    RAISE EXCEPTION 'Invalid account mail preferences';
  END IF;

  INSERT INTO facai.users AS u (auth_subject, display_name)
  VALUES (subject, substr(subject, 15))
  ON CONFLICT (auth_subject) DO UPDATE SET auth_subject = EXCLUDED.auth_subject
  RETURNING u.id INTO account_id;

  RETURN QUERY
    INSERT INTO facai.account_mail_preferences AS p (
      user_id, remote_images_enabled, remote_images_mode, open_tracking_enabled
    )
    VALUES (
      account_id,
      coalesce(images_mode = 'always', false),
      coalesce(images_mode, 'manual'),
      coalesce(tracking, false)
    )
    ON CONFLICT (user_id) DO UPDATE SET
      remote_images_mode = coalesce(images_mode, p.remote_images_mode),
      remote_images_enabled = CASE
        WHEN images_mode IS NOT NULL THEN images_mode = 'always'
        ELSE p.remote_images_enabled
      END,
      open_tracking_enabled = coalesce(tracking, p.open_tracking_enabled)
    RETURNING p.remote_images_enabled, p.remote_images_mode, p.open_tracking_enabled;
END;
$fn$;

REVOKE ALL ON FUNCTION facai.read_local_account_mail_preferences_v2(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.update_local_account_mail_preferences_v2(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_local_account_mail_preferences_v2(text) TO getrich_mail_app;
GRANT EXECUTE ON FUNCTION facai.update_local_account_mail_preferences_v2(text,text,boolean) TO getrich_mail_app;
