-- Derived text is independent of the original body used for display and replies.
ALTER TABLE facai.mail_message_bodies
  ADD COLUMN cleaned_text text CHECK (octet_length(cleaned_text) <= 1048576),
  ADD COLUMN cleaned_at timestamptz,
  ADD COLUMN clean_due_at timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN clean_lease uuid,
  ADD CONSTRAINT mail_clean_body_and_time_match CHECK ((cleaned_text IS NULL) = (cleaned_at IS NULL));

CREATE INDEX mail_bodies_clean_due ON facai.mail_message_bodies
  (workspace_id, account_id, clean_due_at, message_id) WHERE cleaned_text IS NULL;

CREATE FUNCTION facai.reset_mail_body_cleaning()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.cleaned_text := NULL;
  NEW.cleaned_at := NULL;
  NEW.clean_due_at := '-infinity';
  NEW.clean_lease := NULL;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION facai.reset_mail_body_cleaning() FROM PUBLIC;

CREATE TRIGGER mail_body_invalidate_clean_copy
BEFORE UPDATE OF original_body ON facai.mail_message_bodies
FOR EACH ROW WHEN (OLD.original_body IS DISTINCT FROM NEW.original_body)
EXECUTE FUNCTION facai.reset_mail_body_cleaning();

CREATE FUNCTION facai.claim_local_mail_clean_batch(app_id text, region text, grant_ref text, lease uuid, batch_size integer)
RETURNS TABLE(provider_ref text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH candidates AS (
    SELECT b.workspace_id, b.account_id, b.message_id, m.external_id
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_message_bodies b USING (workspace_id, account_id)
    JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.id)=(b.workspace_id,b.account_id,b.message_id)
    WHERE b.cleaned_text IS NULL AND b.clean_due_at <= statement_timestamp()
      AND m.deleted_at IS NULL
    ORDER BY b.clean_due_at, b.message_id
    LIMIT CASE WHEN lease IS NOT NULL THEN greatest(0, least(batch_size,20)) ELSE 0 END
    FOR UPDATE OF b SKIP LOCKED
  )
  UPDATE facai.mail_message_bodies b
     SET clean_lease=lease, clean_due_at=statement_timestamp()+interval '10 minutes'
    FROM candidates c
   WHERE (b.workspace_id,b.account_id,b.message_id)=(c.workspace_id,c.account_id,c.message_id)
  RETURNING c.external_id
$fn$;

CREATE FUNCTION facai.finish_local_mail_clean(app_id text, region text, grant_ref text, provider_ref text, lease uuid, content text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH written AS (
    UPDATE facai.mail_message_bodies b
       SET cleaned_text=content, cleaned_at=statement_timestamp(), clean_lease=NULL
      FROM facai.local_tracking_account(app_id,region,grant_ref) a
      JOIN facai.mail_messages m USING (workspace_id,account_id)
     WHERE (b.workspace_id,b.account_id,b.message_id)=(a.workspace_id,a.account_id,m.id)
       AND m.external_id=provider_ref AND m.deleted_at IS NULL AND content IS NOT NULL
       AND b.clean_lease=lease AND b.clean_due_at>statement_timestamp()
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM written)
$fn$;

REVOKE ALL ON FUNCTION facai.claim_local_mail_clean_batch(text,text,text,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION facai.finish_local_mail_clean(text,text,text,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.claim_local_mail_clean_batch(text,text,text,uuid,integer) TO getrich_mail_sync;
GRANT EXECUTE ON FUNCTION facai.finish_local_mail_clean(text,text,text,text,uuid,text) TO getrich_mail_sync;
