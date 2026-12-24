-- Full scan evidence is scoped to one live lease and generation. A completed
-- listing is not itself proof of permanent deletion: replay history first,
-- then corroborate each old, unseen ID with messages.get 404.
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN IF NOT EXISTS scan_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS bootstrap_list_complete boolean NOT NULL DEFAULT false;

-- Earlier in-flight scans lack a trustworthy start cutoff. Resume from their
-- committed history cursor or start a fresh baseline, not stale page tokens.
UPDATE facai.gmail_mailbox_sync
SET baseline_history_id = NULL, bootstrap_page_token = NULL,
    history_page_token = NULL, history_target_id = NULL
WHERE baseline_history_id IS NOT NULL OR bootstrap_page_token IS NOT NULL;

DELETE FROM facai.gmail_scan_seen_ids;

REVOKE EXECUTE ON FUNCTION facai.gmail_record_scan_seen(uuid, uuid, bigint, text[])
  FROM getrich_mail_app, getrich_mail_sync;
REVOKE EXECUTE ON FUNCTION facai.gmail_mark_unseen_deleted_by_scan(uuid, uuid, bigint, timestamptz)
  FROM getrich_mail_app, getrich_mail_sync;
REVOKE EXECUTE ON FUNCTION facai.gmail_mark_unseen_deleted(uuid, uuid, timestamptz, timestamptz)
  FROM getrich_mail_app, getrich_mail_sync;

CREATE FUNCTION facai.gmail_record_scan_seen_guarded(
  ws uuid, acct uuid, lease uuid, scan_gen bigint, ext_ids text[]
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM 1 FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
    AND s.scan_generation = scan_gen AND s.scan_started_at IS NOT NULL
    AND s.baseline_history_id IS NOT NULL AND NOT s.bootstrap_list_complete
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  DELETE FROM facai.gmail_scan_seen_ids
  WHERE workspace_id = ws AND account_id = acct AND scan_generation < scan_gen;
  INSERT INTO facai.gmail_scan_seen_ids(workspace_id, account_id, scan_generation, external_message_id)
  SELECT ws, acct, scan_gen, x FROM unnest(coalesce(ext_ids, '{}'::text[])) x
  WHERE length(btrim(x)) > 0 ON CONFLICT DO NOTHING;
  RETURN true;
END
$fn$;

CREATE FUNCTION facai.gmail_list_scan_unseen_guarded(
  ws uuid, acct uuid, lease uuid, scan_gen bigint, after_id text, batch_size integer
)
RETURNS TABLE(external_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE cutoff timestamptz; baseline numeric(20, 0);
BEGIN
  SELECT s.scan_started_at, s.baseline_history_id INTO cutoff, baseline
  FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
    AND s.scan_generation = scan_gen AND s.bootstrap_list_complete
  FOR UPDATE;
  IF NOT FOUND OR cutoff IS NULL OR baseline IS NULL THEN
    RAISE EXCEPTION 'stale_sync_lease';
  END IF;

  RETURN QUERY
  SELECT m.external_id
  FROM facai.mail_messages m
  WHERE m.workspace_id = ws AND m.account_id = acct AND m.deleted_at IS NULL
    AND m.provider_observed_at < cutoff
    AND (m.gmail_history_id IS NULL OR m.gmail_history_id <= baseline)
    AND (after_id IS NULL OR m.external_id > after_id)
    AND NOT EXISTS (
      SELECT 1 FROM facai.gmail_scan_seen_ids s
      WHERE s.workspace_id = ws AND s.account_id = acct AND s.scan_generation = scan_gen
        AND s.external_message_id = m.external_id
    )
  ORDER BY m.external_id LIMIT greatest(1, least(100, batch_size));
END
$fn$;

CREATE FUNCTION facai.gmail_confirm_scan_absence(
  ws uuid, acct uuid, lease uuid, scan_gen bigint, ext_id text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE cutoff timestamptz; baseline numeric(20, 0); observed timestamptz;
BEGIN
  SELECT s.scan_started_at, s.baseline_history_id INTO cutoff, baseline
  FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
    AND s.scan_generation = scan_gen AND s.bootstrap_list_complete
  FOR UPDATE;
  IF NOT FOUND OR cutoff IS NULL OR baseline IS NULL THEN RETURN false; END IF;

  -- Only an ID absent from the completed listing and confirmed 404 may be
  -- tombstoned, and never overwrite newer local/upstream observations.
  observed := clock_timestamp();
  UPDATE facai.mail_messages m
  SET deleted_at = observed, provider_observed_at = greatest(m.provider_observed_at, observed)
  WHERE m.workspace_id = ws AND m.account_id = acct AND m.external_id = ext_id
    AND m.deleted_at IS NULL AND m.provider_observed_at < cutoff
    AND (m.gmail_history_id IS NULL OR m.gmail_history_id <= baseline)
    AND NOT EXISTS (
      SELECT 1 FROM facai.gmail_scan_seen_ids s
      WHERE s.workspace_id = ws AND s.account_id = acct AND s.scan_generation = scan_gen
        AND s.external_message_id = ext_id
    );
  IF FOUND THEN
    UPDATE facai.gmail_bad_messages b
    SET resolved_at = observed
    WHERE b.workspace_id = ws AND b.account_id = acct
      AND b.external_message_id = ext_id AND b.resolved_at IS NULL;
  END IF;
  RETURN true;
END
$fn$;

-- Complete the scan and checkpoint in one transaction. A crash before this
-- operation retains every seen ID and the resumable baseline.
CREATE FUNCTION facai.gmail_finish_scan(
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
      history_page_token = NULL, history_target_id = NULL, updated_at = clock_timestamp()
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
    AND s.scan_generation = scan_gen AND s.bootstrap_list_complete
    AND s.scan_started_at IS NOT NULL AND s.baseline_history_id IS NOT NULL
    AND next_history >= s.baseline_history_id;
  IF NOT FOUND THEN RETURN false; END IF;

  DELETE FROM facai.gmail_scan_seen_ids
  WHERE workspace_id = ws AND account_id = acct AND scan_generation <= scan_gen;
  RETURN true;
END
$fn$;

REVOKE ALL ON FUNCTION facai.gmail_record_scan_seen_guarded(uuid, uuid, uuid, bigint, text[]),
  facai.gmail_list_scan_unseen_guarded(uuid, uuid, uuid, bigint, text, integer),
  facai.gmail_confirm_scan_absence(uuid, uuid, uuid, bigint, text),
  facai.gmail_finish_scan(uuid, uuid, uuid, bigint, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_record_scan_seen_guarded(uuid, uuid, uuid, bigint, text[]),
  facai.gmail_list_scan_unseen_guarded(uuid, uuid, uuid, bigint, text, integer),
  facai.gmail_confirm_scan_absence(uuid, uuid, uuid, bigint, text),
  facai.gmail_finish_scan(uuid, uuid, uuid, bigint, numeric)
  TO getrich_mail_app, getrich_mail_sync;

-- Disconnect/reauthorize in the preceding identity migration invalidates the
-- existing generation and clears baseline. Never keep its new scan fields.
CREATE FUNCTION facai.gmail_clear_invalidated_scan()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF NEW.baseline_history_id IS NULL
     AND (OLD.baseline_history_id IS NOT NULL OR NEW.scan_generation <> OLD.scan_generation) THEN
    NEW.scan_started_at := NULL;
    NEW.bootstrap_list_complete := false;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER gmail_clear_invalidated_scan
BEFORE UPDATE ON facai.gmail_mailbox_sync
FOR EACH ROW EXECUTE FUNCTION facai.gmail_clear_invalidated_scan();

-- Failure evidence belongs to an actual active worker and request epoch.
-- Never let a late request resurrect an already resolved or newer obligation.
CREATE FUNCTION facai.gmail_record_bad_message_guarded(
  ws uuid, acct uuid, lease uuid, ext_id text, code text, detail text,
  request_started timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE failed_at timestamptz;
BEGIN
  PERFORM 1 FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND OR request_started IS NULL THEN RETURN false; END IF;

  failed_at := clock_timestamp();
  INSERT INTO facai.gmail_bad_messages AS b
    (workspace_id, account_id, external_message_id, error_code, error_detail,
     attempts, first_failed_at, last_failed_at, resolved_at)
  VALUES (ws, acct, ext_id, code, detail, 1, failed_at, failed_at, NULL)
  ON CONFLICT (workspace_id, account_id, external_message_id) DO UPDATE SET
    error_code = EXCLUDED.error_code,
    error_detail = EXCLUDED.error_detail,
    attempts = CASE WHEN b.resolved_at IS NOT NULL THEN 1 ELSE b.attempts + 1 END,
    last_failed_at = failed_at,
    resolved_at = NULL
  WHERE b.last_failed_at <= request_started
    AND (b.resolved_at IS NULL OR b.resolved_at <= request_started);
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_record_bad_message_guarded(uuid, uuid, uuid, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_record_bad_message_guarded(uuid, uuid, uuid, text, text, text, timestamptz)
  TO getrich_mail_app, getrich_mail_sync;
