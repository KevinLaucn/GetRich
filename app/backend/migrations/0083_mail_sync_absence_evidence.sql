-- A delayed detail repair must respect a confirmed tombstone, including
-- a signed deletion processed before an archive row was ever created.
CREATE FUNCTION facai.local_mail_confirmed_absences(
  app_id text, region text, grant_ref text, message_refs text[]
)
RETURNS TABLE(message_ref text, confirmed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT refs.ref, greatest(
    CASE WHEN m.deleted_at IS NOT NULL THEN coalesce(m.provider_observed_at,m.deleted_at) END,
    absent.observed_at
  )
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  CROSS JOIN unnest(message_refs) refs(ref)
  LEFT JOIN facai.mail_messages m ON
    (m.workspace_id,m.account_id,m.external_id)=(a.workspace_id,a.account_id,refs.ref)
  LEFT JOIN facai.mail_archive_absence absent ON
    (absent.workspace_id,absent.account_id,absent.external_id)=(a.workspace_id,a.account_id,refs.ref)
  WHERE m.deleted_at IS NOT NULL OR absent.observed_at IS NOT NULL
$fn$;

REVOKE ALL ON FUNCTION facai.local_mail_confirmed_absences(text,text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.local_mail_confirmed_absences(text,text,text,text[]) TO getrich_mail_sync;
