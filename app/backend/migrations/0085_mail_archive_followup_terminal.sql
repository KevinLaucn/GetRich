-- Correct false "archive pending" for previously ended jobs. The accepted
-- send remains successful; this only repairs its independent archive result.
UPDATE facai.background_job_runs r
SET error_code=CASE WHEN f.status='failed' THEN 'mail_sent_archive_failed' END
FROM facai.background_jobs f
JOIN facai.background_jobs parent ON parent.workspace_id=f.workspace_id
 AND parent.id::text=f.payload->>'send_job_id'
WHERE f.queue='mail_send' AND f.job_type='mail.send_followup'
 AND f.status IN ('failed','succeeded') AND jsonb_typeof(f.payload->'archive_target')='object'
 AND parent.queue=f.queue AND parent.job_type='mail.send' AND parent.status='succeeded'
 AND r.workspace_id=parent.workspace_id AND r.job_id=parent.id AND r.attempt=parent.attempts
 AND r.status='succeeded' AND r.error_code='mail_sent_archive_pending';
