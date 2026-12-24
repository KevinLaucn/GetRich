-- Bounded history/page and absence work. A page-level checkpoint advances
-- only after every item, and a scan finishes only after absence proof is done.
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN history_work_digest text,
  ADD COLUMN history_work_after_id text,
  ADD COLUMN bootstrap_absence_after_id text,
  ADD COLUMN bootstrap_absence_complete boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION facai.gmail_finish_scan(
  ws uuid, acct uuid, lease uuid, scan_gen bigint, next_history numeric(20, 0)
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  UPDATE facai.gmail_mailbox_sync s
  SET history_id = greatest(coalesce(s.history_id, 0), next_history),
      observed_latest_history_id = greatest(coalesce(s.observed_latest_history_id, 0), next_history),
      last_history_sync_at = clock_timestamp(), last_full_sync_at = clock_timestamp(),
      sync_status = CASE WHEN EXISTS (
        SELECT 1 FROM facai.gmail_bad_messages b
        WHERE b.workspace_id = ws AND b.account_id = acct AND b.resolved_at IS NULL
      ) THEN 'repair_needed' ELSE 'idle' END,
      last_error = NULL, baseline_history_id = NULL, scan_started_at = NULL,
      bootstrap_page_token = NULL, bootstrap_list_complete = false,
      history_page_token = NULL, history_target_id = NULL,
      bootstrap_live_history_id=NULL, bootstrap_live_page_token=NULL,
      history_work_digest=NULL, history_work_after_id=NULL,
      bootstrap_absence_after_id=NULL, bootstrap_absence_complete=false, updated_at = clock_timestamp()
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
    AND s.scan_generation = scan_gen AND s.bootstrap_list_complete AND s.bootstrap_absence_complete
    AND s.scan_started_at IS NOT NULL AND s.baseline_history_id IS NOT NULL
    AND next_history >= s.baseline_history_id
    AND s.bootstrap_live_history_id IS NOT NULL
    AND s.bootstrap_live_page_token IS NULL AND next_history=s.bootstrap_live_history_id;
  IF NOT FOUND THEN RETURN false; END IF;

  DELETE FROM facai.gmail_scan_seen_ids
  WHERE workspace_id = ws AND account_id = acct AND scan_generation <= scan_gen;
  RETURN true;
END
$fn$;
