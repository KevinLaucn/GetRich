-- An outbox lookup is limited to one submitting account and currently bound mailbox.
-- No message content is indexed or made visible by this projection.
CREATE INDEX background_mail_send_history_scope
ON facai.background_jobs (
  workspace_id, (payload->>'owner_scope'), (payload->>'app_id'),
  (payload->>'region'), (payload->>'account_id'), updated_at DESC, id DESC
)
WHERE queue = 'mail_send' AND job_type = 'mail.send' AND payload ? 'owner_scope';
