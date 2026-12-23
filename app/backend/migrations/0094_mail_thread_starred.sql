-- Mirror a provider-confirmed thread star without inventing headers or replacing labels.
CREATE FUNCTION facai.patch_local_mail_thread_starred(
  app_id text, region text, grant_ref text, provider_thread text,
  observed timestamptz, next_starred boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE ws uuid; acct uuid;
BEGIN
  SELECT a.workspace_id, a.account_id INTO ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  WITH scoped AS (
    SELECT m.id, m.provider_observed_at,
           bool_or(m.starred) OVER () AS has_star,
           row_number() OVER (ORDER BY m.message_at DESC NULLS LAST, m.id DESC) AS ordinal
    FROM facai.mail_threads t
    JOIN facai.mail_messages m
      ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    WHERE t.workspace_id = ws AND t.account_id = acct AND t.external_id = provider_thread
      AND m.deleted_at IS NULL
  )
  UPDATE facai.mail_messages m
  SET starred = next_starred, provider_observed_at = observed
  FROM scoped s
  WHERE (m.workspace_id, m.account_id, m.id) = (ws, acct, s.id)
    AND (s.provider_observed_at IS NULL OR s.provider_observed_at <= observed)
    AND m.starred IS DISTINCT FROM next_starred
    -- Local lists use any starred message. Keep existing real stars; if the
    -- thread was unstarred only mirror the aggregate on the newest message.
    AND (NOT next_starred OR (NOT coalesce(s.has_star, false) AND s.ordinal = 1));
END
$fn$;

REVOKE ALL ON FUNCTION facai.patch_local_mail_thread_starred(text,text,text,text,timestamptz,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.patch_local_mail_thread_starred(text,text,text,text,timestamptz,boolean) TO getrich_mail_app;
