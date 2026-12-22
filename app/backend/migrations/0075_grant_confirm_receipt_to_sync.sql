-- mail_worker connects as getrich_mail_sync and calls confirm_local_mail_receipt
-- after Nylas accepts a send; 0007 only granted EXECUTE to getrich_mail_app.
GRANT EXECUTE ON FUNCTION facai.confirm_local_mail_receipt(text, text, text, text, text, text)
  TO getrich_mail_sync;

-- Backfill unlinked receipts whose mail.send job already recorded a provider_message_id.
UPDATE facai.mail_read_receipts r
SET
  provider_message_id = j.payload->>'provider_message_id',
  provider_thread_id = coalesce(
    nullif(r.provider_thread_id, ''),
    nullif(j.payload->>'provider_thread_id', ''),
    nullif(j.payload->>'thread_id', ''),
    m.thread_ext_id
  ),
  sent_at = coalesce(r.sent_at, j.updated_at)
FROM facai.background_jobs j
LEFT JOIN LATERAL (
  SELECT t.external_id AS thread_ext_id
  FROM facai.mail_messages mm
  JOIN facai.mail_threads t
    ON t.workspace_id = mm.workspace_id
   AND t.account_id = mm.account_id
   AND t.id = mm.thread_id
  WHERE mm.workspace_id = j.workspace_id
    AND mm.external_id = j.payload->>'provider_message_id'
    AND mm.deleted_at IS NULL
  LIMIT 1
) m ON true
WHERE j.workspace_id = r.workspace_id
  AND j.queue = 'mail_send'
  AND j.job_type = 'mail.send'
  AND j.status = 'succeeded'
  AND r.provider_message_id IS NULL
  AND r.token_digest = j.payload->>'prepared_digest'
  AND nullif(j.payload->>'provider_message_id', '') IS NOT NULL;
