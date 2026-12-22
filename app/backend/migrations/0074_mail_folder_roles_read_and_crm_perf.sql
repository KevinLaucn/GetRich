-- Read persisted folder role mappings for cold-start cache hydration without
-- hitting Nylas folders API repeatedly, and add covering indexes for CRM mail
-- thread/attachment lookups.
CREATE OR REPLACE FUNCTION facai.read_local_mail_folder_roles(
  app_id text,
  region text,
  grant_ref text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  result jsonb;
BEGIN
  SELECT a.workspace_id, a.account_id INTO ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;
  IF NOT FOUND THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object('id', f.external_id, 'attributes', f.attributes)
      ORDER BY f.external_id
    ),
    '[]'::jsonb
  )
  INTO result
  FROM facai.mail_folders f
  WHERE f.workspace_id = ws
    AND f.account_id = acct
    AND cardinality(f.attributes) > 0;

  RETURN COALESCE(result, '[]'::jsonb);
END
$fn$;

REVOKE ALL ON FUNCTION facai.read_local_mail_folder_roles(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_local_mail_folder_roles(text, text, text) TO getrich_mail_app, getrich_mail_sync;

-- Covering index for per-thread message summary in CRM mail pagination
CREATE INDEX IF NOT EXISTS mail_messages_thread_active_summary
  ON facai.mail_messages (workspace_id, account_id, thread_id, message_at DESC, id DESC)
  INCLUDE (snippet, unread, starred)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS mail_attachments_workspace_message
  ON facai.mail_attachments (workspace_id, message_id);
