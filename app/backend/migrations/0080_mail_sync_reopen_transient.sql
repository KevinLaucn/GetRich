-- Old workers marked every eighth retry terminal. Resume those transient
-- checkpoints after their existing cooldown; keep revoked grants terminal.
UPDATE facai.mail_sync_state
SET checkpoint = (checkpoint - 'finishedAt') || '{"state":"retrying","attempts":0}'::jsonb
WHERE sync_scope = 'nylas-archive-v1'
  AND checkpoint->>'state' = 'failed'
  AND checkpoint->>'error' IN (
    'provider_limit', 'provider_rejected', 'provider_unavailable',
    'invalid_response', 'mail_cursor_expired', 'storage_error'
  );
