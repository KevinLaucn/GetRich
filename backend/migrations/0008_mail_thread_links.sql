-- Maintain a durable route ID for provider threads without syncing bodies.
CREATE FUNCTION facai.index_local_nylas_threads(app_id text, region text, grant_ref text, refs text[])
RETURNS TABLE (external_id text, local_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  IF coalesce(cardinality(refs), 0) NOT BETWEEN 1 AND 20 OR EXISTS (
    SELECT 1 FROM unnest(refs) AS ref WHERE coalesce(length(ref), 0) NOT BETWEEN 1 AND 1024
  ) THEN RAISE EXCEPTION 'Invalid thread references'; END IF;
  INSERT INTO facai.mail_threads (workspace_id, account_id, external_id)
    SELECT a.workspace_id, a.account_id, ref
    FROM facai.local_tracking_account(app_id, region, grant_ref) a CROSS JOIN unnest(refs) AS ref
    ORDER BY ref
    ON CONFLICT ON CONSTRAINT mail_threads_workspace_id_account_id_external_id_key DO NOTHING;
  RETURN QUERY SELECT t.external_id, t.id
    FROM facai.mail_threads t
    JOIN facai.local_tracking_account(app_id, region, grant_ref) a USING (workspace_id, account_id)
    WHERE t.external_id = ANY(refs);
END
$fn$;

CREATE FUNCTION facai.resolve_local_nylas_thread(app_id text, region text, thread_ref uuid)
RETURNS TABLE (grant_ref text, external_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.grant_id, t.external_id
  FROM facai.mail_threads t
  JOIN facai.mail_accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
  JOIN facai.workspaces w ON w.id = t.workspace_id
  WHERE t.id = thread_ref AND w.slug = 'studio' AND a.connector = 'nylas'
    AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
    AND a.provider_application_id = app_id AND a.provider_region = region
$fn$;

REVOKE ALL ON FUNCTION facai.index_local_nylas_threads(text,text,text,text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.resolve_local_nylas_thread(text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.index_local_nylas_threads(text,text,text,text[]),
  facai.resolve_local_nylas_thread(text,text,uuid) TO getrich_mail_app;
