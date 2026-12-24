-- A mailbox-specific durable wake is independent of provider configuration.
-- NULL means no request; the timestamp is also the compare-and-set identity.
ALTER TABLE facai.gmail_mailbox_sync ADD COLUMN sync_requested_at timestamptz;
CREATE INDEX gmail_mailbox_sync_requested_idx
  ON facai.gmail_mailbox_sync (sync_requested_at, account_id)
  WHERE sync_requested_at IS NOT NULL;

CREATE FUNCTION facai.gmail_request_targeted_sync(
  ws uuid, acct uuid, expected_generation integer, full_scan boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  PERFORM 1 FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id=a.workspace_id
  WHERE a.workspace_id=ws AND a.id=acct AND w.slug='studio'
    AND a.connector='gmail' AND a.auth_status='active' AND a.disconnected_at IS NULL
    AND a.visibility='workspace' AND a.owner_user_id IS NULL
    AND a.auth_generation=expected_generation
  FOR NO KEY UPDATE OF a;
  IF NOT FOUND THEN RETURN false; END IF;
  IF full_scan AND NOT facai.gmail_request_manual_resync(ws,acct,expected_generation)
  THEN RETURN false; END IF;
  INSERT INTO facai.gmail_mailbox_sync AS s (workspace_id,account_id,sync_requested_at)
    VALUES (ws,acct,clock_timestamp())
  ON CONFLICT (workspace_id,account_id) DO UPDATE SET
    sync_requested_at=clock_timestamp();
  RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_request_targeted_sync(uuid,uuid,integer,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_request_targeted_sync(uuid,uuid,integer,boolean) TO getrich_mail_app;

-- Restrict the indexed due queue to the same workspace identities as ordinary
-- listing. Avoid scanning all authorized mailboxes just to discover a wake.
CREATE FUNCTION facai.gmail_due_sync_requests(excluded uuid[])
RETURNS TABLE (
 account_id uuid, grant_id text, email text, auth_status text,
 reauth_reason text, sender_name text, signature_html text, reply_to text,
 aliases text[], default_new_signature boolean, default_reply_signature boolean
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 SELECT a.id,a.grant_id,a.address,a.auth_status,a.reauth_reason,
        a.sender_display_name,a.signature_html,a.reply_to,a.send_aliases,
        a.default_new_signature,a.default_reply_signature
 FROM facai.gmail_mailbox_sync s
 JOIN facai.mail_accounts a ON a.id=s.account_id AND a.workspace_id=s.workspace_id
 JOIN facai.workspaces w ON w.id=a.workspace_id
 WHERE s.sync_requested_at <= statement_timestamp()
   AND (s.cooldown_until IS NULL OR s.cooldown_until <= statement_timestamp())
   AND (s.sync_lease_until IS NULL OR s.sync_lease_until <= statement_timestamp())
   AND NOT (a.id = ANY(excluded))
   AND w.slug='studio' AND a.connector='gmail' AND a.auth_status='active'
   AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility='workspace'
 ORDER BY s.sync_requested_at,a.id LIMIT 64
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_due_sync_requests(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_due_sync_requests(uuid[]) TO getrich_mail_sync,getrich_mail_app;
