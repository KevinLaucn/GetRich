-- Latest received date among locally saved inbound messages, not the time
-- a History check ran. Use the existing partial mailbox/date index and the
-- same scoped snapshot; do not add provider requests or a second poller.
CREATE FUNCTION facai.gmail_batch_sync_status_v3(application_id text, requested_accounts uuid[])
RETURNS TABLE (
  account_id uuid, auth_status text, sync_status text, manual_resync_requested boolean,
  synced_count bigint, data_revision bigint, last_full_sync_at timestamptz,
  last_history_sync_at timestamptz, history_id_text text, observed_text text,
  last_observed_at timestamptz, unresolved_bad bigint, last_error text,
  cache_invalidation_pending boolean, provider_messages_total bigint, last_received_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT st.*,latest.message_at
  FROM facai.gmail_batch_sync_status_v2(application_id,requested_accounts) st
  JOIN facai.mail_accounts a ON a.id=st.account_id AND a.provider_application_id=application_id
    AND a.connector='gmail' AND a.provider_region='google' AND a.visibility='workspace'
    AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL
  LEFT JOIN LATERAL (
    SELECT m.message_at
    FROM facai.mail_messages m
    WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.id)
      AND m.direction='inbound' AND m.deleted_at IS NULL AND m.message_at IS NOT NULL
      AND NOT ('DRAFT'=ANY(coalesce(m.gmail_label_ids,ARRAY[]::text[])))
      AND EXISTS (
        SELECT 1 FROM facai.mail_message_bodies b
        WHERE (b.workspace_id,b.account_id,b.message_id)=(m.workspace_id,m.account_id,m.id)
      )
    ORDER BY m.message_at DESC
    LIMIT 1
  ) latest ON true
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_batch_sync_status_v3(text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_batch_sync_status_v3(text,uuid[]) TO getrich_mail_app;
