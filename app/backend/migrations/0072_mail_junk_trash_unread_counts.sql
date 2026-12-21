-- Extend sidebar counts with unread logical conversation counts for Junk (Spam) and Trash
-- so users do not miss unread customer messages routed to Spam or Trash.
DROP FUNCTION IF EXISTS facai.local_mail_sidebar_counts(text, text, text);

CREATE FUNCTION facai.local_mail_sidebar_counts(app_id text, region text, grant_ref text)
RETURNS TABLE (
  all_count bigint,
  important_count bigint,
  junk_unread_count bigint,
  trash_unread_count bigint
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT
    CASE WHEN s.last_success_at IS NOT NULL OR c.has_active THEN c.all_count END,
    CASE WHEN coalesce(lower(n.provider) IN ('google','gmail'), false)
      AND (s.account_id IS NOT NULL OR c.has_active) THEN c.important_count END,
    CASE WHEN s.last_success_at IS NOT NULL OR c.has_active THEN c.junk_unread_count END,
    CASE WHEN s.last_success_at IS NOT NULL OR c.has_active THEN c.trash_unread_count END
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
  LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
    AND s.sync_scope = 'nylas-archive-v1'
  CROSS JOIN LATERAL (
    SELECT count(*) > 0 AS has_active,
      count(DISTINCT coalesce(ct.conversation_id, m.thread_id))
        FILTER (WHERE NOT coalesce(v.is_trash, false) AND NOT coalesce(v.is_junk, false)) AS all_count,
      count(DISTINCT coalesce(ct.conversation_id, m.thread_id))
        FILTER (WHERE v.is_inbox AND v.is_important AND NOT v.is_junk AND NOT v.is_trash) AS important_count,
      count(DISTINCT coalesce(ct.conversation_id, m.thread_id))
        FILTER (WHERE coalesce(v.is_junk, false) AND NOT coalesce(v.is_trash, false) AND m.unread) AS junk_unread_count,
      count(DISTINCT coalesce(ct.conversation_id, m.thread_id))
        FILTER (WHERE coalesce(v.is_trash, false) AND m.unread) AS trash_unread_count
    FROM facai.mail_messages m
    LEFT JOIN facai.local_mail_sidebar_message_flags(
      a.workspace_id, a.account_id, lower(n.provider) IN ('google','gmail')
    ) v ON v.message_id = m.id
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
      AND ct.unlinked_at IS NULL
    WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id)
      AND m.deleted_at IS NULL
  ) c
$fn$;

REVOKE ALL ON FUNCTION facai.local_mail_sidebar_counts(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.local_mail_sidebar_counts(text, text, text) TO getrich_mail_app;
