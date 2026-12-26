-- 0147: Immutable object ownership, upload crash recovery, authorization-specific cache pointers.
ALTER TABLE facai.mail_asset_cache ADD COLUMN auth_generation bigint NOT NULL DEFAULT 0;
-- Existing pointers have no recorded authorization generation. They must be refilled, never adopted.
CREATE OR REPLACE FUNCTION facai.is_mail_r2_owned_key(
  p_ws uuid, p_account uuid, p_asset uuid, p_generation uuid, p_key text
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
 SELECT COALESCE(p_key IN (
   format('mail/att/%s/%s/%s/%s',p_ws,p_account,p_asset,p_generation),
   format('mail/cid/%s/%s/%s/%s',p_ws,p_account,p_asset,p_generation),
   format('mail/th/%s/%s/%s/%s/s320-v1.webp',p_ws,p_account,p_asset,p_generation)
 ) AND p_ws IS NOT NULL AND p_account IS NOT NULL AND p_asset IS NOT NULL AND p_generation IS NOT NULL,false);
$fn$;

CREATE OR REPLACE FUNCTION facai.enqueue_mail_r2_delete(
  p_ws uuid,p_account_id uuid,p_asset_id uuid,p_generation uuid,p_object_key text,p_reason text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF NOT facai.is_mail_r2_owned_key(p_ws,p_account_id,p_asset_id,p_generation,p_object_key) THEN
    RETURN;
  END IF;
  INSERT INTO facai.mail_r2_delete_queue(workspace_id,account_id,asset_id,generation,object_key,reason)
  VALUES(p_ws,p_account_id,p_asset_id,p_generation,p_object_key,COALESCE(NULLIF(btrim(p_reason),''),'orphan'))
  ON CONFLICT(object_key) DO NOTHING;
END
$fn$;

-- Reserve a private immutable key before external I/O. An interrupted write
-- can be reclaimed after the grace period; publication consumes this intent atomically.
CREATE OR REPLACE FUNCTION facai.reserve_mail_r2_upload(
  p_ws uuid,p_account_id uuid,p_asset_id uuid,p_generation uuid,p_object_key text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE v_inserted integer;
BEGIN
  IF NOT facai.is_mail_r2_owned_key(p_ws,p_account_id,p_asset_id,p_generation,p_object_key) OR NOT EXISTS (
    SELECT 1 FROM facai.mail_asset_refs r WHERE r.workspace_id=p_ws AND r.account_id=p_account_id AND r.asset_id=p_asset_id
  ) THEN RETURN false; END IF;
  INSERT INTO facai.mail_r2_delete_queue(workspace_id,account_id,asset_id,generation,object_key,reason,next_retry_at)
  VALUES(p_ws,p_account_id,p_asset_id,p_generation,p_object_key,'pending_upload',clock_timestamp()+interval '15 minutes')
  ON CONFLICT(object_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted > 0;
END
$fn$;
REVOKE ALL ON FUNCTION facai.reserve_mail_r2_upload(uuid,uuid,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.reserve_mail_r2_upload(uuid,uuid,uuid,uuid,text) TO getrich_mail_app,getrich_mail_sync;

-- The physical object is immutable. Capture old keys atomically, including
-- FK cascades; parse only the canonical UUID path and validate it again.
CREATE OR REPLACE FUNCTION facai.queue_replaced_mail_r2_object() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE parts text[]; v_ws uuid; v_acct uuid;
BEGIN
 IF TG_OP = 'UPDATE' AND NEW.object_key = OLD.object_key THEN RETURN NEW; END IF;
 parts := string_to_array(OLD.object_key,'/');
 BEGIN
   v_ws := parts[3]::uuid;
   v_acct := parts[4]::uuid;
 EXCEPTION WHEN invalid_text_representation THEN
   RETURN OLD;
 END;
 PERFORM facai.enqueue_mail_r2_delete(v_ws,v_acct,OLD.asset_id,OLD.generation,OLD.object_key,'pointer_released');
 RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION facai.queue_replaced_mail_r2_object() FROM PUBLIC;
CREATE TRIGGER mail_r2_pointer_release AFTER UPDATE OF object_key OR DELETE ON facai.mail_asset_cache
FOR EACH ROW EXECUTE FUNCTION facai.queue_replaced_mail_r2_object();

CREATE OR REPLACE FUNCTION facai.lookup_mail_asset_cache(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_message_external_id text,
  p_part_ref text,
  p_source_revision text,
  p_variant text DEFAULT 'original'
)
RETURNS TABLE (
  asset_id uuid,
  generation uuid,
  object_key text,
  byte_size bigint,
  mime text,
  digest text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  RETURN QUERY
  SELECT
    r.asset_id,
    c.generation,
    c.object_key,
    c.byte_size,
    c.mime,
    c.digest
  FROM facai.mail_asset_refs r
  JOIN facai.mail_accounts a
    ON a.workspace_id = r.workspace_id
   AND a.id = r.account_id
  JOIN facai.mail_messages m
    ON m.workspace_id = r.workspace_id
   AND m.account_id = r.account_id
   AND m.id = r.message_id
  JOIN facai.mail_asset_cache c
    ON c.asset_id = r.asset_id
   AND c.source_revision = r.source_revision
   AND c.variant = p_variant
  WHERE r.workspace_id = p_ws
    AND r.account_id = p_account_id
    AND r.auth_generation = p_auth_generation
    AND a.disconnected_at IS NULL
    AND a.auth_status = 'active'
    AND a.auth_generation::bigint = p_auth_generation
    AND m.external_id = p_message_external_id
    AND m.deleted_at IS NULL
    AND r.part_ref = p_part_ref
    AND r.source_revision = p_source_revision
    AND c.auth_generation = p_auth_generation
    AND c.expires_at > pg_catalog.now()
  LIMIT 1;
END
$fn$;
REVOKE ALL ON FUNCTION facai.lookup_mail_asset_cache(uuid,uuid,bigint,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.lookup_mail_asset_cache(uuid,uuid,bigint,text,text,text,text) TO getrich_mail_app, getrich_mail_sync;


CREATE OR REPLACE FUNCTION facai.upsert_mail_asset_cache(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_asset_id uuid,
  p_source_revision text,
  p_variant text,
  p_generation uuid,
  p_object_key text,
  p_byte_size bigint,
  p_mime text,
  p_digest text,
  p_written_at timestamptz,
  p_expires_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  v_locked_id uuid;
  v_written integer := 0;
  v_queue_reason text;
  v_queue_due timestamptz;
BEGIN
  -- Lock both asset ref and mailbox account row to prevent concurrent disconnect/reauth races.
  SELECT r.asset_id
    INTO v_locked_id
  FROM facai.mail_asset_refs r
  JOIN facai.mail_accounts a
    ON a.workspace_id = r.workspace_id
   AND a.id = r.account_id
  JOIN facai.mail_messages m
    ON m.workspace_id = r.workspace_id
   AND m.account_id = r.account_id
   AND m.id = r.message_id
  WHERE r.workspace_id = p_ws
    AND r.account_id = p_account_id
    AND r.asset_id = p_asset_id
    AND r.auth_generation = p_auth_generation
    AND r.source_revision = p_source_revision
    AND a.disconnected_at IS NULL
    AND a.auth_status = 'active'
    AND a.auth_generation::bigint = p_auth_generation
    AND m.deleted_at IS NULL
  FOR UPDATE OF r FOR NO KEY UPDATE OF a;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF NOT facai.is_mail_r2_owned_key(p_ws, p_account_id, p_asset_id, p_generation, p_object_key) THEN
    RETURN false;
  END IF;

  -- A reserved upload that has reached cleanup can never publish a pointer.
  SELECT reason, next_retry_at INTO v_queue_reason, v_queue_due
  FROM facai.mail_r2_delete_queue WHERE object_key = p_object_key FOR UPDATE;
  IF NOT FOUND OR v_queue_reason <> 'pending_upload' OR v_queue_due <= clock_timestamp() THEN
    RETURN false;
  END IF;

  INSERT INTO facai.mail_asset_cache (
    asset_id, source_revision, variant, generation, object_key, byte_size, mime, digest, written_at, expires_at, auth_generation
  )
  VALUES (
    p_asset_id, p_source_revision, p_variant, p_generation, p_object_key, p_byte_size, p_mime, p_digest, p_written_at, p_expires_at, p_auth_generation
  )
  ON CONFLICT (asset_id, source_revision, variant)
  DO UPDATE SET
    generation = EXCLUDED.generation,
    object_key = EXCLUDED.object_key,
    byte_size = EXCLUDED.byte_size,
    mime = EXCLUDED.mime,
    digest = EXCLUDED.digest,
    written_at = EXCLUDED.written_at,
    expires_at = EXCLUDED.expires_at,
    auth_generation = EXCLUDED.auth_generation
  WHERE facai.mail_asset_cache.auth_generation < EXCLUDED.auth_generation
     OR (facai.mail_asset_cache.auth_generation = EXCLUDED.auth_generation
         AND facai.mail_asset_cache.expires_at <= clock_timestamp()
         AND facai.mail_asset_cache.written_at <= EXCLUDED.written_at);

  GET DIAGNOSTICS v_written = ROW_COUNT;
  IF v_written > 0 THEN
    DELETE FROM facai.mail_r2_delete_queue WHERE object_key = p_object_key AND reason = 'pending_upload';
  END IF;
  RETURN v_written > 0;
END
$fn$;
REVOKE ALL ON FUNCTION facai.upsert_mail_asset_cache(uuid,uuid,bigint,uuid,text,text,uuid,text,bigint,text,text,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.upsert_mail_asset_cache(uuid,uuid,bigint,uuid,text,text,uuid,text,bigint,text,text,timestamptz,timestamptz) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.claim_mail_r2_delete_batch(
  p_limit integer DEFAULT 32
)
RETURNS TABLE (
  id uuid,
  object_key text,
  attempts integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
BEGIN
  -- Drop any queued key that is still referenced by an active non-expired pointer.
  DELETE FROM facai.mail_r2_delete_queue q
  USING facai.mail_asset_cache c
  WHERE c.object_key = q.object_key
    AND c.expires_at > pg_catalog.now();

  RETURN QUERY
  WITH due AS (
    SELECT q.id
    FROM facai.mail_r2_delete_queue q
    WHERE q.next_retry_at <= pg_catalog.now()
      AND facai.is_mail_r2_owned_key(q.workspace_id,q.account_id,q.asset_id,q.generation,q.object_key)
    ORDER BY q.next_retry_at ASC, q.created_at ASC
    LIMIT GREATEST(1, LEAST(p_limit, 200))
    FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    UPDATE facai.mail_r2_delete_queue q
    SET next_retry_at = pg_catalog.now() + interval '10 minutes', reason = 'deleting'
    FROM due
    WHERE q.id = due.id
    RETURNING q.id, q.object_key, q.attempts
  )
  SELECT c.id, c.object_key, c.attempts FROM claimed c;
END
$fn$;
REVOKE ALL ON FUNCTION facai.claim_mail_r2_delete_batch(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.claim_mail_r2_delete_batch(integer) TO getrich_mail_app, getrich_mail_sync;


CREATE OR REPLACE FUNCTION facai.reclaim_expired_mail_asset_cache(
  p_limit integer DEFAULT 200
)
RETURNS TABLE (object_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH expired AS (
    SELECT c.asset_id, c.source_revision, c.variant, c.generation
    FROM facai.mail_asset_cache c
    WHERE c.expires_at <= pg_catalog.now()
    ORDER BY c.expires_at ASC
    LIMIT GREATEST(1, LEAST(p_limit, 1000))
    FOR UPDATE SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM facai.mail_asset_cache c
    USING expired e
    WHERE c.asset_id = e.asset_id
      AND c.source_revision = e.source_revision
      AND c.variant = e.variant
      AND c.generation = e.generation
      AND c.expires_at <= pg_catalog.now()
    RETURNING c.asset_id, c.generation, c.object_key
  ),
  queued AS (
    INSERT INTO facai.mail_r2_delete_queue (
      workspace_id, account_id, asset_id, generation, object_key, reason
    )
    SELECT
      COALESCE(r.workspace_id, '00000000-0000-0000-0000-000000000000'::uuid),
      COALESCE(r.account_id, '00000000-0000-0000-0000-000000000000'::uuid),
      d.asset_id,
      d.generation,
      d.object_key,
      'expired_30d'
    FROM deleted d
    LEFT JOIN facai.mail_asset_refs r ON r.asset_id = d.asset_id
    ON CONFLICT (object_key) DO NOTHING
    RETURNING facai.mail_r2_delete_queue.object_key
  )
  SELECT d.object_key FROM deleted d;
END
$fn$;
REVOKE ALL ON FUNCTION facai.reclaim_expired_mail_asset_cache(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.reclaim_expired_mail_asset_cache(integer) TO getrich_mail_app, getrich_mail_sync;


-- A definitive rejection can accelerate cleanup. Unknown commits keep the
-- original durable reservation; the worker checks pointer ownership first.
CREATE OR REPLACE FUNCTION facai.release_mail_r2_upload(p_object_key text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
 UPDATE facai.mail_r2_delete_queue SET reason='commit_rejected', next_retry_at=clock_timestamp()
 WHERE object_key=p_object_key AND reason='pending_upload';
$fn$;
REVOKE ALL ON FUNCTION facai.release_mail_r2_upload(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.release_mail_r2_upload(text) TO getrich_mail_app,getrich_mail_sync;
