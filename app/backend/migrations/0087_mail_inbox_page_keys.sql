-- Seed the plain inbox from its folder memberships. Only the selected page
-- needs all-message conversation counts, attachment flags and preview fields.
CREATE OR REPLACE FUNCTION facai.list_local_mail_inbox(
  app_id text, region text, grant_ref text, before_at timestamptz, before_id uuid
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, lower(n.provider) IN ('google', 'gmail') AS is_gmail
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id,n.id) = (a.workspace_id,a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id,s.account_id) = (a.workspace_id,a.account_id)
      AND s.sync_scope = 'nylas-archive-v1'
    WHERE (s.last_success_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM facai.mail_messages m
        WHERE (m.workspace_id,m.account_id) = (a.workspace_id,a.account_id) AND m.deleted_at IS NULL
      ))
  ),
  folders AS MATERIALIZED (
    SELECT f.workspace_id, f.account_id, f.id FROM scope s
    JOIN facai.mail_folders f USING (workspace_id,account_id)
    WHERE '\inbox' = ANY(f.attributes) OR (s.is_gmail AND f.external_id = 'INBOX')
  ),
  excluded_folders AS MATERIALIZED (
    SELECT f.workspace_id, f.account_id, f.id FROM scope s
    JOIN facai.mail_folders f USING (workspace_id,account_id)
    WHERE '\junk' = ANY(f.attributes) OR '\trash' = ANY(f.attributes)
       OR (s.is_gmail AND f.external_id IN ('SPAM','TRASH'))
  ),
  inbox_keys AS (
    SELECT m.workspace_id, m.account_id, coalesce(ct.conversation_id,m.thread_id) AS logical_id,
           ct.conversation_id, m.message_at, m.unread
    FROM facai.mail_messages m
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id,ct.account_id,ct.thread_id) = (m.workspace_id,m.account_id,m.thread_id)
      AND ct.unlinked_at IS NULL
    WHERE m.deleted_at IS NULL AND EXISTS (
      SELECT 1 FROM folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    ) AND NOT EXISTS (
      SELECT 1 FROM excluded_folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    )
  ),
  page AS MATERIALIZED (
    SELECT workspace_id,account_id,logical_id,max(conversation_id::text)::uuid AS conversation_id,
           max(coalesce(message_at,'epoch'::timestamptz)) AS sort_at,bool_or(unread) AS unread
    FROM inbox_keys
    GROUP BY workspace_id,account_id,logical_id
    HAVING before_id IS NULL OR (max(coalesce(message_at,'epoch'::timestamptz)),logical_id) < (before_at,before_id)
    ORDER BY sort_at DESC,logical_id DESC
    LIMIT 51
  ),
  page_threads AS MATERIALIZED (
    SELECT p.workspace_id,p.account_id,p.logical_id,coalesce(ct.thread_id,p.logical_id) AS thread_id
    FROM page p
    LEFT JOIN facai.mail_conversation_threads ct
      ON p.conversation_id IS NOT NULL
      AND (ct.workspace_id,ct.account_id,ct.conversation_id) = (p.workspace_id,p.account_id,p.conversation_id)
      AND ct.unlinked_at IS NULL
  ),
  page_messages AS MATERIALIZED (
    SELECT pt.logical_id,m.workspace_id,m.account_id,m.id,m.thread_id,m.message_at,
           m.sender,m.recipients,m.subject,m.snippet,m.starred,EXISTS (
      SELECT 1 FROM folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    ) AS in_view
    FROM page_threads pt JOIN facai.mail_messages m USING (workspace_id,account_id,thread_id)
    WHERE m.deleted_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM excluded_folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    )
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM folders) THEN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'localId',p.logical_id,'conversationId',p.conversation_id,
      'isMerged',(p.conversation_id IS NOT NULL AND a.provider_thread_count > 1),
      'providerThreadCount',a.provider_thread_count,'customSubject',conv.custom_subject,
      'providerId',t.external_id,'sortAt',p.sort_at,'subject',coalesce(conv.custom_subject,m.subject,t.subject),
      'snippet',m.snippet,'date',extract(epoch FROM m.message_at)::bigint,
      'participantLists',jsonb_build_array(m.sender,m.recipients->'to',m.recipients->'cc'),
      'count',a.count,'unread',coalesce(p.unread,false),'starred',coalesce(a.starred,false),
      'hasAttachments',EXISTS (
        SELECT 1 FROM page_messages pm JOIN facai.mail_attachments x
          ON (x.workspace_id,x.message_id) = (pm.workspace_id,pm.id)
        WHERE pm.logical_id = p.logical_id
          AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id)
      )
    ) ORDER BY p.sort_at DESC,p.logical_id DESC)
    FROM page p
    CROSS JOIN LATERAL (
      SELECT count(*) AS count,count(DISTINCT pm.thread_id) AS provider_thread_count,bool_or(pm.starred) AS starred
      FROM page_messages pm WHERE pm.logical_id = p.logical_id
    ) a
    CROSS JOIN LATERAL (
      SELECT pm.workspace_id,pm.account_id,pm.thread_id,pm.message_at,pm.sender,pm.recipients,pm.subject,pm.snippet
      FROM page_messages pm WHERE pm.logical_id = p.logical_id AND pm.in_view
      ORDER BY pm.message_at DESC NULLS LAST,pm.id DESC LIMIT 1
    ) m
    JOIN facai.mail_threads t ON (t.workspace_id,t.account_id,t.id) = (m.workspace_id,m.account_id,m.thread_id)
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id,conv.account_id,conv.id) = (m.workspace_id,m.account_id,p.conversation_id)
  ),'[]'::jsonb) END;
$fn$;
REVOKE ALL ON FUNCTION facai.list_local_mail_inbox(text,text,text,timestamptz,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.list_local_mail_inbox(text,text,text,timestamptz,uuid) TO getrich_mail_app;
