-- Read the actual message-level Sent membership with the cached body.
CREATE OR REPLACE FUNCTION facai.read_local_mail_archive(app_id text, region text, grant_ref text, thread_ref text, message_ref text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT jsonb_build_object('id',m.external_id,'thread_id',t.external_id,'body',b.original_body,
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
