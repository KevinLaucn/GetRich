-- 0149: replace the Nylas-only body repair path with a Gmail identity fence.
CREATE FUNCTION facai.gmail_fill_message_body_guarded(
 p_ws uuid,p_acct uuid,p_gen integer,p_app text,p_grant text,p_thread text,p_message text,
 p_observed timestamptz,p_history numeric,p_body text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v_message uuid; v_thread text; v_deleted timestamptz; v_observed timestamptz; v_history numeric;
BEGIN
 IF p_observed IS NULL OR p_body IS NULL THEN RETURN 'protected'; END IF;
 PERFORM 1 FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id=a.workspace_id
 WHERE a.workspace_id=p_ws AND a.id=p_acct AND w.slug='studio'
   AND a.connector='gmail' AND a.provider_application_id=p_app AND a.provider_region='google'
   AND a.grant_id=p_grant AND a.auth_generation=p_gen AND a.auth_status='active'
   AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility='workspace'
 FOR NO KEY UPDATE OF a;
 IF NOT FOUND THEN RETURN 'protected'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_acct::text,114));
 SELECT m.id,t.external_id,m.deleted_at,m.provider_observed_at,m.gmail_history_id
 INTO v_message,v_thread,v_deleted,v_observed,v_history
 FROM facai.mail_messages m JOIN facai.mail_threads t
 ON (t.workspace_id,t.account_id,t.id)=(m.workspace_id,m.account_id,m.thread_id)
 WHERE m.workspace_id=p_ws AND m.account_id=p_acct AND m.external_id=p_message
 FOR UPDATE OF m;
 IF NOT FOUND THEN
   IF EXISTS(SELECT 1 FROM facai.mail_archive_absence WHERE workspace_id=p_ws AND account_id=p_acct AND external_id=p_message AND observed_at>=p_observed)
   THEN RETURN 'protected'; END IF;
   RETURN 'not_archived';
 END IF;
 IF v_deleted IS NOT NULL OR v_thread IS DISTINCT FROM p_thread THEN RETURN 'protected'; END IF;
 IF EXISTS(SELECT 1 FROM facai.mail_message_bodies WHERE workspace_id=p_ws AND account_id=p_acct AND message_id=v_message) THEN
   RETURN 'available';
 END IF;
 IF v_observed>p_observed OR (v_history IS NOT NULL AND (p_history IS NULL OR p_history<v_history)) THEN RETURN 'protected'; END IF;
 INSERT INTO facai.mail_message_bodies(workspace_id,account_id,message_id,original_body,archived_at)
 VALUES(p_ws,p_acct,v_message,p_body,p_observed) ON CONFLICT(workspace_id,account_id,message_id) DO NOTHING;
 RETURN 'available';
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_fill_message_body_guarded(uuid,uuid,integer,text,text,text,text,timestamptz,numeric,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_fill_message_body_guarded(uuid,uuid,integer,text,text,text,text,timestamptz,numeric,text) TO getrich_mail_app,getrich_mail_sync;

-- Read the actual message-level Sent membership with the cached body.
CREATE OR REPLACE FUNCTION facai.read_local_mail_archive(app_id text, region text, grant_ref text, thread_ref text, message_ref text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT jsonb_build_object('id',m.external_id,'localId',m.id,'thread_id',t.external_id,'body',b.original_body,
    'date',extract(epoch from m.message_at)::bigint,'subject',m.subject,'snippet',m.snippet,
    'from',m.sender,'to',m.recipients->'to','cc',m.recipients->'cc','bcc',m.recipients->'bcc',
    'sent',EXISTS (
      SELECT 1 FROM facai.mail_message_folders l
      JOIN facai.mail_folders f USING (workspace_id,account_id)
      JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(l.workspace_id,l.account_id)
      WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
        AND f.id=l.folder_id
        AND ('\sent'=ANY(f.attributes) OR (lower(a.provider) IN ('google','gmail') AND f.external_id='SENT'))
    ),
    'reply_to',m.recipients->'reply_to','unread',m.unread,'starred',m.starred,'attachments',
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.external_id,'filename',a.filename,
        'content_type',a.mime_type,'size',a.byte_size,'is_inline',a.is_inline,'content_id',a.content_id,
        'content_disposition',a.content_disposition))
        FROM facai.mail_attachments a WHERE a.workspace_id=m.workspace_id AND a.message_id=m.id),'[]'::jsonb))
  FROM facai.local_tracking_account(app_id,region,grant_ref) n
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  JOIN facai.mail_threads t ON t.workspace_id=m.workspace_id AND t.account_id=m.account_id AND t.id=m.thread_id
  JOIN facai.mail_message_bodies b ON b.workspace_id=m.workspace_id AND b.account_id=m.account_id AND b.message_id=m.id
  WHERE m.external_id = message_ref AND t.external_id = thread_ref AND m.deleted_at IS NULL
$fn$;
