-- Select only the same bounded snippet as the in-app notification preview.
-- Do not read from the message body table. The device owner's live preference
-- determines whether any sender, subject or snippet leaves the database.
CREATE FUNCTION facai.claim_local_mail_push_v2(app text, region text, grant_ref text, account_key text, inbox_ref text, token uuid)
RETURNS TABLE(device uuid, ws uuid, message_id uuid, attempts int, encrypted_subscription text,
  time_zone text, quiet boolean, quiet_start text, quiet_end text, thread_id uuid,
  preview boolean, sender text, subject text, snippet text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT c.device, c.ws, c.message_id, c.attempts, c.encrypted_subscription,
    c.time_zone, c.quiet, c.quiet_start, c.quiet_end, c.thread_id,
    p.mail_notification_preview,
    CASE WHEN p.mail_notification_preview THEN c.sender END,
    CASE WHEN p.mail_notification_preview THEN left(m.subject,180) END,
    CASE WHEN p.mail_notification_preview THEN left(m.snippet,240) END
  FROM facai.claim_local_mail_push(app,region,grant_ref,account_key,inbox_ref,token) c
  JOIN facai.mail_messages m ON (m.workspace_id,m.id)=(c.ws,c.message_id)
  JOIN facai.mail_push_subscriptions s ON s.id=c.device
  JOIN facai.account_mail_preferences p ON p.user_id=s.user_id
$$;
REVOKE ALL ON FUNCTION facai.claim_local_mail_push_v2(text,text,text,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.claim_local_mail_push_v2(text,text,text,text,text,uuid) TO getrich_mail_app;
