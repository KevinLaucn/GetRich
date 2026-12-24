-- The Gmail profile total is an observation, never a synchronization watermark.
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN provider_messages_total bigint CHECK (provider_messages_total >= 0),
  ADD COLUMN provider_total_checked_at timestamptz;

-- Keep the released status function intact; the new API reads the additional
-- count in the same statement and applies the original scope restrictions.
CREATE FUNCTION facai.gmail_batch_sync_status_v2(application_id text, requested_accounts uuid[])
RETURNS TABLE (
  account_id uuid, auth_status text, sync_status text, manual_resync_requested boolean,
  synced_count bigint, data_revision bigint, last_full_sync_at timestamptz,
  last_history_sync_at timestamptz, history_id_text text, observed_text text,
  last_observed_at timestamptz, unresolved_bad bigint, last_error text,
  cache_invalidation_pending boolean, provider_messages_total bigint
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT st.*,s.provider_messages_total
  FROM facai.gmail_batch_sync_status(application_id,requested_accounts) st
  JOIN facai.mail_accounts a ON a.id=st.account_id AND a.provider_application_id=application_id
    AND a.connector='gmail' AND a.provider_region='google' AND a.visibility='workspace'
    AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL
  JOIN facai.workspaces w ON w.id=a.workspace_id AND w.slug='studio'
  LEFT JOIN facai.gmail_mailbox_sync s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.id)
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_batch_sync_status_v2(text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_batch_sync_status_v2(text,uuid[]) TO getrich_mail_app;

-- Authorization metadata, not OAuth tokens. The caller separately reads actual
-- stored scopes and checks the authorization generation before returning them.
CREATE FUNCTION facai.gmail_account_authorization_info(application_id text, target_account uuid)
RETURNS TABLE (workspace_id uuid, auth_generation integer, bound_at timestamptz, oauth_changed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.workspace_id,a.auth_generation,a.gmail_bound_at,a.gmail_oauth_changed_at
  FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id=a.workspace_id
  WHERE a.id=target_account AND w.slug='studio' AND a.connector='gmail'
    AND a.provider_region='google' AND a.provider_application_id=application_id
    AND a.visibility='workspace' AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_account_authorization_info(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_account_authorization_info(text,uuid) TO getrich_mail_app;
