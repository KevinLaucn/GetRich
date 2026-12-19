-- Read committed mail even when the archive worker is off or has never run.
-- A bound account without any data still uses the ordinary native-view fallback.
CREATE OR REPLACE FUNCTION facai.list_local_mail_threads(app_id text, region text, grant_ref text,
  tab text, before_at timestamptz, before_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id,a.account_id,n.provider
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)
      AND s.sync_scope='nylas-archive-v1'
    WHERE (
      (tab IN ('important','other') AND lower(n.provider) IN ('google','gmail')
        AND (s.account_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
        )))
      OR (tab IN ('inbox','unread','starred','sent','all','archive','junk','trash')
        AND (s.last_success_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
        )))
    )
  ), label AS (
    SELECT CASE WHEN tab IN ('important','other','unread') THEN 'inbox' ELSE tab END AS role
  ), folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id,account_id)
    CROSS JOIN label
    WHERE ('\'||label.role)=ANY(f.attributes)
      OR (lower(s.provider) IN ('google','gmail') AND f.external_id = CASE label.role
        WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
  ), important_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id,account_id)
    WHERE tab IN ('important','other') AND f.external_id='IMPORTANT'
  ), gmail_archive_exclusions AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id,account_id)
    WHERE tab='archive' AND lower(s.provider) IN ('google','gmail')
      AND f.external_id IN ('INBOX','SENT','DRAFT','DRAFTS','SPAM','TRASH')
  ), ready AS (
    -- An empty classified projection is valid before the first message lands.
    SELECT * FROM scope WHERE tab IN ('important','other','all','starred')
      OR (tab='archive' AND lower(provider) IN ('google','gmail'))
      OR EXISTS (SELECT 1 FROM folders)
  ), active AS MATERIALIZED (
    SELECT m.workspace_id,m.account_id,m.id,m.thread_id,m.message_at,m.sender,m.recipients,
      m.subject,m.snippet,m.unread,m.starred,
      CASE WHEN tab='archive' AND lower(r.provider) IN ('google','gmail') THEN
        -- Gmail archives by removing INBOX, not by applying an Archive label.
        NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN gmail_archive_exclusions f ON f.id=l.folder_id
          WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
        )
      ELSE tab IN ('all','starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id=l.folder_id
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
      ) END AS in_view,
      tab='archive' AND lower(r.provider) IN ('google','gmail') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN facai.mail_folders f
          ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND (f.external_id='INBOX' OR '\inbox'=ANY(f.attributes))
      ) AS gmail_inbox,
      tab IN ('important','other') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN important_folders f ON f.id=l.folder_id
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
      ) AS important
    FROM ready r JOIN facai.mail_messages m USING (workspace_id,account_id)
    WHERE m.deleted_at IS NULL
  ), grouped AS (
    SELECT thread_id, max(coalesce(message_at,'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
      count(*) AS count, bool_or(unread) FILTER (WHERE in_view) AS unread, bool_or(starred) AS starred
    FROM active GROUP BY thread_id
    HAVING bool_or(in_view) AND NOT bool_or(gmail_inbox)
      AND (tab <> 'starred' OR bool_or(starred))
      AND (tab <> 'important' OR bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'other' OR NOT bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'unread' OR bool_or(unread) FILTER (WHERE in_view))
  ), page AS MATERIALIZED (
    SELECT * FROM grouped WHERE before_id IS NULL OR (sort_at,thread_id)<(before_at,before_id)
    ORDER BY sort_at DESC, thread_id DESC LIMIT 51
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM ready) THEN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'localId',p.thread_id,'providerId',t.external_id,'sortAt',p.sort_at,
      'subject',coalesce(m.subject,t.subject),'snippet',m.snippet,'date',extract(epoch FROM m.message_at)::bigint,
      'participantLists',jsonb_build_array(m.sender,m.recipients->'to',m.recipients->'cc'),
      'count',p.count,'unread',p.unread,'starred',p.starred,
      'hasAttachments',EXISTS(
        SELECT 1 FROM active a JOIN facai.mail_attachments x
        ON (x.workspace_id,x.message_id)=(a.workspace_id,a.id)
        WHERE a.thread_id=p.thread_id AND NOT x.is_inline AND x.content_id IS NULL)
    ) ORDER BY p.sort_at DESC,p.thread_id DESC)
    FROM page p
    CROSS JOIN LATERAL (
      SELECT a.workspace_id,a.account_id,a.message_at,a.sender,a.recipients,a.subject,a.snippet
      FROM active a WHERE a.thread_id=p.thread_id AND a.in_view
      ORDER BY a.message_at DESC NULLS LAST,a.id DESC LIMIT 1
    ) m
    JOIN facai.mail_threads t ON (t.workspace_id,t.account_id,t.id)=(m.workspace_id,m.account_id,p.thread_id)
  ),'[]'::jsonb) END
$fn$;

REVOKE ALL ON FUNCTION facai.list_local_mail_threads(text, text, text, text, timestamptz, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.list_local_mail_threads(text, text, text, text, timestamptz, uuid) TO getrich_mail_app;


CREATE OR REPLACE FUNCTION facai.local_mail_archive_visible_total(app_id text, region text, grant_ref text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT (
    SELECT count(DISTINCT m.thread_id) FROM facai.mail_messages m
    WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id)
      AND m.deleted_at IS NULL
      AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
      )
  )
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
  LEFT JOIN facai.mail_sync_state s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)
    AND s.sync_scope='nylas-archive-v1'
  WHERE (s.last_success_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
    ))
    AND EXISTS (
      SELECT 1 FROM facai.mail_folders f WHERE (f.workspace_id,f.account_id)=(a.workspace_id,a.account_id)
        AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
    )
$fn$;

REVOKE ALL ON FUNCTION facai.local_mail_archive_visible_total(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.local_mail_archive_visible_total(text, text, text) TO getrich_mail_app;
