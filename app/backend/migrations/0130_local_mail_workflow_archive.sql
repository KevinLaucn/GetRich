-- Internal workflow archiving is independent of Gmail's authoritative labels.
-- NULL preserves existing provider-derived folder semantics. An explicit override
-- affects only frozen local message IDs; a genuinely new inbox message opens
-- the logical conversation automatically without relabeling old mail.
ALTER TABLE facai.mail_messages ADD COLUMN getrich_archived boolean, ADD COLUMN getrich_archive_changed_at timestamptz;

CREATE FUNCTION facai.set_gmail_workflow_archive(
  app_id text, region text, grant_ref text, external_ids text[], archived boolean, expected_generation integer, parent_send_job uuid DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE ws uuid; acct uuid; frozen_before timestamptz;
BEGIN
  SELECT a.workspace_id,a.id INTO ws,acct
  FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id=a.workspace_id
  WHERE w.slug='studio' AND a.connector='gmail' AND a.provider_application_id=app_id
    AND a.provider_region=region AND a.grant_id=grant_ref AND a.disconnected_at IS NULL
    AND a.visibility='workspace' AND a.owner_user_id IS NULL AND a.auth_status='active'
    AND a.auth_generation=expected_generation
  FOR SHARE OF a;
  IF NOT FOUND THEN RETURN false; END IF;
  IF parent_send_job IS NOT NULL THEN
    SELECT j.created_at INTO frozen_before FROM facai.background_jobs j
      WHERE j.workspace_id='00000000-0000-0000-0000-000000000001'::uuid
        AND j.id=parent_send_job AND j.queue='mail_send' AND j.job_type='mail.send'
        AND j.status='succeeded' AND j.payload->>'accountGrant'=grant_ref
        AND j.payload->>'accountUuid'=acct::text
        AND j.payload->>'authGeneration'=expected_generation::text;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text,114));
  IF archived AND EXISTS (
    SELECT 1 FROM unnest(coalesce(external_ids,'{}'::text[])) AS x(id)
    WHERE NOT EXISTS (SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id,m.external_id)=(ws,acct,x.id))
  ) THEN RETURN false; END IF;
  UPDATE facai.mail_messages m SET getrich_archived=archived,getrich_archive_changed_at=clock_timestamp()
  WHERE (m.workspace_id,m.account_id)=(ws,acct)
    AND m.external_id=ANY(external_ids) AND m.deleted_at IS NULL
    AND (frozen_before IS NULL OR m.getrich_archive_changed_at IS NULL OR m.getrich_archive_changed_at<=frozen_before)
    AND (parent_send_job IS NULL OR m.getrich_archived IS DISTINCT FROM archived)
    AND NOT (coalesce(m.gmail_label_ids,'{}') && ARRAY['DRAFT','DRAFTS','TRASH','SPAM'])
    AND (NOT ('SENT'=ANY(coalesce(m.gmail_label_ids,'{}')))
      OR 'INBOX'=ANY(coalesce(m.gmail_label_ids,'{}')));
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.set_gmail_workflow_archive(text,text,text,text[],boolean,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.set_gmail_workflow_archive(text,text,text,text[],boolean,integer,uuid) TO getrich_mail_app,getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.touch_mail_message_delta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  IF (NEW.external_id,NEW.thread_id,NEW.message_at,NEW.subject,NEW.snippet,NEW.sender,
      NEW.recipients,NEW.direction,NEW.unread,NEW.starred,NEW.deleted_at,
      NEW.body_text,NEW.body_html,NEW.rfc_message_id,NEW.in_reply_to,NEW.references_header,NEW.getrich_archived)
    IS DISTINCT FROM
     (OLD.external_id,OLD.thread_id,OLD.message_at,OLD.subject,OLD.snippet,OLD.sender,
      OLD.recipients,OLD.direction,OLD.unread,OLD.starred,OLD.deleted_at,
      OLD.body_text,OLD.body_html,OLD.rfc_message_id,OLD.in_reply_to,OLD.references_header,OLD.getrich_archived)
  THEN
    NEW.desktop_changed_at:=facai.next_desktop_mail_change(NEW.workspace_id,NEW.account_id);
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION facai.local_mail_sidebar_message_flags(
  ws uuid, mailbox uuid, gmail boolean
)
RETURNS TABLE (message_id uuid, is_inbox boolean, is_important boolean, is_junk boolean, is_trash boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT m.id,
    CASE WHEN gmail AND m.getrich_archived IS NOT NULL THEN NOT m.getrich_archived
      ELSE coalesce(bool_or('\inbox' = ANY(f.attributes) OR (coalesce(gmail, false) AND f.external_id = 'INBOX')),false) END,
    bool_or(coalesce(gmail, false) AND f.external_id = 'IMPORTANT'),
    bool_or('\junk' = ANY(f.attributes) OR (coalesce(gmail, false) AND f.external_id = 'SPAM')),
    bool_or('\trash' = ANY(f.attributes) OR (coalesce(gmail, false) AND f.external_id = 'TRASH'))
  FROM facai.mail_messages m
  LEFT JOIN facai.mail_message_folders l ON (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
  LEFT JOIN facai.mail_folders f ON (f.workspace_id, f.account_id, f.id) = (l.workspace_id, l.account_id, l.folder_id)
  WHERE (m.workspace_id, m.account_id) = (ws, mailbox)
    AND m.deleted_at IS NULL
  GROUP BY m.id,m.getrich_archived
$fn$;


CREATE OR REPLACE FUNCTION facai.list_local_mail_inbox(
  app_id text, region text, grant_ref text, before_at timestamptz, before_id uuid
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, lower(n.provider) IN ('google', 'gmail') AS is_gmail
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id,n.id) = (a.workspace_id,a.account_id)
    LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
    WHERE (gs.last_full_sync_at IS NOT NULL OR EXISTS (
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
    WHERE m.deleted_at IS NULL AND EXISTS (SELECT 1 FROM scope s WHERE (s.workspace_id,s.account_id)=(m.workspace_id,m.account_id))
      AND coalesce(NOT m.getrich_archived, EXISTS (
      SELECT 1 FROM folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    )) AND NOT EXISTS (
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
           m.sender,m.recipients,m.subject,m.snippet,m.starred,coalesce(NOT m.getrich_archived, EXISTS (
      SELECT 1 FROM folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    )) AS in_view
    FROM page_threads pt JOIN facai.mail_messages m USING (workspace_id,account_id,thread_id)
    WHERE m.deleted_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM excluded_folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    )
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM scope) THEN coalesce((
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

CREATE OR REPLACE FUNCTION facai.local_mail_inbox_conversation_total(app_id text, region text, grant_ref text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT (
    SELECT count(DISTINCT coalesce(c.conversation_id,m.thread_id)) FROM facai.mail_messages m
    LEFT JOIN facai.mail_conversation_threads c
      ON (c.workspace_id,c.account_id,c.thread_id)=(m.workspace_id,m.account_id,m.thread_id)
      AND c.unlinked_at IS NULL
    WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id)
      AND m.deleted_at IS NULL
      AND coalesce(NOT m.getrich_archived, EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
      ))
      AND NOT EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND (f.attributes && ARRAY[E'\\junk',E'\\trash']
            OR (lower(n.provider) IN ('google','gmail') AND f.external_id IN ('SPAM','TRASH')))
      )
  )
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
  LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
  WHERE (gs.last_full_sync_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
    ))
$fn$;

CREATE FUNCTION facai.local_mail_inbox_unread_count(app_id text, region text, grant_ref text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT (
    SELECT count(DISTINCT coalesce(c.conversation_id,m.thread_id)) FROM facai.mail_messages m
    LEFT JOIN facai.mail_conversation_threads c
      ON (c.workspace_id,c.account_id,c.thread_id)=(m.workspace_id,m.account_id,m.thread_id)
      AND c.unlinked_at IS NULL
    WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id)
      AND m.deleted_at IS NULL AND m.unread
      AND coalesce(NOT m.getrich_archived, EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
      ))
      AND NOT EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND (f.attributes && ARRAY[E'\\junk',E'\\trash']
            OR (lower(n.provider) IN ('google','gmail') AND f.external_id IN ('SPAM','TRASH')))
      )
  )
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
  LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
  WHERE (gs.last_full_sync_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
    ))
$fn$;
REVOKE ALL ON FUNCTION facai.local_mail_inbox_unread_count(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.local_mail_inbox_unread_count(text,text,text) TO getrich_mail_app;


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
      LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
      WHERE (
        gs.last_full_sync_at IS NOT NULL OR EXISTS (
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
      SELECT * FROM scope WHERE tab IN ('all', 'starred') OR is_gmail OR EXISTS (SELECT 1 FROM folders)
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
        (CASE WHEN tab IN ('inbox','unread') AND m.getrich_archived IS NOT NULL
          THEN NOT m.getrich_archived ELSE
          tab IN ('all', 'starred')
          OR EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        END) AS in_view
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
        (CASE WHEN tab IN ('inbox','unread') AND m.getrich_archived IS NOT NULL
          THEN NOT m.getrich_archived ELSE
          tab IN ('all', 'starred')
          OR EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        END) AS in_view
      FROM page_threads pt
      CROSS JOIN LATERAL (
        SELECT src.workspace_id, src.account_id, src.id, src.thread_id, src.message_at, src.getrich_archived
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
    LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
    WHERE (
      (tab IN ('important', 'other') AND lower(n.provider) IN ('google', 'gmail')
        AND (gs.account_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )))
      OR (tab IN ('inbox', 'unread', 'starred', 'sent', 'all', 'archive', 'junk', 'trash')
        AND (gs.last_full_sync_at IS NOT NULL OR EXISTS (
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
      OR is_gmail OR EXISTS (SELECT 1 FROM folders)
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
      CASE WHEN tab = 'archive' AND r.is_gmail AND m.getrich_archived IS NOT NULL THEN m.getrich_archived
      WHEN tab IN ('inbox','unread','important','other') AND m.getrich_archived IS NOT NULL THEN NOT m.getrich_archived
      WHEN tab = 'archive' AND r.is_gmail THEN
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
      (tab = 'archive' AND r.is_gmail AND coalesce(NOT m.getrich_archived, EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN inbox_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ))) AS gmail_inbox,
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
      CASE WHEN tab = 'archive' AND r.is_gmail AND m.getrich_archived IS NOT NULL THEN m.getrich_archived
      WHEN tab IN ('inbox','unread','important','other') AND m.getrich_archived IS NOT NULL THEN NOT m.getrich_archived
      WHEN tab = 'archive' AND r.is_gmail THEN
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
      SELECT src.workspace_id, src.account_id, src.id, src.thread_id, src.message_at, src.getrich_archived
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
  -- Use separate ordered index paths for backfill and deltas; only the
  -- requested branch runs. Select narrow keys first, then hydrate this page.
  candidates AS MATERIALIZED (
    SELECT s.workspace_id, s.account_id, s.provider, selected.message_id, selected.scan_ts
    FROM scope s CROSS JOIN LATERAL (
      SELECT m.id AS message_id, coalesce(m.message_at, 'epoch'::timestamptz) AS scan_ts
      FROM facai.mail_messages m
      WHERE updated_after IS NULL
        AND (m.workspace_id,m.account_id) = (s.workspace_id,s.account_id)
        AND m.deleted_at IS NULL
        AND (since_at IS NULL OR m.message_at IS NULL OR m.message_at >= since_at)
        AND (cursor_id IS NULL OR (coalesce(m.message_at, 'epoch'::timestamptz), m.id) < (cursor_ts, cursor_id))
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
        AND (cursor_id IS NULL OR (m.desktop_changed_at, m.id) > (cursor_ts, cursor_id))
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

-- Exact mutation-domain admission also fences recently completed observations.
CREATE INDEX background_jobs_mail_mutation_observation_idx ON facai.background_jobs(workspace_id,subject_ref,updated_at) WHERE queue='mail_mutations' AND job_type='mail.mutate';
