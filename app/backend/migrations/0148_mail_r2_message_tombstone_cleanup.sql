-- 0148: permanent Gmail deletion tombstones release cached assets in the
-- same transaction. A move to Trash is represented by labels, not deleted_at.
CREATE OR REPLACE FUNCTION facai.release_mail_r2_on_message_tombstone()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  PERFORM * FROM facai.invalidate_mail_assets_for_message(NEW.workspace_id,NEW.account_id,NEW.external_id);
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION facai.release_mail_r2_on_message_tombstone() FROM PUBLIC;
CREATE TRIGGER mail_r2_release_message_assets AFTER UPDATE OF deleted_at ON facai.mail_messages
FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
EXECUTE FUNCTION facai.release_mail_r2_on_message_tombstone();
