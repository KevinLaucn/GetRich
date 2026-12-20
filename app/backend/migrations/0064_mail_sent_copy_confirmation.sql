-- Positive evidence from the provider-synced Sent folder. The send response
-- itself never populates this value. No provider calls or send-state mutation.
CREATE INDEX mail_send_unverified_copy
ON facai.background_jobs (
  (payload->>'app_id'), (payload->>'region'), (payload->>'account_id'), created_at
)
WHERE queue = 'mail_send' AND job_type = 'mail.send' AND status = 'succeeded'
  AND payload->>'provider_message_id' IS NOT NULL AND NOT (payload ? 'sent_copy_confirmed_at');

CREATE FUNCTION facai.confirm_synced_mail_sent_copies(app_id text, region text, grant_ref text, exact_message text DEFAULT NULL)
RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH candidates AS (
    SELECT j.workspace_id, j.id
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
    JOIN facai.background_jobs j ON j.workspace_id='00000000-0000-0000-0000-000000000001'
      AND j.queue='mail_send' AND j.job_type='mail.send' AND j.status='succeeded'
      AND j.payload->>'app_id'=app_id AND j.payload->>'region'=region AND j.payload->>'account_id'=grant_ref
      AND j.payload->>'provider_message_id' IS NOT NULL AND NOT (j.payload ? 'sent_copy_confirmed_at')
      AND (exact_message IS NULL OR j.payload->>'provider_message_id'=exact_message)
      AND j.created_at >= statement_timestamp()-interval '30 days'
    JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.external_id)=
      (a.workspace_id,a.account_id,j.payload->>'provider_message_id')
      AND m.deleted_at IS NULL AND m.provider_observed_at >= j.created_at
    WHERE EXISTS (
      SELECT 1 FROM facai.mail_message_folders mf
      JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(mf.workspace_id,mf.account_id,mf.folder_id)
      WHERE (mf.workspace_id,mf.account_id,mf.message_id)=(m.workspace_id,m.account_id,m.id)
        AND CASE WHEN lower(n.provider) IN ('google','gmail')
              THEN f.external_id='SENT' ELSE '\sent'=ANY(f.attributes) END
    )
    ORDER BY j.created_at,j.id
    LIMIT 50
    FOR UPDATE OF j SKIP LOCKED
  ), confirmed AS (
    UPDATE facai.background_jobs j
    SET payload=j.payload || jsonb_build_object('sent_copy_confirmed_at',statement_timestamp())
    FROM candidates c
    WHERE (j.workspace_id,j.id)=(c.workspace_id,c.id)
    RETURNING 1
  )
  SELECT count(*) FROM confirmed
$fn$;

REVOKE ALL ON FUNCTION facai.confirm_synced_mail_sent_copies(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.confirm_synced_mail_sent_copies(text,text,text,text) TO getrich_mail_sync;
