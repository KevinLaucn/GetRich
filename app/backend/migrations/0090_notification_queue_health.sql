-- Scope the bounded alert history lookup to the logged-in owner/workbench.
CREATE INDEX notification_mail_health_owner
ON facai.notification_events (workspace_scope, recipient_subject, created_at DESC)
WHERE kind = 'mail_new';

CREATE INDEX background_jobs_critical_mail_notice_due
ON facai.background_jobs (workspace_id, next_run_at, id)
WHERE queue = 'notifications' AND job_type = 'deliver_notification' AND status = 'pending'
  AND (dedupe_key LIKE 'mail_health:send_failed:%' OR dedupe_key LIKE 'mail_health:send_issue:%');

-- Use the same workspace, connected-grant, retry and provider-cooldown
-- boundaries as claim_nylas_webhook. A job becomes overdue only after the
-- latest of those gates has remained open for two minutes.
CREATE FUNCTION facai.has_overdue_nylas_webhooks(app_id text, region text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM facai.nylas_webhook_jobs j
    JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(j.workspace_id,j.account_id)
    JOIN facai.workspaces w ON w.id=a.workspace_id
    LEFT JOIN facai.nylas_webhook_grant_cooldown c
      ON (c.workspace_id,c.account_id)=(j.workspace_id,j.account_id)
    WHERE w.slug='studio' AND a.connector='nylas' AND a.owner_user_id IS NULL AND a.visibility='workspace'
      AND a.disconnected_at IS NULL AND a.provider_application_id=app_id AND a.provider_region=region
      AND j.finished_at IS NULL AND j.available_at<=statement_timestamp()-interval '2 minutes'
      AND (j.lease_until IS NULL OR j.lease_until<=statement_timestamp()-interval '2 minutes')
      AND (c.until_at IS NULL OR c.until_at<=statement_timestamp()-interval '2 minutes')
  )
$fn$;
REVOKE ALL ON FUNCTION facai.has_overdue_nylas_webhooks(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.has_overdue_nylas_webhooks(text,text) TO getrich_mail_app;
