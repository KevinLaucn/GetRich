-- Return one statement snapshot of status for the already-resolved Gmail
-- mailboxes. Scope is checked again in SQL to reject a disconnected/rebound
-- mailbox between the opaque-ID directory read and this statement.
CREATE FUNCTION facai.gmail_batch_sync_status(application_id text, requested_accounts uuid[])
RETURNS TABLE (
  account_id uuid, auth_status text, sync_status text, manual_resync_requested boolean,
  synced_count bigint, data_revision bigint, last_full_sync_at timestamptz,
  last_history_sync_at timestamptz, history_id_text text, observed_text text,
  last_observed_at timestamptz, unresolved_bad bigint, last_error text,
  cache_invalidation_pending boolean
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  WITH scoped AS MATERIALIZED (
    SELECT a.workspace_id, a.id, a.auth_status
    FROM facai.mail_accounts a
    JOIN facai.workspaces w ON w.id=a.workspace_id
    WHERE cardinality(requested_accounts) BETWEEN 1 AND 16
      AND a.id=ANY(requested_accounts) AND w.slug='studio'
      AND a.connector='gmail' AND a.visibility='workspace'
      AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL
      AND a.provider_application_id=application_id AND a.provider_region='google'
  ), bodies AS (
    SELECT a.workspace_id,a.id AS account_id,count(*) AS total
    FROM scoped a
    JOIN facai.mail_message_bodies b ON (b.workspace_id,b.account_id)=(a.workspace_id,a.id)
    JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.id)=(b.workspace_id,b.account_id,b.message_id)
    WHERE m.deleted_at IS NULL
    GROUP BY a.workspace_id,a.id
  ), bad AS (
    SELECT a.workspace_id,a.id AS account_id,count(*) AS total
    FROM scoped a
    JOIN facai.gmail_bad_messages b ON (b.workspace_id,b.account_id)=(a.workspace_id,a.id)
    WHERE b.resolved_at IS NULL
    GROUP BY a.workspace_id,a.id
  )
  SELECT a.id,a.auth_status,s.sync_status,coalesce(s.manual_resync_requested,false),
    coalesce(b.total,0),coalesce((extract(epoch FROM c.changed_at)*1000000)::bigint,0),
    s.last_full_sync_at,s.last_history_sync_at,s.history_id::text,s.observed_latest_history_id::text,
    s.last_observed_at,CASE WHEN s.account_id IS NOT NULL THEN coalesce(bad.total,0) END,s.last_error,
    (c.changed_at IS NOT NULL AND (c.cache_ack_at IS NULL OR c.cache_ack_at<c.changed_at))
  FROM scoped a
  LEFT JOIN facai.gmail_mailbox_sync s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.id)
  LEFT JOIN facai.desktop_mail_clock c ON (c.workspace_id,c.account_id)=(a.workspace_id,a.id)
  LEFT JOIN bodies b ON (b.workspace_id,b.account_id)=(a.workspace_id,a.id)
  LEFT JOIN bad ON (bad.workspace_id,bad.account_id)=(a.workspace_id,a.id)
$fn$;

REVOKE ALL ON FUNCTION facai.gmail_batch_sync_status(text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_batch_sync_status(text,uuid[]) TO getrich_mail_app;
