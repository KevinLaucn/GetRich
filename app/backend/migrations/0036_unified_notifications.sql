-- Unified notification preferences, durable notification events, and per-device delivery tracking.
ALTER TABLE facai.account_mail_preferences
  ADD COLUMN IF NOT EXISTS chat_notifications_enabled boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION facai.read_local_account_mail_preferences_v7(subject text)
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
  blocked_senders jsonb,
  chat_notifications_enabled boolean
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
    coalesce(p.blocked_senders, '[]'::jsonb),
    coalesce(p.chat_notifications_enabled, true)
  FROM (VALUES (subject)) s(auth_subject)
  LEFT JOIN facai.users u USING (auth_subject)
  LEFT JOIN facai.account_mail_preferences p ON p.user_id = u.id
$fn$;

CREATE OR REPLACE FUNCTION facai.update_local_account_mail_preferences_v7(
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
  blocked_senders_patch jsonb,
  chat_notifications boolean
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
  blocked_senders jsonb,
  chat_notifications_enabled boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  uid uuid;
BEGIN
  IF images_mode IS NOT NULL AND images_mode NOT IN ('manual', 'always', 'never') THEN
    RAISE EXCEPTION 'Invalid remote_images_mode' USING ERRCODE = '22023';
  END IF;
  IF reply_mode IS NOT NULL AND reply_mode NOT IN ('reply', 'replyAll') THEN
    RAISE EXCEPTION 'Invalid default_reply_mode' USING ERRCODE = '22023';
  END IF;
  IF undo_seconds IS NOT NULL AND undo_seconds NOT IN (0, 3, 5, 10) THEN
    RAISE EXCEPTION 'Invalid undo_send_seconds' USING ERRCODE = '22023';
  END IF;
  IF blocked_senders_patch IS NOT NULL AND jsonb_typeof(blocked_senders_patch) <> 'array' THEN
    RAISE EXCEPTION 'Invalid blocked_senders' USING ERRCODE = '22023';
  END IF;

  INSERT INTO facai.users (auth_subject, role)
  VALUES (subject, 'admin')
  ON CONFLICT (auth_subject) DO NOTHING;

  SELECT id INTO uid FROM facai.users WHERE auth_subject = subject;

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
      blocked_senders,
      chat_notifications_enabled
    )
    VALUES (
      uid,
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
      coalesce(blocked_senders_patch, '[]'::jsonb),
      coalesce(chat_notifications, true)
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
      blocked_senders = coalesce(blocked_senders_patch, p.blocked_senders),
      chat_notifications_enabled = coalesce(chat_notifications, p.chat_notifications_enabled)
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
      p.blocked_senders,
      p.chat_notifications_enabled;
END;
$fn$;

REVOKE ALL ON FUNCTION facai.read_local_account_mail_preferences_v7(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.update_local_account_mail_preferences_v7(text,text,boolean,boolean,boolean,text,boolean,boolean,boolean,text,text,boolean,text,text,integer,boolean,jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_local_account_mail_preferences_v7(text) TO getrich_mail_app;
GRANT EXECUTE ON FUNCTION facai.update_local_account_mail_preferences_v7(text,text,boolean,boolean,boolean,text,boolean,boolean,boolean,text,text,boolean,text,text,integer,boolean,jsonb,boolean) TO getrich_mail_app;

-- Unified notification events (only safe metadata + redacted/bounded display fields, never raw bodies or secrets).
CREATE TABLE facai.notification_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('mail_new', 'chat_message', 'task_reminder')),
  workspace_scope text NOT NULL,
  recipient_subject text NOT NULL,
  source_account_id text NOT NULL,
  channel text,
  target_type text NOT NULL CHECK (target_type IN ('mail_thread', 'chat_conversation', 'chat_inbox')),
  target_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  sender_label text,
  title_label text,
  preview_snippet text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX notification_events_created
  ON facai.notification_events (created_at DESC);

CREATE TABLE facai.notification_deliveries (
  event_id uuid NOT NULL REFERENCES facai.notification_events(id) ON DELETE CASCADE,
  device_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'foreground_sent', 'push_sent', 'suppressed', 'failed', 'gone')),
  attempts smallint NOT NULL DEFAULT 0,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, device_id)
);

CREATE INDEX notification_deliveries_updated
  ON facai.notification_deliveries (updated_at DESC);

REVOKE ALL ON facai.notification_events, facai.notification_deliveries FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.notification_events, facai.notification_deliveries TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.list_notification_targets(p_subject text)
RETURNS TABLE (
  device_id uuid,
  encrypted_subscription text,
  time_zone text,
  browser_notifications_enabled boolean,
  mail_notifications_enabled boolean,
  chat_notifications_enabled boolean,
  mail_notification_scope text,
  mail_notification_preview boolean,
  quiet_now boolean
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT
    s.id AS device_id,
    s.encrypted_subscription,
    s.time_zone,
    coalesce(p.browser_notifications_enabled, false),
    coalesce(p.mail_notifications_enabled, true),
    coalesce(p.chat_notifications_enabled, true),
    coalesce(p.mail_notification_scope, 'all'),
    coalesce(p.mail_notification_preview, true),
    CASE
      WHEN NOT coalesce(p.quiet_hours_enabled, false)
           OR coalesce(p.quiet_hours_start, '22:00') = coalesce(p.quiet_hours_end, '08:00')
        THEN false
      WHEN z.name IS NULL THEN true
      WHEN coalesce(p.quiet_hours_start, '22:00') < coalesce(p.quiet_hours_end, '08:00')
        THEN t.local_time >= coalesce(p.quiet_hours_start, '22:00')
         AND t.local_time < coalesce(p.quiet_hours_end, '08:00')
      ELSE t.local_time >= coalesce(p.quiet_hours_start, '22:00')
        OR t.local_time < coalesce(p.quiet_hours_end, '08:00')
    END AS quiet_now
  FROM facai.users u
  JOIN facai.mail_push_subscriptions s ON s.user_id = u.id
  LEFT JOIN facai.account_mail_preferences p ON p.user_id = u.id
  LEFT JOIN LATERAL (
    SELECT name FROM pg_catalog.pg_timezone_names
    WHERE lower(name) = lower(s.time_zone) LIMIT 1
  ) z ON coalesce(p.quiet_hours_enabled, false)
     AND coalesce(p.quiet_hours_start, '22:00') <> coalesce(p.quiet_hours_end, '08:00')
  CROSS JOIN LATERAL (
    SELECT to_char(now() AT TIME ZONE z.name, 'HH24:MI') AS local_time
  ) t
  WHERE u.auth_subject = p_subject
$fn$;

CREATE OR REPLACE FUNCTION facai.remove_notification_device(p_device uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  DELETE FROM facai.mail_push_subscriptions WHERE id = p_device
$fn$;

REVOKE ALL ON FUNCTION facai.list_notification_targets(text), facai.remove_notification_device(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.list_notification_targets(text), facai.remove_notification_device(uuid) TO getrich_mail_app, getrich_mail_sync;
