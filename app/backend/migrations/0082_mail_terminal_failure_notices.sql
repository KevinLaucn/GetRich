-- Track transitions, not a time-based scan of failed mail: upgrading or
-- pruning old notification history must not re-alert any historical job.
ALTER TABLE facai.background_jobs
  ADD COLUMN mail_failure_notice_pending boolean NOT NULL DEFAULT false;

CREATE FUNCTION facai.mark_mail_terminal_failure_notice() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.mail_failure_notice_pending := true;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER mark_mail_terminal_failure_notice
BEFORE UPDATE OF status ON facai.background_jobs
FOR EACH ROW WHEN (
  OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'failed'
  AND NEW.queue = 'mail_send' AND NEW.job_type = 'mail.send'
  AND COALESCE(NEW.payload->>'owner_scope', '') <> ''
  AND COALESCE(NEW.payload->>'not_admitted', 'false') <> 'true'
)
EXECUTE FUNCTION facai.mark_mail_terminal_failure_notice();

CREATE INDEX mail_terminal_failure_notice_pending
ON facai.background_jobs (
  workspace_id, (payload->>'owner_scope'), (payload->>'app_id'),
  (payload->>'region'), updated_at, id
)
WHERE mail_failure_notice_pending AND status = 'failed'
  AND queue = 'mail_send' AND job_type = 'mail.send';
