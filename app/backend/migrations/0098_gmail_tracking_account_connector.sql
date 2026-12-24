-- Allow native Gmail accounts (in addition to legacy archived Nylas accounts)
-- in facai.local_tracking_account so read receipts, archive queries, and Web Push
-- deliveries resolve Gmail mailboxes without requiring connector = 'nylas'.
CREATE OR REPLACE FUNCTION facai.local_tracking_account(app_id text, region text, grant_ref text)
RETURNS TABLE(workspace_id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.workspace_id, a.id
  FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio' AND a.connector IN ('gmail', 'nylas') AND a.visibility = 'workspace'
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.provider_application_id = app_id
    AND a.provider_region = region AND a.grant_id = grant_ref
$fn$;

CREATE OR REPLACE FUNCTION facai.enqueue_automatic_mail_translation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  actor text;
BEGIN
  FOR actor IN
    SELECT p.subject FROM facai.mail_translation_preferences p
    JOIN facai.mail_messages m
      ON (m.workspace_id,m.account_id,m.id)=(NEW.workspace_id,NEW.account_id,NEW.message_id)
    JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(m.workspace_id,m.account_id)
    JOIN facai.workspaces w ON w.id=m.workspace_id
    WHERE p.enabled AND p.mode='automatic' AND m.message_at>=p.auto_since
      AND m.message_at<=statement_timestamp()+interval '5 minutes'
      AND m.direction='inbound' AND m.deleted_at IS NULL AND length(btrim(NEW.original_body))>0
      AND w.slug='studio' AND a.connector IN ('gmail', 'nylas') AND a.provider_application_id IS NOT NULL
      AND a.visibility='workspace' AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL
      AND facai.mail_translation_eligible(NEW.workspace_id,NEW.account_id,NEW.message_id)
  LOOP
    PERFORM facai.enqueue_mail_translation(NEW.workspace_id,NEW.account_id,NEW.message_id,
      actor,NEW.translation_revision,true,false);
  END LOOP;
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION facai.local_mail_translation_job_source(
  ref uuid, job uuid, token uuid, actor text, app_id text, region text
)
RETURNS TABLE(provider text, target_language text, body text, done boolean, too_large boolean, automatic boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT t.provider,t.target_language,
    CASE WHEN octet_length(b.original_body)<=262144 THEN b.original_body END,
    coalesce(t.result_job_id=t.job_id,false),octet_length(b.original_body)>262144,t.automatic
  FROM facai.mail_translations t
  JOIN facai.mail_translation_preferences p ON p.subject=t.subject AND p.revision=t.settings_revision
  JOIN facai.mail_message_bodies b USING (workspace_id,account_id,message_id)
  JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.id)=(t.workspace_id,t.account_id,t.message_id)
  JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(t.workspace_id,t.account_id)
  JOIN facai.workspaces w ON w.id=a.workspace_id
  JOIN facai.background_jobs j ON j.workspace_id='00000000-0000-0000-0000-000000000001' AND j.id=t.job_id
  WHERE t.id=ref AND t.job_id=job AND t.subject=actor AND j.queue='mail_translation'
    AND j.status='running' AND j.lease_token=token AND j.lease_until>statement_timestamp()
    AND p.enabled AND (NOT t.automatic OR (
      p.mode='automatic' AND m.direction='inbound' AND m.message_at>=p.auto_since
      AND facai.mail_translation_eligible(t.workspace_id,t.account_id,t.message_id)))
    AND t.source_revision IS NOT DISTINCT FROM b.translation_revision AND m.deleted_at IS NULL
    AND w.slug='studio' AND a.connector IN ('gmail', 'nylas') AND a.visibility='workspace'
    AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL
    AND a.provider_application_id=app_id AND a.provider_region=region
$fn$;
