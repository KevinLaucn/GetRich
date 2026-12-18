-- 0043_tasks_center.sql
-- Formal business tasks, links, activities, reminders, and unified task notification support.

CREATE TABLE IF NOT EXISTS facai.tasks (
  workspace_id uuid NOT NULL REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_subject text NOT NULL CHECK (btrim(account_subject) <> ''),
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  assignee text,
  title text NOT NULL CHECK (btrim(title) <> '' AND char_length(title) <= 240),
  description text,
  status text NOT NULL DEFAULT 'not_started'
    CHECK (status IN ('not_started', 'in_progress', 'waiting', 'completed', 'cancelled')),
  priority text NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  action_type text NOT NULL DEFAULT 'internal'
    CHECK (action_type IN ('reply_mail', 'continue_chat', 'check_order', 'internal')),
  origin_type text NOT NULL DEFAULT 'manual'
    CHECK (origin_type IN ('manual', 'mail', 'chat', 'customer', 'order', 'routine')),
  customer_label text,
  order_ref text,
  due_at timestamptz,
  due_has_time boolean NOT NULL DEFAULT false,
  completed_at timestamptz,
  cancelled_at timestamptz,
  idempotency_key text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  CHECK (status <> 'completed' OR completed_at IS NOT NULL),
  CHECK (status <> 'cancelled' OR cancelled_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS tasks_idempotency_uidx
  ON facai.tasks(workspace_id, account_subject, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS tasks_workspace_status_idx
  ON facai.tasks(workspace_id, account_subject, status, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS tasks_workspace_assignee_idx
  ON facai.tasks(workspace_id, account_subject, assignee);

CREATE INDEX IF NOT EXISTS tasks_workspace_due_idx
  ON facai.tasks(workspace_id, account_subject, due_at)
  WHERE status IN ('not_started', 'in_progress', 'waiting');

CREATE TABLE IF NOT EXISTS facai.task_links (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL,
  entity_type text NOT NULL
    CHECK (entity_type IN ('customer', 'contact', 'mail_thread', 'mail_message', 'chat_conversation', 'order')),
  entity_ref text NOT NULL CHECK (btrim(entity_ref) <> ''),
  source_account_ref text NOT NULL DEFAULT '',
  label text,
  subtitle text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, task_id) REFERENCES facai.tasks ON DELETE CASCADE,
  UNIQUE (workspace_id, task_id, entity_type, source_account_ref, entity_ref)
);

CREATE INDEX IF NOT EXISTS task_links_entity_lookup_idx
  ON facai.task_links(workspace_id, entity_type, entity_ref, source_account_ref);

CREATE TABLE IF NOT EXISTS facai.task_activities (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL,
  actor_subject text NOT NULL,
  activity_type text NOT NULL CHECK (
    activity_type IN (
      'task_created',
      'task_updated',
      'status_changed',
      'assignee_changed',
      'due_changed',
      'priority_changed',
      'linked',
      'unlinked',
      'note_added',
      'completed',
      'reopened',
      'cancelled',
      'reminder_changed',
      'reply_sent'
    )
  ),
  summary text NOT NULL CHECK (btrim(summary) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, task_id) REFERENCES facai.tasks ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS task_activities_task_time_idx
  ON facai.task_activities(workspace_id, task_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS facai.task_reminders (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL,
  recipient_subject text NOT NULL CHECK (btrim(recipient_subject) <> ''),
  preset text NOT NULL DEFAULT 'custom'
    CHECK (preset IN ('at_due', 'before_10m', 'before_30m', 'before_1h', 'before_1d', 'custom')),
  remind_at timestamptz NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  status text NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'triggered', 'cancelled')),
  background_job_id uuid,
  triggered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, task_id),
  FOREIGN KEY (workspace_id, task_id) REFERENCES facai.tasks ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS task_reminders_due_idx
  ON facai.task_reminders(status, remind_at)
  WHERE status = 'scheduled';

-- Extend notification_events.target_type to allow task_detail.
DO $$
DECLARE
  con_name text;
BEGIN
  SELECT c.conname INTO con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'facai'
    AND t.relname = 'notification_events'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%target_type%';
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE facai.notification_events DROP CONSTRAINT %I', con_name);
  END IF;
END $$;

ALTER TABLE facai.notification_events
  ADD CONSTRAINT notification_events_target_type_check
  CHECK (target_type IN ('mail_thread', 'chat_conversation', 'chat_inbox', 'task_detail'));

-- Independent task reminder notification preference.
ALTER TABLE facai.account_mail_preferences
  ADD COLUMN IF NOT EXISTS task_notifications_enabled boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION facai.read_local_account_mail_preferences_v8(subject text)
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
  chat_notifications_enabled boolean,
  task_notifications_enabled boolean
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
    coalesce(p.chat_notifications_enabled, true),
    coalesce(p.task_notifications_enabled, true)
  FROM (VALUES (subject)) s(auth_subject)
  LEFT JOIN facai.users u USING (auth_subject)
  LEFT JOIN facai.account_mail_preferences p ON p.user_id = u.id
$fn$;

CREATE OR REPLACE FUNCTION facai.update_local_account_mail_preferences_v8(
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
  chat_notifications boolean,
  task_notifications boolean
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
  chat_notifications_enabled boolean,
  task_notifications_enabled boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  uid uuid;
BEGIN
  INSERT INTO facai.users(auth_subject, display_name)
  VALUES (subject, coalesce(nullif(split_part(subject, '@', 1), ''), '管理员'))
  ON CONFLICT (auth_subject) DO NOTHING;

  SELECT id INTO uid FROM facai.users WHERE auth_subject = subject;

  INSERT INTO facai.account_mail_preferences (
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
    chat_notifications_enabled,
    task_notifications_enabled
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
    coalesce(chat_notifications, true),
    coalesce(task_notifications, true)
  )
  ON CONFLICT (user_id) DO UPDATE SET
    remote_images_enabled = CASE WHEN images_mode IS NULL THEN facai.account_mail_preferences.remote_images_enabled ELSE images_mode = 'always' END,
    remote_images_mode = coalesce(images_mode, facai.account_mail_preferences.remote_images_mode),
    open_tracking_enabled = coalesce(tracking, facai.account_mail_preferences.open_tracking_enabled),
    block_trackers_enabled = coalesce(block_trackers, facai.account_mail_preferences.block_trackers_enabled),
    mail_notifications_enabled = coalesce(mail_notifications, facai.account_mail_preferences.mail_notifications_enabled),
    mail_notification_scope = coalesce(notification_scope, facai.account_mail_preferences.mail_notification_scope),
    mail_notification_preview = coalesce(notification_preview, facai.account_mail_preferences.mail_notification_preview),
    mail_notification_sound = coalesce(notification_sound, facai.account_mail_preferences.mail_notification_sound),
    quiet_hours_enabled = coalesce(quiet_enabled, facai.account_mail_preferences.quiet_hours_enabled),
    quiet_hours_start = coalesce(quiet_start, facai.account_mail_preferences.quiet_hours_start),
    quiet_hours_end = coalesce(quiet_end, facai.account_mail_preferences.quiet_hours_end),
    browser_notifications_enabled = coalesce(browser_notifications, facai.account_mail_preferences.browser_notifications_enabled),
    default_send_account = coalesce(send_account, facai.account_mail_preferences.default_send_account),
    default_reply_mode = coalesce(reply_mode, facai.account_mail_preferences.default_reply_mode),
    undo_send_seconds = coalesce(undo_seconds, facai.account_mail_preferences.undo_send_seconds),
    auto_archive_on_send = coalesce(auto_archive, facai.account_mail_preferences.auto_archive_on_send),
    blocked_senders = coalesce(blocked_senders_patch, facai.account_mail_preferences.blocked_senders),
    chat_notifications_enabled = coalesce(chat_notifications, facai.account_mail_preferences.chat_notifications_enabled),
    task_notifications_enabled = coalesce(task_notifications, facai.account_mail_preferences.task_notifications_enabled);

  RETURN QUERY SELECT * FROM facai.read_local_account_mail_preferences_v8(subject);
END;
$fn$;

CREATE OR REPLACE FUNCTION facai.list_notification_targets_v2(p_subject text)
RETURNS TABLE (
  device_id uuid,
  encrypted_subscription text,
  time_zone text,
  browser_notifications_enabled boolean,
  mail_notifications_enabled boolean,
  chat_notifications_enabled boolean,
  task_notifications_enabled boolean,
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
    coalesce(p.task_notifications_enabled, true),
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

CREATE OR REPLACE FUNCTION facai.resolve_task_workspace_id(p_subject text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = facai, pg_temp
AS $fn$
DECLARE
  ws_id uuid;
BEGIN
  SELECT m.workspace_id INTO ws_id
  FROM facai.workspace_members m
  JOIN facai.users u ON u.id = m.user_id
  WHERE u.auth_subject = p_subject
  ORDER BY m.workspace_id ASC
  LIMIT 1;

  IF ws_id IS NOT NULL THEN
    RETURN ws_id;
  END IF;

  SELECT id INTO ws_id
  FROM facai.workspaces
  ORDER BY created_at ASC
  LIMIT 1;

  IF ws_id IS NOT NULL THEN
    RETURN ws_id;
  END IF;

  INSERT INTO facai.workspaces (id, slug, name)
  VALUES ('00000000-0000-0000-0000-000000000000'::uuid, 'default', 'Default Workspace')
  ON CONFLICT (slug) DO UPDATE SET name = facai.workspaces.name
  RETURNING id INTO ws_id;

  RETURN ws_id;
END
$fn$;

REVOKE ALL ON FUNCTION facai.read_local_account_mail_preferences_v8(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.update_local_account_mail_preferences_v8(text,text,boolean,boolean,boolean,text,boolean,boolean,boolean,text,text,boolean,text,text,integer,boolean,jsonb,boolean,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.list_notification_targets_v2(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.resolve_task_workspace_id(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION facai.read_local_account_mail_preferences_v8(text) TO getrich_mail_app, getrich_mail_sync;
GRANT EXECUTE ON FUNCTION facai.update_local_account_mail_preferences_v8(text,text,boolean,boolean,boolean,text,boolean,boolean,boolean,text,text,boolean,text,text,integer,boolean,jsonb,boolean,boolean) TO getrich_mail_app;
GRANT EXECUTE ON FUNCTION facai.list_notification_targets_v2(text) TO getrich_mail_app, getrich_mail_sync;
GRANT EXECUTE ON FUNCTION facai.resolve_task_workspace_id(text) TO getrich_mail_app, getrich_mail_sync;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  facai.tasks,
  facai.task_links,
  facai.task_activities,
  facai.task_reminders
  TO getrich_mail_app, getrich_mail_sync;
