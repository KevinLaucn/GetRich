-- Count the same active messages as the archive's all-mail view, not saved bodies.
-- No row means the archive has not yet completed an initial full pass.
CREATE FUNCTION facai.local_mail_archive_visible_total(app_id text, region text, grant_ref text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT (
    SELECT count(*) FROM facai.mail_messages m
    WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id)
      AND m.deleted_at IS NULL
  )
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_sync_state s USING (workspace_id,account_id)
  WHERE s.sync_scope='nylas-archive-v1' AND s.last_success_at IS NOT NULL
$fn$;

REVOKE ALL ON FUNCTION facai.local_mail_archive_visible_total(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.local_mail_archive_visible_total(text,text,text) TO getrich_mail_app;
