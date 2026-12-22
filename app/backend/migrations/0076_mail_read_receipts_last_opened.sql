-- Track last_opened_at on mail read receipts so UI tooltips can show the most
-- recent open timestamp while preserving first_opened_at.
ALTER TABLE facai.mail_read_receipts
  ADD COLUMN IF NOT EXISTS last_opened_at timestamp with time zone;

UPDATE facai.mail_read_receipts
SET last_opened_at = first_opened_at
WHERE first_opened_at IS NOT NULL AND last_opened_at IS NULL;

CREATE OR REPLACE FUNCTION facai.record_mail_pixel(token text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_read_receipts r
  SET
    first_opened_at = coalesce(r.first_opened_at, now()),
    last_opened_at = now()
  FROM facai.mail_accounts a
  WHERE a.workspace_id = r.workspace_id AND a.id = r.account_id AND a.disconnected_at IS NULL
    AND r.token_digest = token
    AND (r.sent_at IS NOT NULL OR r.created_at > now() - interval '1 hour')
$fn$;

CREATE OR REPLACE FUNCTION facai.list_local_mail_receipt_details(
  app_id text,
  region text,
  grant_ref text,
  refs text[],
  by_thread boolean
) RETURNS TABLE (ref text, opened boolean, last_opened_at timestamp with time zone)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT DISTINCT ON (1)
    (CASE WHEN by_thread THEN r.provider_thread_id ELSE r.provider_message_id END),
    r.first_opened_at IS NOT NULL,
    coalesce(r.last_opened_at, r.first_opened_at)
  FROM facai.mail_read_receipts r
  JOIN facai.local_tracking_account(app_id, region, grant_ref) a USING (workspace_id, account_id)
  WHERE r.sent_at IS NOT NULL
    AND (CASE WHEN by_thread THEN r.provider_thread_id ELSE r.provider_message_id END) = ANY(refs)
  ORDER BY 1, r.sent_at DESC, r.token_digest
$fn$;

REVOKE ALL ON FUNCTION facai.list_local_mail_receipt_details(text, text, text, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.list_local_mail_receipt_details(text, text, text, text[], boolean) TO getrich_mail_app;
