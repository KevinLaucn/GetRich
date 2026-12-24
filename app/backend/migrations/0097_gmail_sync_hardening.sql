-- Harden Gmail incremental sync state:
-- 1. Separate processed_history_id (authoritative persisted watermark) from
--    observed_latest_history_id (upstream target from Pub/Sub, watch, getProfile).
-- 2. Use numeric(20, 0) to losslessly store full unsigned 64-bit Gmail history IDs.
-- 3. Add sync_lease_token / sync_lease_until for multi-worker / stale-worker CAS protection.
-- 4. Support explicit 'repair_needed' and 'rate_limited' sync statuses.

ALTER TABLE facai.gmail_mailbox_sync
  ALTER COLUMN history_id TYPE numeric(20, 0) USING history_id::numeric(20, 0),
  ADD COLUMN IF NOT EXISTS observed_latest_history_id numeric(20, 0),
  ADD COLUMN IF NOT EXISTS last_observed_at timestamptz,
  ADD COLUMN IF NOT EXISTS sync_lease_token uuid,
  ADD COLUMN IF NOT EXISTS sync_lease_until timestamptz;

ALTER TABLE facai.gmail_mailbox_sync
  DROP CONSTRAINT IF EXISTS gmail_mailbox_sync_sync_status_check;

ALTER TABLE facai.gmail_mailbox_sync
  ADD CONSTRAINT gmail_mailbox_sync_sync_status_check
  CHECK (sync_status IN (
    'idle',
    'bootstrapping',
    'syncing',
    'repair_needed',
    'rate_limited',
    'history_expired',
    'auth_blocked',
    'error'
  ));

ALTER TABLE facai.gmail_pubsub_notifications
  ALTER COLUMN history_id TYPE numeric(20, 0) USING history_id::numeric(20, 0);

ALTER TABLE facai.mail_messages
  ALTER COLUMN gmail_history_id TYPE numeric(20, 0) USING gmail_history_id::numeric(20, 0);

CREATE FUNCTION facai.gmail_message_sync_snapshot(ws uuid, acct uuid, ext_id text)
RETURNS TABLE (message_exists boolean, deleted_at timestamptz, gmail_label_ids text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT true, m.deleted_at, m.gmail_label_ids
  FROM facai.mail_messages m
  WHERE m.workspace_id = ws AND m.account_id = acct AND m.external_id = ext_id
  LIMIT 1
$fn$;

REVOKE ALL ON FUNCTION facai.gmail_message_sync_snapshot(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_message_sync_snapshot(uuid, uuid, text) TO getrich_mail_app, getrich_mail_sync;
