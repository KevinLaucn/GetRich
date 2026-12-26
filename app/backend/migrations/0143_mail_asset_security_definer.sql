-- Controlled SECURITY DEFINER functions for mail_asset_refs and mail_asset_cache.
-- Never grants raw table SELECT/INSERT/DELETE to getrich_mail_app or getrich_mail_sync.

CREATE OR REPLACE FUNCTION facai.ensure_mail_asset_refs_batch(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_message_external_id text,
  p_part_refs text[],
  p_cids text[],
  p_part_kinds text[],
  p_mime_types text[],
  p_byte_sizes bigint[],
  p_source_revisions text[]
)
RETURNS TABLE (
  part_ref text,
  asset_id uuid,
  source_revision text,
  auth_generation bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  v_msg_id uuid;
  v_acct_gen bigint;
  v_disconnected timestamptz;
BEGIN
  SELECT a.auth_generation::bigint, a.disconnected_at
    INTO v_acct_gen, v_disconnected
  FROM facai.mail_accounts a
  WHERE a.workspace_id = p_ws AND a.id = p_account_id;

  IF NOT FOUND OR v_disconnected IS NOT NULL OR v_acct_gen <> p_auth_generation THEN
    RETURN;
  END IF;

  SELECT m.id
    INTO v_msg_id
  FROM facai.mail_messages m
  WHERE m.workspace_id = p_ws
    AND m.account_id = p_account_id
    AND m.external_id = p_message_external_id
    AND m.deleted_at IS NULL;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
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
  ),
  upserted AS (
    INSERT INTO facai.mail_asset_refs (
      workspace_id, account_id, message_id, part_ref, cid, part_kind, mime_type, byte_size, source_revision, auth_generation
    )
    SELECT
      p_ws, p_account_id, v_msg_id, r.part_ref, r.cid, r.part_kind, r.mime_type, r.byte_size, r.source_revision, p_auth_generation
    FROM input_rows r
    ON CONFLICT (workspace_id, account_id, message_id, part_ref)
    DO UPDATE SET
      cid = COALESCE(EXCLUDED.cid, facai.mail_asset_refs.cid),
      part_kind = EXCLUDED.part_kind,
      mime_type = EXCLUDED.mime_type,
      byte_size = EXCLUDED.byte_size,
      source_revision = EXCLUDED.source_revision,
      auth_generation = EXCLUDED.auth_generation,
      updated_at = pg_catalog.now()
    WHERE facai.mail_asset_refs.auth_generation <= EXCLUDED.auth_generation
    RETURNING
      facai.mail_asset_refs.part_ref,
      facai.mail_asset_refs.asset_id,
      facai.mail_asset_refs.source_revision,
      facai.mail_asset_refs.auth_generation
  )
  SELECT up.part_ref, up.asset_id, up.source_revision, up.auth_generation
  FROM upserted up;
END
$fn$;
REVOKE ALL ON FUNCTION facai.ensure_mail_asset_refs_batch(uuid,uuid,bigint,text,text[],text[],text[],text[],bigint[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.ensure_mail_asset_refs_batch(uuid,uuid,bigint,text,text[],text[],text[],text[],bigint[],text[]) TO getrich_mail_app, getrich_mail_sync;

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
    AND a.auth_generation::bigint = p_auth_generation
    AND m.external_id = p_message_external_id
    AND m.deleted_at IS NULL
    AND r.part_ref = p_part_ref
    AND r.source_revision = p_source_revision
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
  v_valid boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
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
      AND a.auth_generation::bigint = p_auth_generation
      AND m.deleted_at IS NULL
  ) INTO v_valid;

  IF NOT COALESCE(v_valid, false) THEN
    RETURN false;
  END IF;

  INSERT INTO facai.mail_asset_cache (
    asset_id, source_revision, variant, generation, object_key, byte_size, mime, digest, written_at, expires_at
  )
  VALUES (
    p_asset_id, p_source_revision, p_variant, p_generation, p_object_key, p_byte_size, p_mime, p_digest, p_written_at, p_expires_at
  )
  ON CONFLICT (asset_id, source_revision, variant)
  DO UPDATE SET
    generation = EXCLUDED.generation,
    object_key = EXCLUDED.object_key,
    byte_size = EXCLUDED.byte_size,
    mime = EXCLUDED.mime,
    digest = EXCLUDED.digest,
    written_at = EXCLUDED.written_at,
    expires_at = EXCLUDED.expires_at
  WHERE facai.mail_asset_cache.written_at <= EXCLUDED.written_at;

  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.upsert_mail_asset_cache(uuid,uuid,bigint,uuid,text,text,uuid,text,bigint,text,text,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.upsert_mail_asset_cache(uuid,uuid,bigint,uuid,text,text,uuid,text,bigint,text,text,timestamptz,timestamptz) TO getrich_mail_app, getrich_mail_sync;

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
  DELETE FROM facai.mail_asset_cache c
  USING facai.mail_asset_refs r
  WHERE c.asset_id = r.asset_id
    AND r.workspace_id = p_ws
    AND r.account_id = p_account_id
    AND r.asset_id = p_asset_id
    AND c.generation = p_generation;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$fn$;
REVOKE ALL ON FUNCTION facai.invalidate_mail_asset_cache_generation(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.invalidate_mail_asset_cache_generation(uuid,uuid,uuid,uuid) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.invalidate_mail_assets_for_account(
  p_ws uuid,
  p_account_id uuid,
  p_max_invalid_generation bigint
)
RETURNS TABLE (object_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  RETURN QUERY
  WITH deleted_cache AS (
    DELETE FROM facai.mail_asset_cache c
    USING facai.mail_asset_refs r
    WHERE c.asset_id = r.asset_id
      AND r.workspace_id = p_ws
      AND r.account_id = p_account_id
      AND r.auth_generation <= p_max_invalid_generation
    RETURNING c.object_key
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
    RETURNING c.object_key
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

CREATE OR REPLACE FUNCTION facai.reclaim_expired_mail_asset_cache(
  p_limit integer DEFAULT 200
)
RETURNS TABLE (object_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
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
    RETURNING c.object_key
  )
  SELECT d.object_key FROM deleted d;
END
$fn$;
REVOKE ALL ON FUNCTION facai.reclaim_expired_mail_asset_cache(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.reclaim_expired_mail_asset_cache(integer) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.ensure_mail_asset_refs_for_message_uuid(
  p_message_id uuid,
  p_part_refs text[],
  p_cids text[],
  p_part_kinds text[],
  p_mime_types text[],
  p_byte_sizes bigint[],
  p_source_revisions text[]
)
RETURNS TABLE (
  part_ref text,
  cid text,
  part_kind text,
  asset_id uuid,
  source_revision text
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

  RETURN QUERY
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
  ),
  upserted AS (
    INSERT INTO facai.mail_asset_refs (
      workspace_id, account_id, message_id, part_ref, cid, part_kind, mime_type, byte_size, source_revision, auth_generation
    )
    SELECT
      v_ws, v_acct, p_message_id, r.part_ref, r.cid, r.part_kind, r.mime_type, r.byte_size, r.source_revision, v_gen
    FROM input_rows r
    ON CONFLICT (workspace_id, account_id, message_id, part_ref)
    DO UPDATE SET
      cid = COALESCE(EXCLUDED.cid, facai.mail_asset_refs.cid),
      part_kind = EXCLUDED.part_kind,
      mime_type = EXCLUDED.mime_type,
      byte_size = EXCLUDED.byte_size,
      source_revision = EXCLUDED.source_revision,
      auth_generation = EXCLUDED.auth_generation,
      updated_at = pg_catalog.now()
    WHERE facai.mail_asset_refs.auth_generation <= EXCLUDED.auth_generation
    RETURNING
      facai.mail_asset_refs.part_ref,
      facai.mail_asset_refs.cid,
      facai.mail_asset_refs.part_kind,
      facai.mail_asset_refs.asset_id,
      facai.mail_asset_refs.source_revision
  )
  SELECT up.part_ref, up.cid, up.part_kind, up.asset_id, up.source_revision
  FROM upserted up;
END
$fn$;
REVOKE ALL ON FUNCTION facai.ensure_mail_asset_refs_for_message_uuid(uuid,text[],text[],text[],text[],bigint[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.ensure_mail_asset_refs_for_message_uuid(uuid,text[],text[],text[],text[],bigint[],text[]) TO getrich_mail_app, getrich_mail_sync;
