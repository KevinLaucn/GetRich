CREATE OR REPLACE FUNCTION facai.list_desktop_mail_sync_batch(
  app_id text,
  region text,
  grant_ref text,
  since_at timestamptz,
  updated_after timestamptz,
  cursor_ts timestamptz,
  cursor_id uuid,
  batch_limit integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, n.provider,
           coalesce(c.changed_at + interval '1 microsecond', 'epoch'::timestamptz) AS next_change,
           CASE
             WHEN n.connector = 'gmail' THEN
               (gs.last_full_sync_at IS NOT NULL
                AND gs.bootstrap_page_token IS NULL
                AND gs.sync_status IN ('idle', 'repair_needed'))
             ELSE
               (s.last_success_at IS NOT NULL)
           END AS archive_ready
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id, gs.account_id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
      AND s.sync_scope = 'nylas-archive-v1'
    LEFT JOIN facai.desktop_mail_clock c ON (c.workspace_id,c.account_id)=(a.workspace_id,a.account_id)
  ),
  lim AS (
    SELECT least(greatest(coalesce(batch_limit, 25), 1), 50) AS n
  ),
  -- Separate the first page from continuations so the SQL function's generic
  -- plan uses the full (timestamp, id) index bound. A nullable cursor OR makes
  -- PostgreSQL filter every earlier row again. Only one branch runs per call.
  candidates AS MATERIALIZED (
    SELECT s.workspace_id, s.account_id, s.provider, selected.message_id, selected.scan_ts
    FROM scope s CROSS JOIN LATERAL (
      SELECT m.id AS message_id, coalesce(m.message_at, 'epoch'::timestamptz) AS scan_ts
      FROM facai.mail_messages m
      WHERE updated_after IS NULL
        AND (m.workspace_id,m.account_id) = (s.workspace_id,s.account_id)
        AND m.deleted_at IS NULL
        AND (since_at IS NULL OR m.message_at IS NULL OR m.message_at >= since_at)
        AND cursor_id IS NULL
      ORDER BY coalesce(m.message_at, 'epoch'::timestamptz) DESC, m.id DESC
      LIMIT (SELECT n + 1 FROM lim)
    ) selected
    UNION ALL
    SELECT s.workspace_id, s.account_id, s.provider, selected.message_id, selected.scan_ts
    FROM scope s CROSS JOIN LATERAL (
      SELECT m.id AS message_id, coalesce(m.message_at, 'epoch'::timestamptz) AS scan_ts
      FROM facai.mail_messages m
      WHERE updated_after IS NULL
        AND (m.workspace_id,m.account_id) = (s.workspace_id,s.account_id)
        AND m.deleted_at IS NULL
        AND (since_at IS NULL OR m.message_at IS NULL OR m.message_at >= since_at)
        AND cursor_id IS NOT NULL AND (coalesce(m.message_at, 'epoch'::timestamptz), m.id) < (cursor_ts, cursor_id)
      ORDER BY coalesce(m.message_at, 'epoch'::timestamptz) DESC, m.id DESC
      LIMIT (SELECT n + 1 FROM lim)
    ) selected
    UNION ALL
    SELECT s.workspace_id, s.account_id, s.provider, selected.message_id, selected.scan_ts
    FROM scope s CROSS JOIN LATERAL (
      SELECT m.id AS message_id, m.desktop_changed_at AS scan_ts
      FROM facai.mail_messages m
      WHERE updated_after IS NOT NULL
        AND (m.workspace_id,m.account_id) = (s.workspace_id,s.account_id)
        AND m.desktop_changed_at >= updated_after
        AND cursor_id IS NULL
      ORDER BY m.desktop_changed_at ASC, m.id ASC
      LIMIT (SELECT n + 1 FROM lim)
    ) selected
    UNION ALL
    SELECT s.workspace_id, s.account_id, s.provider, selected.message_id, selected.scan_ts
    FROM scope s CROSS JOIN LATERAL (
      SELECT m.id AS message_id, m.desktop_changed_at AS scan_ts
      FROM facai.mail_messages m
      WHERE updated_after IS NOT NULL
        AND (m.workspace_id,m.account_id) = (s.workspace_id,s.account_id)
        AND m.desktop_changed_at >= updated_after
        AND cursor_id IS NOT NULL AND (m.desktop_changed_at, m.id) > (cursor_ts, cursor_id)
      ORDER BY m.desktop_changed_at ASC, m.id ASC
      LIMIT (SELECT n + 1 FROM lim)
    ) selected
  ),
  page_keys AS MATERIALIZED (
    SELECT * FROM candidates
    ORDER BY
      CASE WHEN updated_after IS NULL THEN scan_ts END DESC NULLS LAST,
      CASE WHEN updated_after IS NULL THEN message_id END DESC,
      CASE WHEN updated_after IS NOT NULL THEN scan_ts END ASC NULLS LAST,
      CASE WHEN updated_after IS NOT NULL THEN message_id END ASC
    LIMIT (SELECT n FROM lim)
  ),
  page AS MATERIALIZED (
    SELECT
      k.workspace_id, k.account_id, k.provider, k.message_id, k.scan_ts,
      m.external_id AS provider_message_id, m.thread_id,
      t.external_id AS provider_thread_id, t.subject AS thread_subject,
      t.last_activity_at AS thread_last_activity_at,
      ct.conversation_id, conv.custom_subject,
      m.message_at, m.subject, m.snippet, m.sender, m.recipients,
      coalesce(m.unread, false) AS unread, coalesce(m.starred, false) AS starred,
      m.deleted_at,m.getrich_archived,m.gmail_label_ids
    FROM page_keys k
    JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.id) = (k.workspace_id,k.account_id,k.message_id)
    JOIN facai.mail_threads t ON (t.workspace_id,t.account_id,t.id) = (m.workspace_id,m.account_id,m.thread_id)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id,ct.account_id,ct.thread_id) = (m.workspace_id,m.account_id,m.thread_id)
      AND ct.unlinked_at IS NULL
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id,conv.account_id,conv.id) = (m.workspace_id,m.account_id,ct.conversation_id)
  ),
  meta AS (
    SELECT
      coalesce((SELECT bool_or(archive_ready) FROM scope), false) AS archive_ready,
      (SELECT count(*) > (SELECT n FROM lim) FROM candidates) AS has_more,
      (SELECT max(next_change) FROM scope) AS server_time
  ),
  last_row AS (
    SELECT
      scan_ts AS next_ts,
      message_id AS next_id
    FROM page_keys
    ORDER BY
      CASE WHEN updated_after IS NULL THEN scan_ts END ASC,
      CASE WHEN updated_after IS NULL THEN message_id END ASC,
      CASE WHEN updated_after IS NOT NULL THEN scan_ts END DESC,
      CASE WHEN updated_after IS NOT NULL THEN message_id END DESC
    LIMIT 1
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM scope) THEN jsonb_build_object(
    'archiveReady', (SELECT archive_ready FROM meta),
    'serverTime', (SELECT server_time FROM meta),
    'hasMore', (SELECT has_more FROM meta),
    'nextCursorTs', CASE WHEN (SELECT has_more FROM meta) THEN (SELECT next_ts FROM last_row) END,
    'nextCursorId', CASE WHEN (SELECT has_more FROM meta) THEN (SELECT next_id FROM last_row) END,
    'items', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'messageId', p.message_id,
        'providerMessageId', p.provider_message_id,
        'threadId', p.thread_id,
        'providerThreadId', p.provider_thread_id,
        'conversationId', p.conversation_id,
        'customSubject', p.custom_subject,
        'threadSubject', p.thread_subject,
        'threadLastActivityAt', extract(epoch FROM p.thread_last_activity_at)::bigint,
        'timestamp', extract(epoch FROM p.message_at)::bigint,
        'subject', p.subject,
        'snippet', p.snippet,
        'from', coalesce(p.sender, '[]'::jsonb),
        'to', coalesce(p.recipients->'to', '[]'::jsonb),
        'cc', coalesce(p.recipients->'cc', '[]'::jsonb),
        'bcc', coalesce(p.recipients->'bcc', '[]'::jsonb),
        'replyTo', coalesce(p.recipients->'reply_to', '[]'::jsonb),
        'unread', p.unread,
        'starred', p.starred,
        'deletedAt', CASE WHEN p.deleted_at IS NOT NULL THEN to_char(p.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
        'body', CASE WHEN p.deleted_at IS NULL THEN (
          SELECT b.original_body FROM facai.mail_message_bodies b
          WHERE (b.workspace_id,b.account_id,b.message_id) = (p.workspace_id,p.account_id,p.message_id)
        ) END,
        'folders', coalesce((
          SELECT jsonb_agg(DISTINCT role_name)
          FROM (
            SELECT CASE
              WHEN '\inbox' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'INBOX') THEN CASE WHEN p.getrich_archived IS DISTINCT FROM true THEN 'inbox' END
              WHEN '\sent' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'SENT') THEN 'sent'
              WHEN '\archive' = ANY(f.attributes) THEN 'archive'
              WHEN '\junk' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'SPAM') THEN 'junk'
              WHEN '\trash' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'TRASH') THEN 'trash'
            END AS role_name
            FROM facai.mail_message_folders l
            JOIN facai.mail_folders f ON (f.workspace_id, f.account_id, f.id) = (l.workspace_id, l.account_id, l.folder_id)
            WHERE (l.workspace_id, l.account_id, l.message_id) = (p.workspace_id, p.account_id, p.message_id)
            UNION ALL
            SELECT 'archive' WHERE lower(p.provider) IN ('google','gmail') AND
              coalesce(p.getrich_archived, NOT EXISTS (
                SELECT 1 FROM facai.mail_message_folders l
                JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
                WHERE (l.workspace_id,l.account_id,l.message_id)=(p.workspace_id,p.account_id,p.message_id)
                  AND f.external_id IN ('INBOX','SENT','DRAFT','DRAFTS','SPAM','TRASH')
              ))
              AND NOT EXISTS (
                SELECT 1 FROM facai.mail_message_folders l
                JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
                WHERE (l.workspace_id,l.account_id,l.message_id)=(p.workspace_id,p.account_id,p.message_id)
                  AND f.external_id IN ('DRAFT','DRAFTS','SPAM','TRASH')
              )
            UNION ALL
            SELECT 'inbox' WHERE p.getrich_archived=false
              AND NOT (coalesce(p.gmail_label_ids,'{}') && ARRAY['DRAFT','DRAFTS','SPAM','TRASH'])
          ) roles
          WHERE role_name IS NOT NULL
        ), '[]'::jsonb),
        'attachments', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', a.external_id,
            'filename', coalesce(a.filename, ''),
            'contentType', coalesce(a.mime_type, 'application/octet-stream'),
            'byteSize', a.byte_size,
            'isInline', a.is_inline,
            'contentId', a.content_id
          ) ORDER BY a.external_id)
          FROM facai.mail_attachments a
          WHERE a.workspace_id = p.workspace_id AND a.message_id = p.message_id
        ), '[]'::jsonb)
      ) ORDER BY
        CASE WHEN updated_after IS NULL THEN p.scan_ts END DESC NULLS LAST,
        CASE WHEN updated_after IS NULL THEN p.message_id END DESC,
        CASE WHEN updated_after IS NOT NULL THEN p.scan_ts END ASC NULLS LAST,
        CASE WHEN updated_after IS NOT NULL THEN p.message_id END ASC
      )
      FROM page p
    ), '[]'::jsonb)
  ) END
$fn$;
