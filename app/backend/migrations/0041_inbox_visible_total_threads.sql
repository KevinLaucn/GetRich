-- Align sidebar visible total with list_local_mail_threads ('inbox') by counting distinct threads instead of raw messages.
CREATE OR REPLACE FUNCTION facai.local_mail_archive_visible_total(app_id text, region text, grant_ref text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT (
    SELECT count(DISTINCT m.thread_id) FROM facai.mail_messages m
    WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id)
      AND m.deleted_at IS NULL
      AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
      )
  )
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
  JOIN facai.mail_sync_state s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)
  WHERE s.sync_scope='nylas-archive-v1' AND s.last_success_at IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM facai.mail_folders f WHERE (f.workspace_id,f.account_id)=(a.workspace_id,a.account_id)
        AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
    )
$fn$;

REVOKE ALL ON FUNCTION facai.local_mail_archive_visible_total(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.local_mail_archive_visible_total(text, text, text) TO getrich_mail_app;
