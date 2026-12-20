-- Late delivery failures must be selected before the outbox's seven-day job
-- filter and row limit. Keep original send time/acceptance immutable.
CREATE FUNCTION facai.recent_nylas_outbox_bounces(app_id text, region text, grant_ref text, owner_ref text)
RETURNS TABLE (job_id uuid, smtp_code smallint, reported_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT j.id, f.smtp_code, f.reported_at
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.nylas_mail_delivery_failures f USING (workspace_id,account_id)
  JOIN facai.background_jobs j ON j.workspace_id='00000000-0000-0000-0000-000000000001'
    AND j.queue='mail_send' AND j.job_type='mail.send' AND j.status='succeeded'
    AND (j.payload->>'app_id',j.payload->>'region',j.payload->>'account_id')=(app_id,region,grant_ref)
    AND j.payload->>'provider_message_id'=f.provider_message_id
    AND j.payload ? 'owner_scope' AND j.payload->>'owner_scope'=owner_ref
  WHERE f.reported_at >= statement_timestamp()-interval '7 days'
  ORDER BY f.reported_at DESC,j.id DESC LIMIT 41
$fn$;
REVOKE ALL ON FUNCTION facai.recent_nylas_outbox_bounces(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.recent_nylas_outbox_bounces(text,text,text,text) TO getrich_mail_app;
