-- Bootstrapping can yield inside a page. A completed ID prefix is reusable
-- only for the same generation, continuation and exact sorted page inventory.
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN bootstrap_work_digest text,
  ADD COLUMN bootstrap_work_after_id text,
  ADD COLUMN bootstrap_page_trail text[] NOT NULL DEFAULT '{}',
  ADD COLUMN history_page_trail text[] NOT NULL DEFAULT '{}',
  ADD COLUMN bootstrap_live_page_trail text[] NOT NULL DEFAULT '{}';

-- Keep recent continuation tokens across worker slices and restarts.
-- These are only negative evidence of a cycle, never completeness evidence.
CREATE FUNCTION facai.gmail_page_trail(old_trail text[], old_token text, new_token text)
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
  SELECT CASE WHEN new_token IS NULL THEN '{}'::text[]
              WHEN old_token IS NOT DISTINCT FROM new_token THEN old_trail
              ELSE array_append(old_trail[greatest(1, cardinality(old_trail)-126):cardinality(old_trail)], new_token)
         END
$fn$;

CREATE FUNCTION facai.gmail_maintain_page_progress()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF NEW.scan_generation <> OLD.scan_generation
     OR NEW.baseline_history_id IS DISTINCT FROM OLD.baseline_history_id
     OR NEW.bootstrap_page_token IS DISTINCT FROM OLD.bootstrap_page_token
     OR NEW.bootstrap_list_complete THEN
    NEW.bootstrap_work_digest := NULL;
    NEW.bootstrap_work_after_id := NULL;
  END IF;
  NEW.bootstrap_page_trail := facai.gmail_page_trail(OLD.bootstrap_page_trail, OLD.bootstrap_page_token, NEW.bootstrap_page_token);
  NEW.history_page_trail := facai.gmail_page_trail(OLD.history_page_trail, OLD.history_page_token, NEW.history_page_token);
  NEW.bootstrap_live_page_trail := facai.gmail_page_trail(OLD.bootstrap_live_page_trail, OLD.bootstrap_live_page_token, NEW.bootstrap_live_page_token);
  RETURN NEW;
END
$fn$;
CREATE TRIGGER gmail_maintain_page_progress BEFORE UPDATE ON facai.gmail_mailbox_sync
FOR EACH ROW EXECUTE FUNCTION facai.gmail_maintain_page_progress();
