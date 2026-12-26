-- A prolonged messages.get 404 can refer to a Gmail history entry with no
-- current resource. Only close never-archived repairs using an independent,
-- complete unfiltered messages.list + fresh 404 at an unchanged History ID.
-- This is NOT a deletion operation and never writes mail_messages.
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN repair_absence_scan jsonb,
  ADD COLUMN repair_absence_next_at timestamptz;
ALTER TABLE facai.gmail_bad_messages
  ADD COLUMN last_absence_checked_at timestamptz,
  ADD COLUMN last_absence_confirmed_history_id numeric(20,0);

CREATE FUNCTION facai.gmail_absence_repair_candidates(ws uuid,acct uuid,lease uuid)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT b.external_message_id
  FROM facai.gmail_bad_messages b
  JOIN facai.gmail_mailbox_sync s ON (s.workspace_id,s.account_id)=(b.workspace_id,b.account_id)
  WHERE (b.workspace_id,b.account_id)=(ws,acct)
    AND s.sync_lease_token=lease AND s.sync_lease_until>clock_timestamp()
    AND b.resolved_at IS NULL AND b.error_code='provider_not_found'
    AND b.required_history_id IS NOT NULL AND b.required_history_id<=s.history_id AND b.attempts>=8
    AND b.first_failed_at<=clock_timestamp()-interval '10 minutes'
    AND (b.last_absence_checked_at IS NULL OR b.last_absence_checked_at<=clock_timestamp()-interval '6 hours')
    AND NOT EXISTS (SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id,m.external_id)=(ws,acct,b.external_message_id))
  ORDER BY b.last_absence_checked_at NULLS FIRST,b.last_failed_at,b.external_message_id
  LIMIT 10
$fn$;

CREATE FUNCTION facai.gmail_finish_absence_repair(
  ws uuid,acct uuid,lease uuid,auth_gen integer,baseline numeric,
  checked_ids text[],confirmed_ids text[]
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE done integer;
BEGIN
  -- Same ordering as the Gmail archive writer. An account rebind invalidates
  -- the lease; a newer observed History prevents committing an older proof.
  PERFORM 1 FROM facai.gmail_mailbox_sync s JOIN facai.mail_accounts a
    ON (s.workspace_id,s.account_id)=(a.workspace_id,a.id)
  WHERE (s.workspace_id,s.account_id)=(ws,acct)
    AND s.sync_lease_token=lease AND s.sync_lease_until>clock_timestamp()
    AND a.connector='gmail' AND a.auth_status='active' AND a.disconnected_at IS NULL
    AND a.auth_generation=auth_gen AND baseline>0
    AND s.history_id=baseline AND s.observed_latest_history_id<=baseline
    AND s.baseline_history_id IS NULL AND NOT s.manual_resync_requested
    AND s.repair_absence_scan->>'complete'='true'
    AND s.repair_absence_scan->>'baseline'=baseline::text
    AND s.repair_absence_scan->>'auth_generation'=auth_gen::text
    AND (s.repair_absence_scan->'candidates') ?& checked_ids
    AND s.repair_absence_scan->>'checked_count'=jsonb_array_length(s.repair_absence_scan->'absent')::text
    AND (s.repair_absence_scan->'confirmed') ?& confirmed_ids
    AND (s.repair_absence_scan->'absent') ?& confirmed_ids
  FOR UPDATE OF s;
  IF NOT FOUND THEN RETURN -1; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text,114));
  -- Recheck every repair obligation after taking the archive lock, rather
  -- than trusting a candidate selected before network requests or restart.
  WITH settled AS (UPDATE facai.gmail_bad_messages b
  SET last_absence_checked_at=clock_timestamp(),
      last_absence_confirmed_history_id=CASE WHEN b.external_message_id=ANY(confirmed_ids)
        THEN baseline ELSE b.last_absence_confirmed_history_id END,
      resolved_at=CASE WHEN b.external_message_id=ANY(confirmed_ids)
        THEN clock_timestamp() ELSE b.resolved_at END
  WHERE (b.workspace_id,b.account_id)=(ws,acct)
    AND b.external_message_id=ANY(checked_ids)
    AND b.resolved_at IS NULL AND b.error_code='provider_not_found'
    AND b.required_history_id IS NOT NULL AND b.required_history_id<=baseline
    AND b.attempts>=8
    AND NOT EXISTS (SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id,m.external_id)=(ws,acct,b.external_message_id))
  RETURNING b.resolved_at)
  SELECT count(*) FILTER (WHERE resolved_at IS NOT NULL)::integer INTO done FROM settled;
  UPDATE facai.gmail_mailbox_sync s
  SET repair_absence_scan=NULL,repair_absence_next_at=clock_timestamp()+interval '30 minutes'
  WHERE (s.workspace_id,s.account_id)=(ws,acct);
  RETURN done;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_absence_repair_candidates(uuid,uuid,uuid),
  facai.gmail_finish_absence_repair(uuid,uuid,uuid,integer,numeric,text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_absence_repair_candidates(uuid,uuid,uuid),
  facai.gmail_finish_absence_repair(uuid,uuid,uuid,integer,numeric,text[],text[])
  TO getrich_mail_app,getrich_mail_sync;
