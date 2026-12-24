-- Preserve order of opposing label intents within one mailbox, while allowing
-- unrelated mailboxes and the send queue to proceed independently.
CREATE INDEX IF NOT EXISTS background_jobs_mail_mutation_order_idx
ON facai.background_jobs(workspace_id, queue, subject_ref, created_at, id)
WHERE queue = 'mail_mutations' AND status IN ('pending', 'running');

-- Async terminal failure intake is bounded and does not scan sent histories.
CREATE INDEX IF NOT EXISTS background_jobs_mail_mutation_notice_idx
ON facai.background_jobs(workspace_id, (payload->>'ownerScope'), updated_at, id)
WHERE queue = 'mail_mutations' AND job_type = 'mail.mutate'
  AND status IN ('failed','blocked') AND payload->>'noticeEmitted' IS DISTINCT FROM 'true';
CREATE INDEX IF NOT EXISTS background_jobs_mutation_notice_delivery_idx
ON facai.background_jobs(workspace_id, next_run_at, id)
WHERE queue='notifications' AND status='pending'
  AND dedupe_key LIKE 'mail_health:mutation_failed:%';
