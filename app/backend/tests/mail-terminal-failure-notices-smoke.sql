BEGIN;
DO $test$
DECLARE
  ws constant uuid := '00000000-0000-0000-0000-000000000001';
  scope constant jsonb := '{"app_id":"failure-notice-app","region":"us","owner_scope":"fixture-owner"}';
BEGIN
  INSERT INTO facai.background_jobs
    (workspace_id,queue,job_type,subject_ref,dedupe_key,status,payload)
  VALUES
    (ws,'mail_send','mail.send','historical','notice-history','failed',scope),
    (ws,'mail_send','mail.send','retry then fail','notice-retry','pending',scope),
    (ws,'mail_send','mail.send','cancelled','notice-cancel','pending',scope),
    (ws,'mail_send','mail.send','uncertain','notice-blocked','pending',scope),
    (ws,'mail_send','mail.send','success','notice-success','pending',scope),
    (ws,'mail_send','mail.send','legacy','notice-ownerless','pending','{}'),
    (ws,'mail_send','mail.send','unadmitted','notice-unadmitted','pending',
      scope || '{"not_admitted":true}'),
    (ws,'mail_send','mail.send_followup','followup','notice-followup','pending',scope);
  UPDATE facai.background_jobs SET status = 'running'
    WHERE dedupe_key IN ('notice-retry','notice-blocked','notice-success');
  UPDATE facai.background_jobs
    SET status = CASE dedupe_key
      WHEN 'notice-retry' THEN 'pending'
      WHEN 'notice-blocked' THEN 'blocked'
      WHEN 'notice-success' THEN 'succeeded'
      WHEN 'notice-cancel' THEN 'cancelled'
      ELSE 'failed'
    END, lease_until = NULL, lease_token = NULL
    WHERE dedupe_key IN ('notice-retry','notice-blocked','notice-success','notice-cancel',
                        'notice-ownerless','notice-unadmitted','notice-followup');
  IF EXISTS(SELECT FROM facai.background_jobs
      WHERE dedupe_key LIKE 'notice-%' AND mail_failure_notice_pending) THEN
    RAISE EXCEPTION 'nonterminal, history, or unscoped mail produced a notice';
  END IF;

  UPDATE facai.background_jobs SET status = 'failed' WHERE dedupe_key = 'notice-retry';
  IF NOT EXISTS(SELECT FROM facai.background_jobs
      WHERE dedupe_key = 'notice-retry' AND mail_failure_notice_pending) THEN
    RAISE EXCEPTION 'terminal send failure did not durably mark a notice';
  END IF;

  UPDATE facai.background_jobs SET mail_failure_notice_pending = false
    WHERE dedupe_key = 'notice-retry';
  UPDATE facai.background_jobs SET status = 'failed', updated_at = now()
    WHERE dedupe_key = 'notice-retry';
  IF EXISTS(SELECT FROM facai.background_jobs
      WHERE dedupe_key = 'notice-retry' AND mail_failure_notice_pending) THEN
    RAISE EXCEPTION 'a subsequent update on a terminal job repeated the notice';
  END IF;
END
$test$;
ROLLBACK;
