ALTER TABLE facai.account_mail_preferences
  ADD COLUMN IF NOT EXISTS blocked_senders jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE OR REPLACE FUNCTION facai.read_local_account_mail_preferences_v6(subject text)
RETURNS TABLE (
  remote_images_enabled boolean,
  remote_images_mode text,
  open_tracking_enabled boolean,
  block_trackers_enabled boolean,
  mail_notifications_enabled boolean,
  mail_notification_scope text,
  mail_notification_preview boolean,
  mail_notification_sound boolean,
  quiet_hours_enabled boolean,
  quiet_hours_start text,
  quiet_hours_end text,
  browser_notifications_enabled boolean,
  default_send_account text,
  default_reply_mode text,
  undo_send_seconds integer,
  auto_archive_on_send boolean,
  blocked_senders jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT
    coalesce(p.remote_images_enabled, false),
    coalesce(p.remote_images_mode, CASE WHEN coalesce(p.remote_images_enabled, false) THEN 'always' ELSE 'manual' END),
    coalesce(p.open_tracking_enabled, false),
    coalesce(p.block_trackers_enabled, true),
    coalesce(p.mail_notifications_enabled, true),
    coalesce(p.mail_notification_scope, 'all'),
    coalesce(p.mail_notification_preview, true),
    coalesce(p.mail_notification_sound, false),
    coalesce(p.quiet_hours_enabled, false),
    coalesce(p.quiet_hours_start, '22:00'),
    coalesce(p.quiet_hours_end, '08:00'),
    coalesce(p.browser_notifications_enabled, false),
    coalesce(p.default_send_account, 'primary'),
    coalesce(p.default_reply_mode, 'reply'),
    coalesce(p.undo_send_seconds, 5),
    coalesce(p.auto_archive_on_send, true),
    coalesce(p.blocked_senders, '[]'::jsonb)
  FROM (VALUES (subject)) s(auth_subject)
  LEFT JOIN facai.users u USING (auth_subject)
  LEFT JOIN facai.account_mail_preferences p ON p.user_id = u.id
$fn$;

CREATE OR REPLACE FUNCTION facai.update_local_account_mail_preferences_v6(
  subject text,
  images_mode text,
  tracking boolean,
  block_trackers boolean,
  mail_notifications boolean,
  notification_scope text,
  notification_preview boolean,
  notification_sound boolean,
  quiet_enabled boolean,
  quiet_start text,
  quiet_end text,
  browser_notifications boolean,
  send_account text,
  reply_mode text,
  undo_seconds integer,
  auto_archive boolean,
  blocked_senders_patch jsonb
)
RETURNS TABLE (
  remote_images_enabled boolean,
  remote_images_mode text,
  open_tracking_enabled boolean,
  block_trackers_enabled boolean,
  mail_notifications_enabled boolean,
  mail_notification_scope text,
  mail_notification_preview boolean,
  mail_notification_sound boolean,
  quiet_hours_enabled boolean,
  quiet_hours_start text,
  quiet_hours_end text,
  browser_notifications_enabled boolean,
  default_send_account text,
  default_reply_mode text,
  undo_send_seconds integer,
  auto_archive_on_send boolean,
  blocked_senders jsonb
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  account_id uuid;
BEGIN
  IF subject IS NULL OR subject !~ '^local-preview:[^@[:space:]]+@[^@[:space:]]+$'
    OR char_length(subject) > 268
    OR (
      images_mode IS NULL AND tracking IS NULL AND block_trackers IS NULL
      AND mail_notifications IS NULL AND notification_scope IS NULL
      AND notification_preview IS NULL AND notification_sound IS NULL
      AND quiet_enabled IS NULL AND quiet_start IS NULL AND quiet_end IS NULL
      AND browser_notifications IS NULL AND send_account IS NULL
      AND reply_mode IS NULL AND undo_seconds IS NULL AND auto_archive IS NULL
      AND blocked_senders_patch IS NULL
    )
    OR (images_mode IS NOT NULL AND images_mode NOT IN ('manual', 'always', 'never'))
    OR (notification_scope IS NOT NULL AND (char_length(notification_scope) = 0 OR char_length(notification_scope) > 128))
    OR (quiet_start IS NOT NULL AND quiet_start !~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$')
    OR (quiet_end IS NOT NULL AND quiet_end !~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$')
    OR (send_account IS NOT NULL AND (char_length(send_account) = 0 OR char_length(send_account) > 128))
    OR (reply_mode IS NOT NULL AND reply_mode NOT IN ('reply', 'replyAll'))
    OR (undo_seconds IS NOT NULL AND undo_seconds NOT IN (0, 3, 5, 10))
    OR (blocked_senders_patch IS NOT NULL AND (jsonb_typeof(blocked_senders_patch) <> 'array' OR jsonb_array_length(blocked_senders_patch) > 500))
  THEN
    RAISE EXCEPTION 'Invalid account mail preferences';
  END IF;

  INSERT INTO facai.users AS u (auth_subject, display_name)
  VALUES (subject, substr(subject, 15))
  ON CONFLICT (auth_subject) DO UPDATE SET auth_subject = EXCLUDED.auth_subject
  RETURNING u.id INTO account_id;

  RETURN QUERY
    INSERT INTO facai.account_mail_preferences AS p (
      user_id,
      remote_images_enabled,
      remote_images_mode,
      open_tracking_enabled,
      block_trackers_enabled,
      mail_notifications_enabled,
      mail_notification_scope,
      mail_notification_preview,
      mail_notification_sound,
      quiet_hours_enabled,
      quiet_hours_start,
      quiet_hours_end,
      browser_notifications_enabled,
      default_send_account,
      default_reply_mode,
      undo_send_seconds,
      auto_archive_on_send,
      blocked_senders
    )
    VALUES (
      account_id,
      coalesce(images_mode = 'always', false),
      coalesce(images_mode, 'manual'),
      coalesce(tracking, false),
      coalesce(block_trackers, true),
      coalesce(mail_notifications, true),
      coalesce(notification_scope, 'all'),
      coalesce(notification_preview, true),
      coalesce(notification_sound, false),
      coalesce(quiet_enabled, false),
      coalesce(quiet_start, '22:00'),
      coalesce(quiet_end, '08:00'),
      coalesce(browser_notifications, false),
      coalesce(send_account, 'primary'),
      coalesce(reply_mode, 'reply'),
      coalesce(undo_seconds, 5),
      coalesce(auto_archive, true),
      coalesce(blocked_senders_patch, '[]'::jsonb)
    )
    ON CONFLICT (user_id) DO UPDATE SET
      remote_images_mode = coalesce(images_mode, p.remote_images_mode),
      remote_images_enabled = CASE
        WHEN images_mode IS NOT NULL THEN images_mode = 'always'
        ELSE p.remote_images_enabled
      END,
      open_tracking_enabled = coalesce(tracking, p.open_tracking_enabled),
      block_trackers_enabled = coalesce(block_trackers, p.block_trackers_enabled),
      mail_notifications_enabled = coalesce(mail_notifications, p.mail_notifications_enabled),
      mail_notification_scope = coalesce(notification_scope, p.mail_notification_scope),
      mail_notification_preview = coalesce(notification_preview, p.mail_notification_preview),
      mail_notification_sound = coalesce(notification_sound, p.mail_notification_sound),
      quiet_hours_enabled = coalesce(quiet_enabled, p.quiet_hours_enabled),
      quiet_hours_start = coalesce(quiet_start, p.quiet_hours_start),
      quiet_hours_end = coalesce(quiet_end, p.quiet_hours_end),
      browser_notifications_enabled = coalesce(browser_notifications, p.browser_notifications_enabled),
      default_send_account = coalesce(send_account, p.default_send_account),
      default_reply_mode = coalesce(reply_mode, p.default_reply_mode),
      undo_send_seconds = coalesce(undo_seconds, p.undo_send_seconds),
      auto_archive_on_send = coalesce(auto_archive, p.auto_archive_on_send),
      blocked_senders = coalesce(blocked_senders_patch, p.blocked_senders)
    RETURNING
      p.remote_images_enabled,
      p.remote_images_mode,
      p.open_tracking_enabled,
      p.block_trackers_enabled,
      p.mail_notifications_enabled,
      p.mail_notification_scope,
      p.mail_notification_preview,
      p.mail_notification_sound,
      p.quiet_hours_enabled,
      p.quiet_hours_start,
      p.quiet_hours_end,
      p.browser_notifications_enabled,
      p.default_send_account,
      p.default_reply_mode,
      p.undo_send_seconds,
      p.auto_archive_on_send,
      p.blocked_senders;
END;
$fn$;

REVOKE ALL ON FUNCTION facai.read_local_account_mail_preferences_v6(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.update_local_account_mail_preferences_v6(text,text,boolean,boolean,boolean,text,boolean,boolean,boolean,text,text,boolean,text,text,integer,boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_local_account_mail_preferences_v6(text) TO getrich_mail_app;
GRANT EXECUTE ON FUNCTION facai.update_local_account_mail_preferences_v6(text,text,boolean,boolean,boolean,text,boolean,boolean,boolean,text,text,boolean,text,text,integer,boolean,jsonb) TO getrich_mail_app;
