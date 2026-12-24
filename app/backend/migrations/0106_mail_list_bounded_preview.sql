-- Macro #14915: fence per-thread/per-message detail probes; aggregate narrow keys once.
-- Preserve the published list visibility, order, count and cursor contract from 0073.
-- Only the single latest preview row per conversation loads its sender/recipients/subject/snippet.
CREATE OR REPLACE FUNCTION facai.list_local_mail_conversations(
  app_id text,
  region text,
  grant_ref text,
  tab text,
  search_text text,
  before_at timestamptz,
  before_id uuid
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_term text := nullif(btrim(coalesce(search_text, '')), '');
  v_result jsonb;
BEGIN
  IF v_term IS NULL AND tab IN ('all', 'inbox', 'unread', 'starred', 'sent', 'junk', 'trash') THEN
    WITH scope AS MATERIALIZED (
      SELECT a.workspace_id, a.account_id, n.provider,
             lower(n.provider) IN ('google', 'gmail') AS is_gmail
      FROM facai.local_tracking_account(app_id, region, grant_ref) a
      JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
      LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
        AND s.sync_scope = 'nylas-archive-v1'
      WHERE (
        s.last_success_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )
      )
    ),
    label AS (
      SELECT CASE WHEN tab = 'unread' THEN 'inbox' ELSE tab END AS role
    ),
    folders AS MATERIALIZED (
      SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
      CROSS JOIN label
      WHERE ('\' || label.role) = ANY(f.attributes)
        OR (s.is_gmail AND f.external_id = CASE label.role
          WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
    ),
    excluded_folders AS MATERIALIZED (
      SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
      WHERE tab NOT IN ('junk', 'trash')
        AND (
          '\junk' = ANY(f.attributes) OR '\trash' = ANY(f.attributes)
          OR (s.is_gmail AND f.external_id IN ('SPAM', 'TRASH'))
        )
    ),
    ready AS MATERIALIZED (
      SELECT * FROM scope WHERE tab IN ('all', 'starred') OR EXISTS (SELECT 1 FROM folders)
    ),
    scoped_keys AS (
      SELECT
        m.workspace_id,
        m.account_id,
        m.id,
        m.thread_id,
        coalesce(ct.conversation_id, m.thread_id) AS logical_id,
        ct.conversation_id,
        m.message_at,
        m.unread,
        m.starred,
        (
          tab IN ('all', 'starred')
          OR EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        ) AS in_view
      FROM ready r
      JOIN facai.mail_messages m USING (workspace_id, account_id)
      LEFT JOIN facai.mail_conversation_threads ct
        ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
        AND ct.unlinked_at IS NULL
      WHERE m.deleted_at IS NULL
        AND (
          tab IN ('junk', 'trash')
          OR NOT EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN excluded_folders ef ON ef.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        )
    ),
    filtered_keys AS (
      SELECT * FROM scoped_keys
      WHERE tab NOT IN ('junk', 'trash') OR in_view
    ),
    grouped AS (
      SELECT
        workspace_id,
        account_id,
        logical_id,
        max(conversation_id::text)::uuid AS conversation_id,
        max(coalesce(message_at, 'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
        count(*) AS count,
        count(DISTINCT thread_id) AS provider_thread_count,
        bool_or(unread) FILTER (WHERE in_view) AS unread,
        bool_or(starred) AS starred
      FROM filtered_keys
      GROUP BY workspace_id, account_id, logical_id
      HAVING bool_or(in_view)
        AND (tab <> 'starred' OR bool_or(starred))
        AND (tab <> 'unread' OR bool_or(unread) FILTER (WHERE in_view))
    ),
    page AS MATERIALIZED (
      SELECT * FROM grouped
      WHERE before_id IS NULL OR (sort_at, logical_id) < (before_at, before_id)
      ORDER BY sort_at DESC, logical_id DESC
      LIMIT 51
    ),
    page_threads AS MATERIALIZED (
      SELECT
        p.workspace_id,
        p.account_id,
        p.logical_id,
        coalesce(ct.thread_id, p.logical_id) AS thread_id
      FROM page p
      LEFT JOIN facai.mail_conversation_threads ct
        ON p.conversation_id IS NOT NULL
        AND (ct.workspace_id, ct.account_id, ct.conversation_id) = (p.workspace_id, p.account_id, p.conversation_id)
        AND ct.unlinked_at IS NULL
    ),
    page_messages AS MATERIALIZED (
      SELECT
        pt.logical_id,
        m.workspace_id,
        m.account_id,
        m.id,
        m.thread_id,
        m.message_at,
        (
          tab IN ('all', 'starred')
          OR EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        ) AS in_view
      FROM page_threads pt
      CROSS JOIN LATERAL (
        SELECT src.workspace_id, src.account_id, src.id, src.thread_id, src.message_at
        FROM facai.mail_messages src
        WHERE (src.workspace_id, src.account_id, src.thread_id) =
          (pt.workspace_id, pt.account_id, pt.thread_id) AND src.deleted_at IS NULL
        OFFSET 0
      ) m
      WHERE (
          tab IN ('junk', 'trash')
          OR NOT EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN excluded_folders ef ON ef.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        )
    ),
    page_latest AS MATERIALIZED (
      SELECT DISTINCT ON (workspace_id, account_id, logical_id) workspace_id, account_id, logical_id, id
      FROM page_messages WHERE in_view
      ORDER BY workspace_id, account_id, logical_id, message_at DESC NULLS LAST, id DESC
    ),
    page_attachment_flags AS MATERIALIZED (
      SELECT DISTINCT pm.workspace_id, pm.account_id, pm.logical_id
      FROM page_messages pm
      CROSS JOIN LATERAL (
        SELECT 1 FROM facai.mail_attachments x
        WHERE (x.workspace_id, x.message_id) = (pm.workspace_id, pm.id)
          AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id)
        LIMIT 1
      ) present
      WHERE tab NOT IN ('junk', 'trash') OR pm.in_view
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
        'hasAttachments', flags.logical_id IS NOT NULL
      ) ORDER BY p.sort_at DESC, p.logical_id DESC)
      FROM page p
      JOIN page_latest latest USING (workspace_id, account_id, logical_id)
      JOIN facai.mail_messages m
        ON (m.workspace_id, m.account_id, m.id) = (latest.workspace_id, latest.account_id, latest.id)
      LEFT JOIN page_attachment_flags flags
        ON (flags.workspace_id, flags.account_id, flags.logical_id) = (p.workspace_id, p.account_id, p.logical_id)
      JOIN facai.mail_threads t
        ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
      LEFT JOIN facai.mail_conversations conv
        ON (conv.workspace_id, conv.account_id, conv.id) = (m.workspace_id, m.account_id, p.conversation_id)
    ), '[]'::jsonb) END INTO v_result;
    RETURN v_result;
  END IF;

  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, n.provider,
           lower(n.provider) IN ('google', 'gmail') AS is_gmail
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
      OR (s.is_gmail AND f.external_id = CASE label.role
        WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
  ),
  excluded_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab NOT IN ('junk', 'trash')
      AND (
        '\junk' = ANY(f.attributes) OR '\trash' = ANY(f.attributes)
        OR (s.is_gmail AND f.external_id IN ('SPAM', 'TRASH'))
      )
  ),
  inbox_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE (tab IN ('important', 'other') OR (tab = 'archive' AND s.is_gmail))
      AND ('\inbox' = ANY(f.attributes) OR (s.is_gmail AND f.external_id = 'INBOX'))
  ),
  important_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab IN ('important', 'other') AND s.is_gmail AND f.external_id = 'IMPORTANT'
  ),
  gmail_archive_exclusions AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab = 'archive' AND s.is_gmail
      AND f.external_id IN ('INBOX', 'SENT', 'DRAFT', 'DRAFTS', 'SPAM', 'TRASH')
  ),
  ready AS MATERIALIZED (
    SELECT * FROM scope WHERE tab IN ('important', 'other', 'all', 'starred')
      OR (tab = 'archive' AND is_gmail)
      OR EXISTS (SELECT 1 FROM folders)
  ),
  scoped_keys AS (
    SELECT
      m.workspace_id,
      m.account_id,
      m.id,
      m.thread_id,
      coalesce(ct.conversation_id, m.thread_id) AS logical_id,
      ct.conversation_id,
      m.message_at,
      m.unread,
      m.starred,
      CASE WHEN tab = 'archive' AND r.is_gmail THEN
        NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN gmail_archive_exclusions f ON f.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      WHEN tab IN ('important', 'other') THEN EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN inbox_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      )
      ELSE tab IN ('all', 'starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ) END AS in_view,
      (tab = 'archive' AND r.is_gmail AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN inbox_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      )) AS gmail_inbox,
      (tab IN ('important', 'other') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN important_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      )) AS important,
      CASE WHEN v_term IS NULL THEN true ELSE (
        coalesce(m.subject, '') ILIKE ('%' || v_term || '%')
        OR coalesce(m.snippet, '') ILIKE ('%' || v_term || '%')
        OR EXISTS (
          SELECT 1 FROM facai.mail_message_participants p
          WHERE (p.workspace_id, p.account_id, p.message_id) = (m.workspace_id, m.account_id, m.id)
            AND (p.normalized_address ILIKE ('%' || lower(v_term) || '%') OR coalesce(p.display_name, '') ILIKE ('%' || v_term || '%'))
        )
      ) END AS matches_search
    FROM ready r
    JOIN facai.mail_messages m USING (workspace_id, account_id)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
      AND ct.unlinked_at IS NULL
    WHERE m.deleted_at IS NULL
      AND (
        tab IN ('junk', 'trash')
        OR NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN excluded_folders ef ON ef.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      )
  ),
  filtered_keys AS (
    SELECT * FROM scoped_keys
    WHERE tab NOT IN ('junk', 'trash') OR in_view
  ),
  grouped AS (
    SELECT
      workspace_id,
      account_id,
      logical_id,
      max(conversation_id::text)::uuid AS conversation_id,
      max(coalesce(message_at, 'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
      count(*) AS count,
      count(DISTINCT thread_id) AS provider_thread_count,
      bool_or(unread) FILTER (WHERE in_view) AS unread,
      bool_or(starred) AS starred
    FROM filtered_keys
    GROUP BY workspace_id, account_id, logical_id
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
  ),
  page_threads AS MATERIALIZED (
    SELECT
      p.workspace_id,
      p.account_id,
      p.logical_id,
      coalesce(ct.thread_id, p.logical_id) AS thread_id
    FROM page p
    LEFT JOIN facai.mail_conversation_threads ct
      ON p.conversation_id IS NOT NULL
      AND (ct.workspace_id, ct.account_id, ct.conversation_id) = (p.workspace_id, p.account_id, p.conversation_id)
      AND ct.unlinked_at IS NULL
  ),
  page_messages AS MATERIALIZED (
    SELECT
      pt.logical_id,
      m.workspace_id,
      m.account_id,
      m.id,
      m.thread_id,
      m.message_at,
      CASE WHEN tab = 'archive' AND r.is_gmail THEN
        NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN gmail_archive_exclusions f ON f.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      WHEN tab IN ('important', 'other') THEN EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN inbox_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      )
      ELSE tab IN ('all', 'starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ) END AS in_view
    FROM page_threads pt
    JOIN ready r ON (r.workspace_id, r.account_id) = (pt.workspace_id, pt.account_id)
    CROSS JOIN LATERAL (
      SELECT src.workspace_id, src.account_id, src.id, src.thread_id, src.message_at
      FROM facai.mail_messages src
      WHERE (src.workspace_id, src.account_id, src.thread_id) =
        (pt.workspace_id, pt.account_id, pt.thread_id) AND src.deleted_at IS NULL
      OFFSET 0
    ) m
    WHERE (
        tab IN ('junk', 'trash')
        OR NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN excluded_folders ef ON ef.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      )
  ),
  page_latest AS MATERIALIZED (
    SELECT DISTINCT ON (workspace_id, account_id, logical_id) workspace_id, account_id, logical_id, id
    FROM page_messages WHERE in_view
    ORDER BY workspace_id, account_id, logical_id, message_at DESC NULLS LAST, id DESC
  ),
  page_attachment_flags AS MATERIALIZED (
    SELECT DISTINCT pm.workspace_id, pm.account_id, pm.logical_id
    FROM page_messages pm
    CROSS JOIN LATERAL (
      SELECT 1 FROM facai.mail_attachments x
      WHERE (x.workspace_id, x.message_id) = (pm.workspace_id, pm.id)
        AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id)
      LIMIT 1
    ) present
    WHERE tab NOT IN ('junk', 'trash') OR pm.in_view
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
      'hasAttachments', flags.logical_id IS NOT NULL
    ) ORDER BY p.sort_at DESC, p.logical_id DESC)
    FROM page p
    JOIN page_latest latest USING (workspace_id, account_id, logical_id)
    JOIN facai.mail_messages m
      ON (m.workspace_id, m.account_id, m.id) = (latest.workspace_id, latest.account_id, latest.id)
    LEFT JOIN page_attachment_flags flags
      ON (flags.workspace_id, flags.account_id, flags.logical_id) = (p.workspace_id, p.account_id, p.logical_id)
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id, conv.account_id, conv.id) = (m.workspace_id, m.account_id, p.conversation_id)
  ), '[]'::jsonb) END INTO v_result;
  RETURN v_result;
END;
$fn$;
