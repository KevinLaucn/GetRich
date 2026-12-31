-- Keep the mailbox locks and disconnect semantics of 0133. Only an
-- unclaimed Gmail envelope with positive pre-submission evidence is safe
-- to release. A claimed/uncertain delivery still requires reconciliation.
CREATE OR REPLACE FUNCTION facai.gmail_disconnect_account(target_grant_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  ws uuid;
  acct uuid;
BEGIN
  SELECT w.id INTO STRICT ws FROM facai.workspaces w WHERE w.slug = 'studio';
  PERFORM pg_advisory_xact_lock(hashtextextended('getrich-gmail-identity:' || ws::text, 0));

  SELECT a.id INTO acct
  FROM facai.mail_accounts a
  WHERE a.workspace_id = ws
    AND a.connector = 'gmail'
    AND a.grant_id = target_grant_id
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE facai.mail_accounts
  SET disconnected_at = clock_timestamp(),
      auth_status = 'disconnected',
      reauth_reason = 'user_disconnected',
      auth_generation = auth_generation + 1
  WHERE workspace_id = ws AND id = acct;

  DELETE FROM facai.gmail_oauth_credentials
  WHERE workspace_id = ws AND account_id = acct;

  UPDATE facai.gmail_mailbox_sync
  SET watch_expiration = NULL,
      watch_topic = NULL,
      watch_client_id = NULL,
      watch_generation = watch_generation + 1,
      sync_lease_token = NULL,
      sync_lease_until = NULL,
      sync_status = 'auth_blocked',
      bootstrap_page_token = NULL,
      scan_page_token = NULL,
      baseline_history_id = NULL,
      scan_generation = scan_generation + 1,
      history_page_token = NULL,
      history_target_id = NULL,
      updated_at = clock_timestamp()
  WHERE workspace_id = ws AND account_id = acct;

  UPDATE facai.background_jobs
  SET status = CASE
        WHEN job_type = 'mail.send' AND status = 'pending' AND attempts = 0
          AND mail_submission_started IS NOT TRUE
          AND payload->>'provider' = 'gmail' AND payload->>'submissionPhase' = 'pending'
          AND payload->>'accountUuid' = acct::text
          AND NOT (payload ?| ARRAY['gmailMessageId','provider_message_id','sent_copy_confirmed_at'])
        THEN 'cancelled' ELSE 'blocked' END,
      payload = payload - 'rawMimeB64' - 'payload' - 'archive_snapshot',
      lease_token = NULL,
      lease_until = NULL,
      next_run_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE workspace_id = '00000000-0000-0000-0000-000000000001'
    AND queue = 'mail_send'
    AND job_type IN ('mail.send', 'mail.send_followup')
    AND status IN ('pending', 'running')
    AND payload->>'account_id' = target_grant_id;

  RETURN true;
END
$fn$;

-- Repair only positively identified prior disconnects. The existing staged
-- attachment trigger releases bindings on cancellation, and draft admission
-- no longer counts the cancelled claim. Never move files to another grant.
UPDATE facai.background_jobs j
SET status = 'cancelled', updated_at = clock_timestamp(),
    payload = j.payload - 'rawMimeB64' - 'recipientEmails' - 'fromEmail'
FROM facai.mail_accounts a
WHERE j.workspace_id = '00000000-0000-0000-0000-000000000001'
  AND j.queue = 'mail_send' AND j.job_type = 'mail.send' AND j.status = 'blocked'
  AND j.attempts = 0 AND j.mail_submission_started IS NOT TRUE
  AND j.payload->>'provider' = 'gmail' AND j.payload->>'submissionPhase' = 'pending'
  AND NOT (j.payload ?| ARRAY['gmailMessageId','provider_message_id','sent_copy_confirmed_at'])
  AND a.connector = 'gmail' AND a.id::text = j.payload->>'accountUuid'
  AND a.workspace_id = (SELECT id FROM facai.workspaces WHERE slug = 'studio')
  AND a.grant_id = j.payload->>'account_id'
  AND jsonb_typeof(j.payload->'authGeneration') = 'number'
  AND (j.payload->'authGeneration') < to_jsonb(a.auth_generation);
