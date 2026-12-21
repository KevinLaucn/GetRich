-- Shared message-level roles for sidebar badges and logical conversation views.
-- A provider's thread labels are unions: a trashed or important sibling cannot
-- classify a different message. Internal helper; exposed only via scoped readers.
CREATE FUNCTION facai.local_mail_sidebar_message_flags(
  ws uuid, mailbox uuid, gmail boolean
)
RETURNS TABLE (message_id uuid, is_inbox boolean, is_important boolean, is_junk boolean, is_trash boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT l.message_id,
    bool_or('\inbox' = ANY(f.attributes) OR (coalesce(gmail, false) AND f.external_id = 'INBOX')),
    bool_or(coalesce(gmail, false) AND f.external_id = 'IMPORTANT'),
    bool_or('\junk' = ANY(f.attributes) OR (coalesce(gmail, false) AND f.external_id = 'SPAM')),
    bool_or('\trash' = ANY(f.attributes) OR (coalesce(gmail, false) AND f.external_id = 'TRASH'))
  FROM facai.mail_message_folders l
  JOIN facai.mail_folders f ON (f.workspace_id, f.account_id, f.id) = (l.workspace_id, l.account_id, l.folder_id)
  WHERE (l.workspace_id, l.account_id) = (ws, mailbox)
    AND (f.attributes && ARRAY[E'\\inbox', E'\\junk', E'\\trash']
      OR (coalesce(gmail, false) AND f.external_id IN ('INBOX', 'IMPORTANT', 'SPAM', 'TRASH')))
  GROUP BY l.message_id
$fn$;

REVOKE ALL ON FUNCTION facai.local_mail_sidebar_message_flags(uuid, uuid, boolean) FROM PUBLIC;

-- All Mail includes Spam but not Trash or deleted rows. It is a GetRich view,
-- not Gmail's All Mail label. Other folders retain their isolation rules.
CREATE OR REPLACE FUNCTION facai.list_local_mail_conversations(
  app_id text,
  region text,
  grant_ref text,
  tab text,
  search_text text,
  before_at timestamptz,
  before_id uuid
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, n.provider
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
      AND s.sync_scope = 'nylas-archive-v1'
    WHERE (
      (tab IN ('important', 'other') AND lower(n.provider) IN ('google', 'gmail')
        AND (s.account_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )))
      OR (tab IN ('inbox', 'unread', 'starred', 'sent', 'all', 'archive', 'junk', 'trash')
        AND (s.last_success_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )))
    )
  ),
  label AS (
    SELECT CASE WHEN tab IN ('important', 'other', 'unread') THEN 'inbox' ELSE tab END AS role
  ),
  folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    CROSS JOIN label
    WHERE ('\' || label.role) = ANY(f.attributes)
      OR (lower(s.provider) IN ('google', 'gmail') AND f.external_id = CASE label.role
        WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
  ),
  view_flags AS MATERIALIZED (
    SELECT v.* FROM scope s
    CROSS JOIN LATERAL facai.local_mail_sidebar_message_flags(
      s.workspace_id, s.account_id, lower(s.provider) IN ('google', 'gmail')
    ) v
  ),
  gmail_archive_exclusions AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab = 'archive' AND lower(s.provider) IN ('google', 'gmail')
      AND f.external_id IN ('INBOX', 'SENT', 'DRAFT', 'DRAFTS', 'SPAM', 'TRASH')
  ),
  ready AS (
    SELECT * FROM scope WHERE tab IN ('important', 'other', 'all', 'starred')
      OR (tab = 'archive' AND lower(provider) IN ('google', 'gmail'))
      OR EXISTS (SELECT 1 FROM folders)
  ),
  q AS (
    SELECT nullif(btrim(coalesce(search_text, '')), '') AS term
  ),
  active AS MATERIALIZED (
    SELECT
      m.workspace_id,
      m.account_id,
      m.id,
      m.thread_id,
      coalesce(ct.conversation_id, m.thread_id) AS logical_id,
      ct.conversation_id,
      m.message_at,
      m.sender,
      m.recipients,
      m.subject,
      m.snippet,
      m.unread,
      m.starred,
      coalesce(v.is_trash, false) AS is_trash,
      coalesce(v.is_junk, false) AS is_junk,
      CASE WHEN tab = 'archive' AND lower(r.provider) IN ('google', 'gmail') THEN
        NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN gmail_archive_exclusions f ON f.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      WHEN tab IN ('important', 'other') THEN coalesce(v.is_inbox, false)
      ELSE tab IN ('all', 'starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ) END AS in_view,
      tab = 'archive' AND lower(r.provider) IN ('google', 'gmail') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN facai.mail_folders f
          ON (f.workspace_id, f.account_id, f.id) = (l.workspace_id, l.account_id, l.folder_id)
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          AND (f.external_id = 'INBOX' OR '\inbox' = ANY(f.attributes))
      ) AS gmail_inbox,
      coalesce(v.is_important, false) AS important,
      (SELECT term IS NULL OR (
        coalesce(m.subject, '') ILIKE ('%' || term || '%')
        OR coalesce(m.snippet, '') ILIKE ('%' || term || '%')
        OR EXISTS (
          SELECT 1 FROM facai.mail_message_participants p
          WHERE (p.workspace_id, p.account_id, p.message_id) = (m.workspace_id, m.account_id, m.id)
            AND (p.normalized_address ILIKE ('%' || lower(term) || '%') OR coalesce(p.display_name, '') ILIKE ('%' || term || '%'))
        )
      ) FROM q) AS matches_search
    FROM ready r
    JOIN facai.mail_messages m USING (workspace_id, account_id)
    LEFT JOIN view_flags v ON v.message_id = m.id
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
      AND ct.unlinked_at IS NULL
    WHERE m.deleted_at IS NULL
  ),
  scoped_active AS MATERIALIZED (
    SELECT * FROM active
    WHERE (tab IN ('junk', 'trash') AND in_view)
       OR (tab = 'all' AND NOT is_trash)
       OR (tab NOT IN ('all', 'junk', 'trash') AND NOT is_trash AND NOT is_junk)
  ),
  grouped AS (
    SELECT
      logical_id,
      max(conversation_id::text)::uuid AS conversation_id,
      max(coalesce(message_at, 'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
      count(*) AS count,
      count(DISTINCT thread_id) AS provider_thread_count,
      bool_or(unread) FILTER (WHERE in_view) AS unread,
      bool_or(starred) AS starred
    FROM scoped_active
    GROUP BY logical_id
    HAVING bool_or(in_view)
      AND bool_or(matches_search)
      AND (tab <> 'archive' OR NOT bool_or(gmail_inbox))
      AND (tab <> 'starred' OR bool_or(starred))
      AND (tab <> 'important' OR bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'other' OR NOT bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'unread' OR bool_or(unread) FILTER (WHERE in_view))
  ),
  page AS MATERIALIZED (
    SELECT * FROM grouped
    WHERE before_id IS NULL OR (sort_at, logical_id) < (before_at, before_id)
    ORDER BY sort_at DESC, logical_id DESC
    LIMIT 51
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM ready) THEN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'localId', p.logical_id,
      'conversationId', p.conversation_id,
      'isMerged', (p.conversation_id IS NOT NULL AND p.provider_thread_count > 1),
      'providerThreadCount', p.provider_thread_count,
      'customSubject', conv.custom_subject,
      'providerId', t.external_id,
      'sortAt', p.sort_at,
      'subject', coalesce(conv.custom_subject, m.subject, t.subject),
      'snippet', m.snippet,
      'date', extract(epoch FROM m.message_at)::bigint,
      'participantLists', jsonb_build_array(m.sender, m.recipients->'to', m.recipients->'cc'),
      'count', p.count,
      'unread', coalesce(p.unread, false),
      'starred', coalesce(p.starred, false),
      'hasAttachments', EXISTS (
        SELECT 1 FROM scoped_active a JOIN facai.mail_attachments x
          ON (x.workspace_id, x.message_id) = (a.workspace_id, a.id)
        WHERE a.logical_id = p.logical_id AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id)
      )
    ) ORDER BY p.sort_at DESC, p.logical_id DESC)
    FROM page p
    CROSS JOIN LATERAL (
      SELECT a.workspace_id, a.account_id, a.thread_id, a.message_at, a.sender, a.recipients, a.subject, a.snippet
      FROM scoped_active a
      WHERE a.logical_id = p.logical_id AND a.in_view
      ORDER BY a.message_at DESC NULLS LAST, a.id DESC
      LIMIT 1
    ) m
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id, conv.account_id, conv.id) = (m.workspace_id, m.account_id, p.conversation_id)
  ), '[]'::jsonb) END
$fn$;

-- Count the rows the user can actually page through, without search filters.
-- The result is per mailbox and reflects the materialized archive, including
-- partial sync. Count logical conversations rather than provider threads.
CREATE FUNCTION facai.local_mail_sidebar_counts(app_id text, region text, grant_ref text)
RETURNS TABLE (all_count bigint, important_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT
    CASE WHEN s.last_success_at IS NOT NULL OR c.has_active THEN c.all_count END,
    CASE WHEN coalesce(lower(n.provider) IN ('google','gmail'), false)
      AND (s.account_id IS NOT NULL OR c.has_active) THEN c.important_count END
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
  LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
    AND s.sync_scope = 'nylas-archive-v1'
  CROSS JOIN LATERAL (
    SELECT count(*) > 0 AS has_active,
      count(DISTINCT coalesce(ct.conversation_id, m.thread_id))
        FILTER (WHERE NOT coalesce(v.is_trash, false)) AS all_count,
      count(DISTINCT coalesce(ct.conversation_id, m.thread_id))
        FILTER (WHERE v.is_inbox AND v.is_important AND NOT v.is_junk AND NOT v.is_trash) AS important_count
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
