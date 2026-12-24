-- Scoped SECURITY DEFINER helpers for mail thread resolution, thread route lookup,
-- and notification previews under least-privilege getrich_mail_app role, plus
-- explicit blocking of any legacy pending/running Nylas mail_send jobs.

CREATE OR REPLACE FUNCTION facai.resolve_local_mail_thread(
  app_id text,
  region text,
  thread_ref uuid
)
RETURNS TABLE (grant_ref text, external_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.grant_id, t.external_id
  FROM facai.mail_threads t
  JOIN facai.mail_accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
  JOIN facai.workspaces w ON w.id = t.workspace_id
  WHERE t.id = thread_ref
    AND w.slug = 'studio'
    AND a.connector IN ('gmail', 'nylas')
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
    AND a.provider_application_id = app_id
    AND a.provider_region = region
$fn$;

CREATE OR REPLACE FUNCTION facai.read_local_mail_thread_route(
  app_id text,
  region text,
  thread_ref uuid
)
RETURNS TABLE (grant_ref text, subject text, unread boolean, starred boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT
    a.grant_id,
    t.subject,
    coalesce((
      SELECT bool_or(m.unread)
      FROM facai.mail_messages m
      WHERE m.workspace_id = t.workspace_id
        AND m.account_id = t.account_id
        AND m.thread_id = t.id
        AND m.deleted_at IS NULL
    ), false) AS unread,
    coalesce((
      SELECT bool_or(m.starred)
      FROM facai.mail_messages m
      WHERE m.workspace_id = t.workspace_id
        AND m.account_id = t.account_id
        AND m.thread_id = t.id
        AND m.deleted_at IS NULL
    ), false) AS starred
  FROM facai.mail_threads t
  JOIN facai.mail_accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
  JOIN facai.workspaces w ON w.id = t.workspace_id
  WHERE t.id = thread_ref
    AND w.slug = 'studio'
    AND a.connector IN ('gmail', 'nylas')
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
    AND a.provider_application_id = app_id
    AND a.provider_region = region
$fn$;

CREATE OR REPLACE FUNCTION facai.read_local_mail_notification_preview(
  app_id text,
  region text,
  grant_ref text
)
RETURNS TABLE (external_id text, subject text, snippet text, ts bigint, sender jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT
    t.external_id,
    coalesce(t.subject, ''),
    m.snippet,
    extract(epoch from t.last_activity_at)::bigint,
    m.sender
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_threads t ON (t.workspace_id, t.account_id) = (a.workspace_id, a.account_id)
  JOIN LATERAL (
    SELECT mm.id, mm.snippet, mm.sender
    FROM facai.mail_messages mm
    WHERE mm.workspace_id = t.workspace_id
      AND mm.account_id = t.account_id
      AND mm.thread_id = t.id
      AND mm.deleted_at IS NULL
      AND mm.unread = true
    ORDER BY mm.message_at DESC
    LIMIT 1
  ) m ON true
  WHERE NOT EXISTS (
    SELECT 1
    FROM facai.mail_message_folders mf
    JOIN facai.mail_folders f
      ON (f.workspace_id, f.account_id, f.id) = (mf.workspace_id, mf.account_id, mf.folder_id)
    WHERE mf.workspace_id = t.workspace_id
      AND mf.account_id = t.account_id
      AND mf.message_id = m.id
      AND upper(f.external_id) IN ('TRASH', 'SPAM', 'JUNK')
  )
  ORDER BY t.last_activity_at DESC
  LIMIT 5
$fn$;

REVOKE ALL ON FUNCTION
  facai.resolve_local_mail_thread(text, text, uuid),
  facai.read_local_mail_thread_route(text, text, uuid),
  facai.read_local_mail_notification_preview(text, text, text)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  facai.resolve_local_mail_thread(text, text, uuid),
  facai.read_local_mail_thread_route(text, text, uuid),
  facai.read_local_mail_notification_preview(text, text, text)
TO getrich_mail_app;

-- Explicitly block any legacy Nylas mail_send / mail_send_followup jobs still in
-- pending or running state so they are never re-dispatched after migration.
UPDATE facai.background_jobs
SET status = 'blocked',
    lease_token = NULL,
    lease_until = NULL,
    payload = coalesce(payload, '{}'::jsonb) || '{"blocked_reason":"nylas_migrated_blocked"}'::jsonb,
    updated_at = clock_timestamp()
WHERE queue = 'mail_send'
  AND status IN ('pending', 'running')
  AND coalesce(payload->>'provider', 'nylas') <> 'gmail'
  AND (payload ? 'account_id' OR payload ? 'app_id' OR payload->>'provider' = 'nylas');
