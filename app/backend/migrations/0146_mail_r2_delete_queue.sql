-- 0146: Persistent R2 physical deletion queue, active-pointer protection before delete,
-- and no-op read avoidance on mail_asset_refs.

CREATE TABLE IF NOT EXISTS facai.mail_r2_delete_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  object_key text NOT NULL UNIQUE,
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  asset_id uuid,
  generation uuid,
  reason text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_retry_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS mail_r2_delete_queue_due_idx
  ON facai.mail_r2_delete_queue (next_retry_at, created_at);

REVOKE ALL ON TABLE facai.mail_r2_delete_queue FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.enqueue_mail_r2_delete(
  p_ws uuid,
  p_account_id uuid,
  p_asset_id uuid,
  p_generation uuid,
  p_object_key text,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  IF p_object_key IS NULL OR btrim(p_object_key) = '' THEN
    RETURN;
  END IF;
  INSERT INTO facai.mail_r2_delete_queue (
    workspace_id, account_id, asset_id, generation, object_key, reason
  )
  VALUES (
    p_ws, p_account_id, p_asset_id, p_generation, btrim(p_object_key), COALESCE(NULLIF(btrim(p_reason), ''), 'orphan')
  )
  ON CONFLICT (object_key) DO NOTHING;
END
$fn$;
REVOKE ALL ON FUNCTION facai.enqueue_mail_r2_delete(uuid,uuid,uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.enqueue_mail_r2_delete(uuid,uuid,uuid,uuid,text,text) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.invalidate_mail_assets_for_account(
  p_ws uuid,
  p_account_id uuid,
  p_max_invalid_generation bigint
)
RETURNS TABLE (object_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH deleted_cache AS (
    DELETE FROM facai.mail_asset_cache c
    USING facai.mail_asset_refs r
    WHERE c.asset_id = r.asset_id
      AND r.workspace_id = p_ws
      AND r.account_id = p_account_id
      AND r.auth_generation <= p_max_invalid_generation
    RETURNING c.asset_id, c.generation, c.object_key
  ),
  queued AS (
    INSERT INTO facai.mail_r2_delete_queue (
      workspace_id, account_id, asset_id, generation, object_key, reason
    )
    SELECT p_ws, p_account_id, d.asset_id, d.generation, d.object_key, 'account_invalidated'
    FROM deleted_cache d
    ON CONFLICT (object_key) DO NOTHING
    RETURNING facai.mail_r2_delete_queue.object_key
  )
  SELECT d.object_key FROM deleted_cache d;

  DELETE FROM facai.mail_asset_refs r
  WHERE r.workspace_id = p_ws
    AND r.account_id = p_account_id
    AND r.auth_generation <= p_max_invalid_generation;
END
$fn$;
REVOKE ALL ON FUNCTION facai.invalidate_mail_assets_for_account(uuid,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.invalidate_mail_assets_for_account(uuid,uuid,bigint) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.invalidate_mail_assets_for_message(
  p_ws uuid,
  p_account_id uuid,
  p_message_external_id text
)
RETURNS TABLE (object_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  v_msg_id uuid;
BEGIN
  SELECT m.id INTO v_msg_id
  FROM facai.mail_messages m
  WHERE m.workspace_id = p_ws
    AND m.account_id = p_account_id
    AND m.external_id = p_message_external_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH deleted_cache AS (
    DELETE FROM facai.mail_asset_cache c
    USING facai.mail_asset_refs r
    WHERE c.asset_id = r.asset_id
      AND r.workspace_id = p_ws
      AND r.account_id = p_account_id
      AND r.message_id = v_msg_id
    RETURNING c.asset_id, c.generation, c.object_key
  ),
  queued AS (
    INSERT INTO facai.mail_r2_delete_queue (
      workspace_id, account_id, asset_id, generation, object_key, reason
    )
    SELECT p_ws, p_account_id, d.asset_id, d.generation, d.object_key, 'message_invalidated'
    FROM deleted_cache d
    ON CONFLICT (object_key) DO NOTHING
    RETURNING facai.mail_r2_delete_queue.object_key
  )
  SELECT d.object_key FROM deleted_cache d;

  DELETE FROM facai.mail_asset_refs r
  WHERE r.workspace_id = p_ws
    AND r.account_id = p_account_id
    AND r.message_id = v_msg_id;
END
$fn$;
REVOKE ALL ON FUNCTION facai.invalidate_mail_assets_for_message(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.invalidate_mail_assets_for_message(uuid,uuid,text) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.invalidate_mail_asset_cache_generation(
  p_ws uuid,
  p_account_id uuid,
  p_asset_id uuid,
  p_generation uuid
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  v_deleted integer := 0;
BEGIN
  WITH deleted_rows AS (
    DELETE FROM facai.mail_asset_cache c
    USING facai.mail_asset_refs r
    WHERE c.asset_id = r.asset_id
      AND r.workspace_id = p_ws
      AND r.account_id = p_account_id
      AND r.asset_id = p_asset_id
      AND c.generation = p_generation
    RETURNING c.asset_id, c.generation, c.object_key
  ),
  queued AS (
    INSERT INTO facai.mail_r2_delete_queue (
      workspace_id, account_id, asset_id, generation, object_key, reason
    )
    SELECT p_ws, p_account_id, d.asset_id, d.generation, d.object_key, 'generation_invalidated'
    FROM deleted_rows d
    ON CONFLICT (object_key) DO NOTHING
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted FROM deleted_rows;
  RETURN v_deleted;
END
$fn$;
REVOKE ALL ON FUNCTION facai.invalidate_mail_asset_cache_generation(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.invalidate_mail_asset_cache_generation(uuid,uuid,uuid,uuid) TO getrich_mail_app, getrich_mail_sync;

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
    SELECT c.asset_id, c.source_revision, c.variant
    FROM facai.mail_asset_cache c
    WHERE c.expires_at <= pg_catalog.now()
    ORDER BY c.expires_at ASC
    LIMIT GREATEST(1, LEAST(p_limit, 1000))
  ),
  deleted AS (
    DELETE FROM facai.mail_asset_cache c
    USING expired e
    WHERE c.asset_id = e.asset_id
      AND c.source_revision = e.source_revision
      AND c.variant = e.variant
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
    ORDER BY q.next_retry_at ASC, q.created_at ASC
    LIMIT GREATEST(1, LEAST(p_limit, 200))
    FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    UPDATE facai.mail_r2_delete_queue q
    SET next_retry_at = pg_catalog.now() + interval '30 seconds'
    FROM due
    WHERE q.id = due.id
    RETURNING q.id, q.object_key, q.attempts
  )
  SELECT c.id, c.object_key, c.attempts FROM claimed c;
END
$fn$;
REVOKE ALL ON FUNCTION facai.claim_mail_r2_delete_batch(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.claim_mail_r2_delete_batch(integer) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.complete_mail_r2_delete(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  v_deleted integer := 0;
BEGIN
  DELETE FROM facai.mail_r2_delete_queue WHERE id = p_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END
$fn$;
REVOKE ALL ON FUNCTION facai.complete_mail_r2_delete(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.complete_mail_r2_delete(uuid) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.fail_mail_r2_delete(
  p_id uuid,
  p_error text,
  p_backoff_seconds integer DEFAULT 60
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  UPDATE facai.mail_r2_delete_queue
  SET
    attempts = attempts + 1,
    last_error = left(COALESCE(p_error, 'delete_failed'), 256),
    next_retry_at = pg_catalog.now() + make_interval(secs => GREATEST(5, LEAST(p_backoff_seconds, 86400)))
  WHERE id = p_id;
END
$fn$;
REVOKE ALL ON FUNCTION facai.fail_mail_r2_delete(uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.fail_mail_r2_delete(uuid,text,integer) TO getrich_mail_app, getrich_mail_sync;

-- Avoid write amplification when read/label sync projects unchanged asset metadata.
CREATE OR REPLACE FUNCTION facai.ensure_mail_asset_refs_for_message_uuid(
  p_message_id uuid,
  p_part_refs text[],
  p_cids text[],
  p_part_kinds text[],
  p_mime_types text[],
  p_byte_sizes bigint[],
  p_source_revisions text[],
  p_allow_revision_update boolean DEFAULT false
)
RETURNS TABLE (
  part_ref text,
  cid text,
  part_kind text,
  asset_id uuid,
  source_revision text,
  auth_generation bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  v_ws uuid;
  v_acct uuid;
  v_gen bigint;
BEGIN
  SELECT m.workspace_id, m.account_id, a.auth_generation::bigint
    INTO v_ws, v_acct, v_gen
  FROM facai.mail_messages m
  JOIN facai.mail_accounts a
    ON a.workspace_id = m.workspace_id
   AND a.id = m.account_id
  WHERE m.id = p_message_id
    AND m.deleted_at IS NULL
    AND a.disconnected_at IS NULL
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  WITH input_rows AS (
    SELECT
      u.part_ref,
      NULLIF(btrim(u.cid), '') AS cid,
      CASE WHEN u.part_kind IN ('att', 'cid') THEN u.part_kind ELSE 'att' END AS part_kind,
      COALESCE(NULLIF(btrim(u.mime_type), ''), 'application/octet-stream') AS mime_type,
      u.byte_size,
      u.source_revision
    FROM unnest(
      p_part_refs,
      p_cids,
      p_part_kinds,
      p_mime_types,
      p_byte_sizes,
      p_source_revisions
    ) AS u(part_ref, cid, part_kind, mime_type, byte_size, source_revision)
    WHERE u.part_ref IS NOT NULL AND btrim(u.part_ref) <> ''
      AND u.source_revision IS NOT NULL AND btrim(u.source_revision) <> ''
  )
  INSERT INTO facai.mail_asset_refs (
    workspace_id, account_id, message_id, part_ref, cid, part_kind, mime_type, byte_size, source_revision, auth_generation
  )
  SELECT
    v_ws, v_acct, p_message_id, r.part_ref, r.cid, r.part_kind, r.mime_type, r.byte_size, r.source_revision, v_gen
  FROM input_rows r
  ON CONFLICT (workspace_id, account_id, message_id, part_ref)
  DO UPDATE SET
    cid = COALESCE(EXCLUDED.cid, facai.mail_asset_refs.cid),
    part_kind = CASE
      WHEN facai.mail_asset_refs.auth_generation < EXCLUDED.auth_generation
        OR p_allow_revision_update
      THEN EXCLUDED.part_kind
      ELSE facai.mail_asset_refs.part_kind
    END,
    mime_type = CASE
      WHEN facai.mail_asset_refs.auth_generation < EXCLUDED.auth_generation
        OR p_allow_revision_update
      THEN EXCLUDED.mime_type
      ELSE facai.mail_asset_refs.mime_type
    END,
    byte_size = CASE
      WHEN facai.mail_asset_refs.auth_generation < EXCLUDED.auth_generation
        OR p_allow_revision_update
      THEN EXCLUDED.byte_size
      ELSE facai.mail_asset_refs.byte_size
    END,
    source_revision = CASE
      WHEN facai.mail_asset_refs.auth_generation < EXCLUDED.auth_generation
        OR p_allow_revision_update
      THEN EXCLUDED.source_revision
      ELSE facai.mail_asset_refs.source_revision
    END,
    auth_generation = EXCLUDED.auth_generation,
    updated_at = pg_catalog.now()
  WHERE facai.mail_asset_refs.auth_generation <= EXCLUDED.auth_generation
    AND (
      facai.mail_asset_refs.auth_generation < EXCLUDED.auth_generation
      OR (EXCLUDED.cid IS NOT NULL AND facai.mail_asset_refs.cid IS DISTINCT FROM EXCLUDED.cid)
      OR (
        p_allow_revision_update AND (
          facai.mail_asset_refs.part_kind IS DISTINCT FROM EXCLUDED.part_kind
          OR facai.mail_asset_refs.mime_type IS DISTINCT FROM EXCLUDED.mime_type
          OR facai.mail_asset_refs.byte_size IS DISTINCT FROM EXCLUDED.byte_size
          OR facai.mail_asset_refs.source_revision IS DISTINCT FROM EXCLUDED.source_revision
        )
      )
    );

  RETURN QUERY
  SELECT r.part_ref, r.cid, r.part_kind, r.asset_id, r.source_revision, r.auth_generation
  FROM facai.mail_asset_refs r
  WHERE r.workspace_id = v_ws
    AND r.account_id = v_acct
    AND r.message_id = p_message_id
    AND r.part_ref = ANY(p_part_refs);
END
$fn$;
REVOKE ALL ON FUNCTION facai.ensure_mail_asset_refs_for_message_uuid(uuid,text[],text[],text[],text[],bigint[],text[],boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.ensure_mail_asset_refs_for_message_uuid(uuid,text[],text[],text[],text[],bigint[],text[],boolean) TO getrich_mail_app, getrich_mail_sync;
