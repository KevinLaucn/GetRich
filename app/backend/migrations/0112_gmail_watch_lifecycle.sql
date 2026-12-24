-- Persist successful watch renewal independently of expiration. A failure must
-- not erase the last proof of an active registration or advance History.
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN watch_renewed_at timestamptz,
  ADD COLUMN watch_last_error text;

-- Reauthorization/revocation clears the registration proof.  Older functions
-- already increment watch_generation; this trigger covers every reset caller.
CREATE FUNCTION facai.gmail_reset_watch_proof()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, facai AS $$
BEGIN
  IF NEW.watch_generation IS DISTINCT FROM OLD.watch_generation THEN
    NEW.watch_renewed_at := NULL;
    NEW.watch_last_error := NULL;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER gmail_reset_watch_proof
BEFORE UPDATE OF watch_generation ON facai.gmail_mailbox_sync
FOR EACH ROW EXECUTE FUNCTION facai.gmail_reset_watch_proof();
REVOKE ALL ON FUNCTION facai.gmail_reset_watch_proof() FROM PUBLIC;
