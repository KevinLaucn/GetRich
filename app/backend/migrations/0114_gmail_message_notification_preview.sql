-- Fallback notifications are keyed by actual inbound messages, not by thread.
-- Preserve the same account authorization boundary and canonical local route
-- as the durable push notification path. No raw mailbox tables are exposed.
CREATE FUNCTION facai.read_gmail_notification_preview(
  app_id text, region text, grant_ref text
)
RETURNS TABLE(external_message_id text, local_thread_id uuid, subject text,
              snippet text, ts bigint, sender jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT m.external_id, coalesce(ct.conversation_id, m.thread_id),
         coalesce(m.subject, t.subject, ''), m.snippet,
         extract(epoch from m.message_at)::bigint, m.sender
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_accounts account ON account.workspace_id=a.workspace_id AND account.id=a.account_id
  JOIN facai.mail_messages m ON m.workspace_id=a.workspace_id AND m.account_id=a.account_id
  JOIN facai.mail_threads t ON t.workspace_id=m.workspace_id AND t.account_id=m.account_id AND t.id=m.thread_id
  LEFT JOIN facai.mail_conversation_threads ct
    ON ct.workspace_id=m.workspace_id AND ct.account_id=m.account_id AND ct.thread_id=m.thread_id AND ct.unlinked_at IS NULL
  WHERE account.connector='gmail' AND account.auth_status='active'
    AND m.deleted_at IS NULL AND m.direction='inbound' AND m.unread
    AND 'INBOX'=ANY(coalesce(m.gmail_label_ids,'{}'::text[]))
    AND NOT coalesce(m.gmail_label_ids,'{}'::text[]) && ARRAY['SENT','DRAFT','SPAM','TRASH']
  ORDER BY m.message_at DESC NULLS LAST, m.id DESC
  LIMIT 40
$fn$;
REVOKE ALL ON FUNCTION facai.read_gmail_notification_preview(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_gmail_notification_preview(text,text,text) TO getrich_mail_app;
