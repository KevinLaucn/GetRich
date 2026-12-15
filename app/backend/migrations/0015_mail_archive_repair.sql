-- A present ID is complete only when this exact bound mailbox has a live message
-- and its original body. Other mailboxes and metadata-only rows cannot mask gaps.
CREATE OR REPLACE FUNCTION facai.local_mail_archive_message_refs(app_id text, region text, grant_ref text, refs text[])
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT m.external_id FROM facai.local_tracking_account(app_id,region,grant_ref) n
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  JOIN facai.mail_message_bodies b ON b.workspace_id=m.workspace_id AND b.account_id=m.account_id AND b.message_id=m.id
  WHERE m.external_id = ANY(refs) AND m.deleted_at IS NULL
$fn$;
