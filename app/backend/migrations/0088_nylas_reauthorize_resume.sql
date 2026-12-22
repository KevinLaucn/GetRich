CREATE FUNCTION facai.reopen_auth_blocked_mail_archive(checkpoint jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
  SELECT (checkpoint-'nextAt'-'error'-'finishedAt'-'mailTransportFailedAt'-'reauthorizedLease')
    || '{"state":"retrying","attempts":0}'::jsonb
$fn$;
REVOKE ALL ON FUNCTION facai.reopen_auth_blocked_mail_archive(jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.upsert_local_nylas_binding(
  app_id text, region text, account_grant text, account_email text, account_provider text
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE ws uuid; acct uuid;
BEGIN
  IF coalesce(app_id, '') !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$'
    OR coalesce(region, '') NOT IN ('us', 'eu')
    OR char_length(coalesce(account_grant, '')) NOT BETWEEN 1 AND 1024
    OR char_length(coalesce(account_email, '')) NOT BETWEEN 3 AND 254
    OR position('@' IN account_email) < 2
    OR coalesce(account_provider, '') !~ '^[a-zA-Z0-9_-]{1,64}$'
  THEN RAISE EXCEPTION 'Invalid mailbox binding'; END IF;

  INSERT INTO facai.mail_accounts AS a
    (workspace_id, address, provider, connector, grant_id, visibility, provider_application_id, provider_region)
  SELECT w.id, account_email, account_provider, 'nylas', account_grant, 'workspace', app_id, region
  FROM facai.workspaces w WHERE w.slug = 'studio'
  ON CONFLICT (workspace_id, connector, grant_id) DO UPDATE SET
    address = EXCLUDED.address, provider = EXCLUDED.provider
  WHERE a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.provider_application_id = EXCLUDED.provider_application_id
    AND a.provider_region = EXCLUDED.provider_region
  RETURNING a.workspace_id,a.id INTO ws,acct;
  IF NOT FOUND THEN RAISE EXCEPTION 'Mailbox binding unavailable for this installation'; END IF;

  -- The caller has completed OAuth and verified the SAME provider binding.
  -- If a page is leased, allow only that lease's stale auth failure to be
  -- disproved; do not clear a transport or rate-limit cooldown.
  UPDATE facai.mail_sync_state s
  SET checkpoint=CASE
    WHEN s.checkpoint->>'state'='failed' AND s.checkpoint->>'error'='provider_auth'
      THEN facai.reopen_auth_blocked_mail_archive(s.checkpoint)
    ELSE s.checkpoint || jsonb_build_object('reauthorizedLease',s.checkpoint->>'lease')
  END
  WHERE (s.workspace_id,s.account_id,s.sync_scope)=(ws,acct,'nylas-archive-v1')
    AND ((s.checkpoint->>'state'='failed' AND s.checkpoint->>'error'='provider_auth')
      OR s.checkpoint->>'lease' IS NOT NULL);
END
$fn$;

CREATE OR REPLACE FUNCTION facai.commit_local_mail_archive(
  app_id text, region text, grant_ref text, lease text, next_state jsonb
)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH affected AS (
    UPDATE facai.mail_sync_state s
    SET checkpoint=CASE WHEN s.checkpoint->>'reauthorizedLease'=lease
      AND next_state->>'state'='failed' AND next_state->>'error'='provider_auth'
      THEN facai.reopen_auth_blocked_mail_archive(next_state)
      ELSE next_state-'reauthorizedLease' END,
      last_success_at=coalesce((next_state->>'lastCompletedAt')::timestamptz,s.last_success_at)
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    WHERE (s.workspace_id,s.account_id,s.sync_scope)=(a.workspace_id,a.account_id,'nylas-archive-v1')
      AND s.checkpoint->>'lease'=lease RETURNING 1
  ) SELECT EXISTS(SELECT 1 FROM affected)
$fn$;
