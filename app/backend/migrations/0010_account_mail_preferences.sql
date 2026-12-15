-- Account-level preferences, independent of the connected mailboxes and workspace.
CREATE TABLE facai.account_mail_preferences (
  user_id uuid PRIMARY KEY REFERENCES facai.users ON DELETE CASCADE,
  remote_images_enabled boolean NOT NULL DEFAULT false,
  open_tracking_enabled boolean NOT NULL DEFAULT false
);

-- The local preview is the only caller of these compatibility functions.
-- The server derives its local-preview subject from a verified session.
CREATE FUNCTION facai.read_local_account_mail_preferences(subject text)
RETURNS TABLE (remote_images_enabled boolean, open_tracking_enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT coalesce(p.remote_images_enabled, false), coalesce(p.open_tracking_enabled, false)
  FROM (VALUES (subject)) s(auth_subject)
  LEFT JOIN facai.users u USING (auth_subject)
  LEFT JOIN facai.account_mail_preferences p ON p.user_id = u.id
$fn$;

CREATE FUNCTION facai.update_local_account_mail_preferences(
  subject text, images boolean, tracking boolean
)
RETURNS TABLE (remote_images_enabled boolean, open_tracking_enabled boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  account_id uuid;
BEGIN
  IF subject IS NULL OR subject !~ '^local-preview:[^@[:space:]]+@[^@[:space:]]+$'
    OR char_length(subject) > 268 OR (images IS NULL AND tracking IS NULL)
  THEN
    RAISE EXCEPTION 'Invalid account mail preferences';
  END IF;

  INSERT INTO facai.users AS u (auth_subject, display_name)
  VALUES (subject, substr(subject, 15))
  ON CONFLICT (auth_subject) DO UPDATE SET auth_subject = EXCLUDED.auth_subject
  RETURNING u.id INTO account_id;

  RETURN QUERY
    INSERT INTO facai.account_mail_preferences AS p (user_id, remote_images_enabled, open_tracking_enabled)
    VALUES (account_id, coalesce(images, false), coalesce(tracking, false))
    ON CONFLICT (user_id) DO UPDATE SET
      remote_images_enabled = coalesce(images, p.remote_images_enabled),
      open_tracking_enabled = coalesce(tracking, p.open_tracking_enabled)
    RETURNING p.remote_images_enabled, p.open_tracking_enabled;
END;
$fn$;

REVOKE ALL ON FUNCTION facai.read_local_account_mail_preferences(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.update_local_account_mail_preferences(text,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_local_account_mail_preferences(text) TO getrich_mail_app;
GRANT EXECUTE ON FUNCTION facai.update_local_account_mail_preferences(text,boolean,boolean) TO getrich_mail_app;
