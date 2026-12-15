-- Read the archive without granting access to mail tables or provider IDs to the client.
-- Mapped folders come from provider attributes; existing Gmail archives can use canonical label IDs.
CREATE INDEX mail_messages_local_thread_page ON facai.mail_messages
  (workspace_id, account_id, thread_id, (coalesce(message_at, 'epoch'::timestamptz)) DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE FUNCTION facai.save_local_mail_folder_roles(app_id text, region text, grant_ref text, folders jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  INSERT INTO facai.mail_folders AS f (workspace_id,account_id,external_id,name,attributes)
  SELECT a.workspace_id, a.account_id, x.id, x.id, x.attributes
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  CROSS JOIN jsonb_to_recordset(folders) AS x(id text, attributes text[])
  WHERE length(x.id) BETWEEN 1 AND 1024 AND cardinality(x.attributes) > 0
  ON CONFLICT (workspace_id,account_id,external_id) DO UPDATE SET attributes=excluded.attributes
  WHERE f.attributes IS DISTINCT FROM excluded.attributes
$fn$;

CREATE FUNCTION facai.list_local_mail_threads(app_id text, region text, grant_ref text,
  tab text, before_at timestamptz, before_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id,a.account_id,n.provider
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
    JOIN facai.mail_sync_state s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)
    WHERE s.sync_scope='nylas-archive-v1' AND s.last_success_at IS NOT NULL
      AND tab IN ('inbox','unread','starred','sent','all','archive','junk','trash')
  ), label AS (
    SELECT CASE WHEN tab='unread' THEN 'inbox' ELSE tab END AS role
  ), folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id,account_id)
    CROSS JOIN label
    WHERE ('\'||label.role)=ANY(f.attributes)
      OR (lower(s.provider) IN ('google','gmail') AND f.external_id = CASE label.role
        WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
  ), ready AS (
    SELECT * FROM scope WHERE tab IN ('all','starred') OR EXISTS (SELECT 1 FROM folders)
  ), active AS MATERIALIZED (
    SELECT m.workspace_id,m.account_id,m.id,m.thread_id,m.message_at,m.sender,m.recipients,
      m.subject,m.snippet,m.unread,m.starred,
      tab IN ('all','starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id=l.folder_id
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
      ) AS in_view
    FROM ready r JOIN facai.mail_messages m USING (workspace_id,account_id)
    WHERE m.deleted_at IS NULL
  ), grouped AS (
    SELECT thread_id, max(coalesce(message_at,'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
      count(*) AS count, bool_or(unread) FILTER (WHERE in_view) AS unread, bool_or(starred) AS starred
    FROM active GROUP BY thread_id
    HAVING bool_or(in_view)
      AND (tab <> 'starred' OR bool_or(starred))
      AND (tab <> 'unread' OR bool_or(unread) FILTER (WHERE in_view))
  ), page AS MATERIALIZED (
    SELECT * FROM grouped WHERE before_id IS NULL OR (sort_at,thread_id)<(before_at,before_id)
    ORDER BY sort_at DESC, thread_id DESC LIMIT 16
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

CREATE FUNCTION facai.read_local_mail_thread_page(app_id text, region text, grant_ref text, provider_thread text,
  before_at timestamptz, before_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS (
    SELECT a.workspace_id,a.account_id,t.id,s.checkpoint->>'lastSyncedAt' AS synced_at
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    JOIN facai.mail_threads t USING (workspace_id,account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)
      AND s.sync_scope='nylas-archive-v1'
    WHERE t.external_id=provider_thread
  ), page AS MATERIALIZED (
    SELECT m.workspace_id,m.account_id,m.id,m.external_id,m.message_at,m.subject,m.snippet,
      m.sender,m.recipients,m.unread,m.starred,coalesce(m.message_at,'epoch'::timestamptz) AS sort_at
    FROM scope t JOIN facai.mail_messages m ON (t.workspace_id,t.account_id,t.id)=(m.workspace_id,m.account_id,m.thread_id)
    WHERE m.deleted_at IS NULL AND (before_id IS NULL OR (coalesce(m.message_at,'epoch'::timestamptz),m.id)<(before_at,before_id))
    ORDER BY sort_at DESC,m.id DESC LIMIT 16
  )
  SELECT jsonb_build_object('syncedAt',t.synced_at,'messages',coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'localId',m.id,'sortAt',m.sort_at,'id',m.external_id,'thread_id',provider_thread,
      'date',extract(epoch FROM m.message_at)::bigint,'subject',m.subject,'snippet',m.snippet,
      'from',m.sender,'to',m.recipients->'to','cc',m.recipients->'cc','bcc',m.recipients->'bcc',
      'reply_to',m.recipients->'reply_to','unread',m.unread,'starred',m.starred,'attachments',
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.external_id,'filename',a.filename,
        'content_type',a.mime_type,'size',a.byte_size,'is_inline',a.is_inline,'content_id',a.content_id,
        'content_disposition',a.content_disposition))
      FROM (SELECT * FROM facai.mail_attachments x WHERE x.workspace_id=m.workspace_id AND x.message_id=m.id
            ORDER BY x.external_id LIMIT 50) a),'[]'::jsonb)
    ) ORDER BY m.sort_at DESC,m.id DESC) FROM page m
  ),'[]'::jsonb)) FROM scope t
$fn$;

-- Mirror only provider-confirmed actions so a local reread does not undo the UI.
CREATE FUNCTION facai.patch_local_mail_thread(app_id text, region text, grant_ref text, provider_thread text,
  observed timestamptz, next_unread boolean, remove_folder text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE ws uuid; acct uuid;
BEGIN
  SELECT a.workspace_id,a.account_id INTO ws,acct FROM facai.local_tracking_account(app_id,region,grant_ref) a;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  WITH updated AS (
    UPDATE facai.mail_messages m SET unread=coalesce(next_unread,m.unread),provider_observed_at=observed
    FROM facai.mail_threads t WHERE (t.workspace_id,t.account_id,t.id)=(m.workspace_id,m.account_id,m.thread_id)
      AND m.workspace_id=ws AND m.account_id=acct AND t.external_id=provider_thread AND m.deleted_at IS NULL
      AND (m.provider_observed_at IS NULL OR m.provider_observed_at<=observed)
    RETURNING m.id
  )
  DELETE FROM facai.mail_message_folders l USING updated u,facai.mail_folders f
  WHERE (l.workspace_id,l.account_id,l.message_id)=(ws,acct,u.id)
    AND (f.workspace_id,f.account_id,f.id)=(ws,acct,l.folder_id) AND f.external_id=remove_folder;
END
$fn$;

REVOKE ALL ON FUNCTION facai.save_local_mail_folder_roles(text,text,text,jsonb),
  facai.list_local_mail_threads(text,text,text,text,timestamptz,uuid),
  facai.read_local_mail_thread_page(text,text,text,text,timestamptz,uuid),
  facai.patch_local_mail_thread(text,text,text,text,timestamptz,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.save_local_mail_folder_roles(text,text,text,jsonb) TO getrich_mail_app,getrich_mail_sync;
GRANT EXECUTE ON FUNCTION facai.list_local_mail_threads(text,text,text,text,timestamptz,uuid),
  facai.read_local_mail_thread_page(text,text,text,text,timestamptz,uuid),
  facai.patch_local_mail_thread(text,text,text,text,timestamptz,boolean,text) TO getrich_mail_app;
