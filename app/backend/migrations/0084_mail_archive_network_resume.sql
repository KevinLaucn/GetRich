-- Gate opportunistic network recovery across mailbox workers and restarts.
-- Keep the original claim function intact for existing callers/rollback.
CREATE TABLE facai.mail_archive_network_probe (
  application_id text NOT NULL,
  region text NOT NULL,
  next_probe_at timestamptz NOT NULL,
  PRIMARY KEY (application_id, region)
);
REVOKE ALL ON facai.mail_archive_network_probe FROM PUBLIC;

CREATE FUNCTION facai.claim_local_mail_archive_network_resume(
  app_id text, region text, grant_ref text, lease text, read_ok_at timestamptz
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  cp jsonb;
  now_at timestamptz;
  failed_at timestamptz;
  probe_claimed boolean;
BEGIN
  -- The regular claim acquires the existing mailbox advisory lock and
  -- returns successfully whenever a page is due on its own schedule.
  cp := facai.claim_local_mail_archive(app_id,region,grant_ref,lease);
  IF cp IS NOT NULL THEN RETURN cp; END IF;

  SELECT a.workspace_id,a.account_id INTO STRICT ws,acct
  FROM facai.local_tracking_account(app_id,region,grant_ref) a;
  SELECT s.checkpoint INTO STRICT cp FROM facai.mail_sync_state s
  WHERE (s.workspace_id,s.account_id,s.sync_scope)=(ws,acct,'nylas-archive-v1');
  now_at := clock_timestamp();
  failed_at := (cp->>'mailTransportFailedAt')::timestamptz;
  IF cp->>'state' IS DISTINCT FROM 'retrying'
    OR cp->>'error' IS DISTINCT FROM 'provider_unavailable'
    OR failed_at IS NULL
    OR (cp->>'leaseUntil')::timestamptz > now_at
    OR NOT coalesce((cp->>'nextAt')::timestamptz > now_at, false)
  THEN RETURN NULL; END IF;

  -- A real successful read newer than the recorded outage lets parked
  -- mailboxes resume without creating N additional probe calls.
  IF read_ok_at IS NULL OR read_ok_at <= failed_at OR read_ok_at > now_at + interval '1 second'
  THEN
    IF failed_at > now_at - interval '45 seconds' THEN RETURN NULL; END IF;
    INSERT INTO facai.mail_archive_network_probe AS g VALUES(app_id,region,now_at+interval '45 seconds')
    ON CONFLICT ON CONSTRAINT mail_archive_network_probe_pkey DO UPDATE
    SET next_probe_at=EXCLUDED.next_probe_at WHERE g.next_probe_at<=now_at
    RETURNING true INTO probe_claimed;
    IF probe_claimed IS DISTINCT FROM true THEN RETURN NULL; END IF;
  END IF;

  cp := (cp-'error') || jsonb_build_object(
    'lease',lease,'leaseUntil',now_at+interval '5 minutes','state','running');
  UPDATE facai.mail_sync_state s SET checkpoint=cp
  WHERE (s.workspace_id,s.account_id,s.sync_scope)=(ws,acct,'nylas-archive-v1');
  RETURN cp;
END
$fn$;

REVOKE ALL ON FUNCTION facai.claim_local_mail_archive_network_resume(text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.claim_local_mail_archive_network_resume(text,text,text,text,timestamptz) TO getrich_mail_sync;
