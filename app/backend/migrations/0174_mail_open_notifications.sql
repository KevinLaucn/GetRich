-- Keep the address only while a recovery batch is awaiting delivery.
ALTER TABLE facai.gmail_notice_receipts ADD COLUMN sender_email text;

-- Only the existing recipient's first tracking signal is eligible. The pixel
-- role retains its write-only function and receives no access to send history.
CREATE INDEX mail_receipts_recent_first_open
  ON facai.mail_read_receipts (first_opened_at)
  WHERE first_opened_at IS NOT NULL AND sent_at IS NOT NULL;
CREATE INDEX gmail_send_receipts_mailbox_message
  ON facai.gmail_send_receipts (mailbox_ws, mailbox_id, gmail_message_id);

CREATE FUNCTION facai.recent_mail_opens(p_owner text, p_app text)
RETURNS TABLE(job_id uuid, grant_ref text, thread_id uuid, subject_line text,
              recipient_count integer, recipient_email text, first_opened_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT s.job_id, a.grant_id, m.thread_id, left(m.subject, 180),
         jsonb_array_length(j.payload->'recipientEmails'),
         CASE WHEN jsonb_array_length(j.payload->'recipientEmails') = 1
              THEN left(j.payload->'recipientEmails'->>0, 254) END,
         r.first_opened_at
  FROM facai.mail_read_receipts r
  JOIN facai.gmail_send_receipts s
    ON (s.mailbox_ws,s.mailbox_id,s.gmail_message_id)
     = (r.workspace_id,r.account_id,r.provider_message_id)
  JOIN facai.mail_accounts a
    ON (a.workspace_id,a.id,a.auth_generation,a.grant_id)
     = (s.mailbox_ws,s.mailbox_id,s.auth_generation,s.account_grant)
  JOIN facai.background_jobs j
    ON (j.workspace_id,j.id) = (s.workspace_id,s.job_id)
  LEFT JOIN facai.mail_messages m
    ON (m.workspace_id,m.account_id,m.external_id)
     = (r.workspace_id,r.account_id,r.provider_message_id)
   AND m.deleted_at IS NULL AND m.direction = 'outbound'
  WHERE r.sent_at IS NOT NULL
    AND r.first_opened_at BETWEEN now() - interval '45 seconds' AND now()
    AND a.auth_status = 'active' AND a.disconnected_at IS NULL
    AND a.provider_application_id = p_app AND a.connector = 'gmail'
    AND j.queue = 'mail_send' AND j.job_type = 'mail.send'
    AND j.payload->>'owner_scope' = p_owner AND j.payload->>'app_id' = p_app
    AND j.payload->>'trackingTokenDigest' = r.token_digest
    AND jsonb_typeof(j.payload->'recipientEmails') = 'array'
    AND NOT EXISTS (SELECT 1 FROM facai.notification_events n
                    WHERE n.event_key = 'mail_opened:' || s.job_id::text)
  ORDER BY r.first_opened_at
  LIMIT 256
$fn$;
REVOKE ALL ON FUNCTION facai.recent_mail_opens(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.recent_mail_opens(text,text) TO getrich_mail_app, getrich_mail_sync;
