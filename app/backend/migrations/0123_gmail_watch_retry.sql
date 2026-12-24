-- Watch failure is independent of History synchronization. Preserve the last
-- successful Watch evidence while scheduling a retry for a specific intent.
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN watch_retry_at timestamptz,
  ADD COLUMN watch_retry_key text,
  ADD COLUMN watch_retry_generation integer;
