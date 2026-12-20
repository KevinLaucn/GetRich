-- Backfill data minimization for legacy mail sends. Keep the mailbox and
-- request correlation, terminal status and timestamps; remove the provider
-- submission envelope (recipients including Bcc, body and Base64 attachments).
-- Pending/running sends still need the envelope. Other job types are untouched.
UPDATE facai.background_jobs
SET payload = payload - 'payload'
WHERE queue = 'mail_send'
  AND job_type = 'mail.send'
  AND status IN ('succeeded', 'failed', 'blocked', 'cancelled')
  AND jsonb_typeof(payload) = 'object'
  AND payload ? 'payload';
