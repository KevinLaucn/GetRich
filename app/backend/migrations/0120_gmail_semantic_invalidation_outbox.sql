-- Obtain the committed semantic-change result without another writer
-- advancing the same mailbox between the before/after reads.
CREATE FUNCTION facai.gmail_lock_semantic_revision(ws uuid,acct uuid,lease uuid)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  IF lease IS NOT NULL THEN
    PERFORM 1 FROM facai.gmail_mailbox_sync s
      WHERE (s.workspace_id,s.account_id,s.sync_lease_token)=(ws,acct,lease)
        AND s.sync_lease_until>clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text,114));
  RETURN facai.gmail_data_revision(ws,acct);
END
$fn$;

CREATE FUNCTION facai.gmail_upsert_message_with_change(ws uuid,acct uuid,msg jsonb,observed timestamptz)
RETURNS TABLE(message_id uuid,changed boolean) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE before_revision bigint;
BEGIN
  before_revision:=facai.gmail_lock_semantic_revision(ws,acct,nullif(msg->>'expected_lease_token','')::uuid);
  IF before_revision IS NULL THEN RAISE EXCEPTION 'stale_sync_lease'; END IF;
  message_id:=facai.gmail_upsert_message(ws,acct,msg,observed);
  changed:=facai.gmail_data_revision(ws,acct)>before_revision;
  RETURN NEXT;
END
$fn$;

CREATE FUNCTION facai.gmail_mark_message_deleted_with_change(
  ws uuid,acct uuid,ext_id text,observed timestamptz,lease uuid,delete_history_id numeric
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE before_revision bigint;
BEGIN
  before_revision:=facai.gmail_lock_semantic_revision(ws,acct,lease);
  IF before_revision IS NULL THEN RAISE EXCEPTION 'stale_sync_lease'; END IF;
  PERFORM facai.gmail_mark_message_deleted_with_lease(ws,acct,ext_id,observed,lease,true,delete_history_id);
  RETURN facai.gmail_data_revision(ws,acct)>before_revision;
END
$fn$;

CREATE FUNCTION facai.gmail_confirm_scan_absence_with_change(
  ws uuid,acct uuid,lease uuid,scan_gen bigint,ext_id text
)
RETURNS TABLE(accepted boolean,changed boolean) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE before_revision bigint;
BEGIN
  before_revision:=facai.gmail_lock_semantic_revision(ws,acct,lease);
  IF before_revision IS NULL THEN accepted:=false; changed:=false; RETURN NEXT; RETURN; END IF;
  accepted:=facai.gmail_confirm_scan_absence(ws,acct,lease,scan_gen,ext_id);
  changed:=facai.gmail_data_revision(ws,acct)>before_revision;
  RETURN NEXT;
END
$fn$;

-- The existing transactionally committed clock is the durable outbox.
-- A successful Redis epoch bump acknowledges only the revision it observed,
-- so a crash or newer concurrent commit cannot discard a pending invalidation.
ALTER TABLE facai.desktop_mail_clock ADD COLUMN cache_ack_at timestamptz;
CREATE INDEX desktop_mail_clock_cache_pending ON facai.desktop_mail_clock(changed_at,workspace_id,account_id)
  WHERE cache_ack_at IS NULL OR cache_ack_at<changed_at;

CREATE FUNCTION facai.gmail_pending_cache_invalidations(batch_limit integer)
RETURNS TABLE(workspace_id uuid,account_id uuid,app_id text,region text,grant_id text,revision timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT c.workspace_id,c.account_id,a.provider_application_id,a.provider_region,a.grant_id,c.changed_at
  FROM facai.desktop_mail_clock c JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(c.workspace_id,c.account_id)
  WHERE (c.cache_ack_at IS NULL OR c.cache_ack_at<c.changed_at) AND a.connector='gmail'
    AND a.disconnected_at IS NULL AND a.provider_application_id IS NOT NULL AND a.provider_region IS NOT NULL
  ORDER BY c.changed_at,c.workspace_id,c.account_id LIMIT least(greatest(batch_limit,1),256)
$fn$;

CREATE FUNCTION facai.gmail_cache_revision_for_scope(app_id text,region text,grant_ref text)
RETURNS TABLE(workspace_id uuid,account_id uuid,revision timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT c.workspace_id,c.account_id,c.changed_at
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.desktop_mail_clock c ON (c.workspace_id,c.account_id)=(a.workspace_id,a.account_id)
  WHERE c.cache_ack_at IS NULL OR c.cache_ack_at<c.changed_at
$fn$;

CREATE FUNCTION facai.gmail_ack_cache_revision(ws uuid,acct uuid,revision timestamptz)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  UPDATE facai.desktop_mail_clock c SET cache_ack_at=greatest(c.cache_ack_at,revision)
  WHERE (c.workspace_id,c.account_id)=(ws,acct) AND revision<=c.changed_at
    AND (c.cache_ack_at IS NULL OR c.cache_ack_at<revision)
$fn$;

REVOKE ALL ON FUNCTION facai.gmail_lock_semantic_revision(uuid,uuid,uuid),facai.gmail_upsert_message_with_change(uuid,uuid,jsonb,timestamptz),
  facai.gmail_mark_message_deleted_with_change(uuid,uuid,text,timestamptz,uuid,numeric),
  facai.gmail_confirm_scan_absence_with_change(uuid,uuid,uuid,bigint,text),
  facai.gmail_pending_cache_invalidations(integer),facai.gmail_cache_revision_for_scope(text,text,text),
  facai.gmail_ack_cache_revision(uuid,uuid,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_lock_semantic_revision(uuid,uuid,uuid),facai.gmail_upsert_message_with_change(uuid,uuid,jsonb,timestamptz),
  facai.gmail_mark_message_deleted_with_change(uuid,uuid,text,timestamptz,uuid,numeric),facai.gmail_confirm_scan_absence_with_change(uuid,uuid,uuid,bigint,text),
  facai.gmail_pending_cache_invalidations(integer),facai.gmail_cache_revision_for_scope(text,text,text),facai.gmail_ack_cache_revision(uuid,uuid,timestamptz)
  TO getrich_mail_app,getrich_mail_sync;
