-- Account identity serialization must allow the KEY SHARE locks taken by
-- archive insertion foreign keys while a mailbox sync row is held.
CREATE OR REPLACE FUNCTION facai.gmail_request_manual_resync(ws uuid, acct uuid, expected_generation integer)
RETURNS boolean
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
  INSERT INTO facai.gmail_mailbox_sync AS sync(workspace_id,account_id,manual_resync_requested)
  VALUES(ws,acct,true)
  ON CONFLICT (workspace_id,account_id) DO UPDATE
  SET manual_resync_requested=CASE WHEN sync.baseline_history_id IS NOT NULL
      THEN sync.manual_resync_requested ELSE true END,updated_at=clock_timestamp();
  RETURN FOUND;
END
$fn$;
