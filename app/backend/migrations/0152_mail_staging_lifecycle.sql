-- 0152: preserve user-owned staged originals while bounding disposable preparation
-- and retired identity garbage, and enforce one budget across all upload types.
ALTER TABLE facai.mail_staged_attachment_preparations
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT pg_catalog.now();

CREATE OR REPLACE FUNCTION facai.prepare_mail_draft_attachments(
  p_ws uuid, p_account_id uuid, p_auth_generation bigint, p_owner_scope text,
  p_draft_local_id uuid, p_preparation_key uuid, p_finish boolean
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  v_current uuid;
BEGIN
  -- The same lock as staging serializes preparation fences and byte accounting.
  PERFORM 1 FROM facai.mail_accounts a
  WHERE a.workspace_id = p_ws AND a.id = p_account_id
    AND a.disconnected_at IS NULL AND a.auth_generation::bigint = p_auth_generation
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'identity_changed_reauth_required';
  END IF;
  IF EXISTS (SELECT 1 FROM facai.mail_staged_attachment_revoked_keys k
    WHERE k.workspace_id = p_ws AND k.account_id = p_account_id
      AND k.auth_generation = p_auth_generation AND k.owner_scope = p_owner_scope
      AND k.draft_local_id = p_draft_local_id AND k.client_upload_key = '*') THEN
    RETURN false;
  END IF;
  SELECT preparation_key INTO v_current
  FROM facai.mail_staged_attachment_preparations
  WHERE workspace_id = p_ws AND account_id = p_account_id
    AND auth_generation = p_auth_generation AND owner_scope = p_owner_scope
    AND draft_local_id = p_draft_local_id;
  IF p_finish AND v_current IS DISTINCT FROM p_preparation_key THEN
    RETURN false;
  ELSIF NOT p_finish AND v_current = p_preparation_key THEN
    UPDATE facai.mail_staged_attachment_preparations
    SET updated_at = pg_catalog.now()
    WHERE workspace_id = p_ws AND account_id = p_account_id
      AND auth_generation = p_auth_generation AND owner_scope = p_owner_scope
      AND draft_local_id = p_draft_local_id;
    RETURN true;
  END IF;

  DELETE FROM facai.mail_staged_attachments s
  WHERE s.workspace_id = p_ws AND s.account_id = p_account_id
    AND s.auth_generation = p_auth_generation AND s.owner_scope = p_owner_scope
    AND s.draft_local_id = p_draft_local_id AND s.bound_send_job_id IS NULL
    AND s.client_upload_key LIKE 'prep:%';

  IF p_finish THEN
    DELETE FROM facai.mail_staged_attachment_preparations
    WHERE workspace_id = p_ws AND account_id = p_account_id
      AND auth_generation = p_auth_generation AND owner_scope = p_owner_scope
      AND draft_local_id = p_draft_local_id;
  ELSE
    INSERT INTO facai.mail_staged_attachment_preparations
      (workspace_id, account_id, auth_generation, owner_scope, draft_local_id, preparation_key)
      VALUES (p_ws, p_account_id, p_auth_generation, p_owner_scope, p_draft_local_id, p_preparation_key)
    ON CONFLICT (workspace_id, account_id, auth_generation, owner_scope, draft_local_id)
    DO UPDATE SET preparation_key = EXCLUDED.preparation_key, updated_at = pg_catalog.now();
  END IF;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.prepare_mail_draft_attachments(uuid,uuid,bigint,text,uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.prepare_mail_draft_attachments(uuid,uuid,bigint,text,uuid,uuid,boolean) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.stage_mail_draft_attachment(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_owner_scope text,
  p_draft_local_id uuid,
  p_client_upload_key text,
  p_filename text,
  p_content_type text,
  p_content_id text,
  p_byte_size bigint,
  p_sha256 text,
  p_content_bytes bytea
)
RETURNS TABLE (
  id uuid,
  filename text,
  content_type text,
  content_id text,
  byte_size bigint,
  sha256 text,
  auth_generation bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  v_acct_gen bigint;
  v_disconnected timestamptz;
  v_existing_id uuid;
  v_total_bytes bigint;
  v_total_count integer;
  v_clean_cid text;
  v_clean_key text;
  v_preparation uuid;
BEGIN
  IF p_owner_scope IS NULL OR btrim(p_owner_scope) = '' THEN
    RAISE EXCEPTION 'invalid_owner_scope';
  END IF;
  IF p_byte_size < 0 OR p_byte_size > 18000000 OR pg_catalog.octet_length(p_content_bytes) <> p_byte_size THEN
    RAISE EXCEPTION 'mail_size_limit';
  END IF;

  -- Lock mailbox row FOR UPDATE to serialize concurrent staging SUM/COUNT checks.
  SELECT a.auth_generation::bigint, a.disconnected_at
    INTO v_acct_gen, v_disconnected
  FROM facai.mail_accounts a
  WHERE a.workspace_id = p_ws AND a.id = p_account_id
  FOR UPDATE;

  IF NOT FOUND OR v_disconnected IS NOT NULL OR v_acct_gen <> p_auth_generation THEN
    RAISE EXCEPTION 'identity_changed_reauth_required';
  END IF;

  v_clean_cid := NULLIF(btrim(COALESCE(p_content_id, '')), '');
  v_clean_key := NULLIF(btrim(COALESCE(p_client_upload_key, '')), '');

  IF EXISTS (SELECT 1 FROM facai.mail_staged_attachment_revoked_keys k
    WHERE k.workspace_id = p_ws AND k.account_id = p_account_id
      AND k.auth_generation = p_auth_generation AND k.owner_scope = p_owner_scope
      AND k.draft_local_id = p_draft_local_id AND (k.client_upload_key = v_clean_key OR k.client_upload_key = '*')) THEN
    RAISE EXCEPTION 'staged_attachment_removed';
  END IF;

  -- Every upload pays the same active preparation budget, not just generated parts.
  SELECT preparation_key INTO v_preparation
  FROM facai.mail_staged_attachment_preparations
  WHERE workspace_id = p_ws AND account_id = p_account_id
    AND auth_generation = p_auth_generation AND owner_scope = p_owner_scope
    AND draft_local_id = p_draft_local_id;
  IF v_clean_key LIKE 'prep:%' THEN
    IF v_preparation IS NULL OR split_part(v_clean_key, ':', 2) <> v_preparation::text THEN
      RAISE EXCEPTION 'staged_attachment_preparation_changed';
    END IF;
    UPDATE facai.mail_staged_attachment_preparations
    SET updated_at = pg_catalog.now()
    WHERE workspace_id = p_ws AND account_id = p_account_id
      AND auth_generation = p_auth_generation AND owner_scope = p_owner_scope
      AND draft_local_id = p_draft_local_id;
  END IF;

  -- Idempotent retry when the same client_upload_key is re-submitted for this draft & generation.
  IF v_clean_key IS NOT NULL THEN
    SELECT s.id INTO v_existing_id
    FROM facai.mail_staged_attachments s
    WHERE s.workspace_id = p_ws
      AND s.account_id = p_account_id
      AND s.auth_generation = p_auth_generation
      AND s.owner_scope = p_owner_scope
      AND s.draft_local_id = p_draft_local_id
      AND s.client_upload_key = v_clean_key
      AND s.sha256 = p_sha256
      AND s.filename = p_filename
      AND s.content_type = COALESCE(NULLIF(btrim(p_content_type), ''), 'application/octet-stream')
      AND s.content_id IS NOT DISTINCT FROM v_clean_cid
      AND s.bound_send_job_id IS NULL
      AND s.released_at IS NULL
    LIMIT 1;

    IF v_existing_id IS NOT NULL THEN
      RETURN QUERY
      SELECT s.id, s.filename, s.content_type, s.content_id, s.byte_size, s.sha256, s.auth_generation
      FROM facai.mail_staged_attachments s
      WHERE s.id = v_existing_id;
      RETURN;
    END IF;
  END IF;

  SELECT COALESCE(SUM(s.byte_size), 0)::bigint, COUNT(*)::integer
    INTO v_total_bytes, v_total_count
  FROM facai.mail_staged_attachments s
  WHERE s.workspace_id = p_ws
    AND s.account_id = p_account_id
    AND s.auth_generation = p_auth_generation
    AND s.owner_scope = p_owner_scope
    AND s.draft_local_id = p_draft_local_id
    AND s.released_at IS NULL
    AND s.bound_send_job_id IS NULL
    AND (s.client_upload_key IS NULL OR s.client_upload_key NOT LIKE 'prep:%'
      OR (v_preparation IS NOT NULL AND split_part(s.client_upload_key, ':', 2) = v_preparation::text));

  IF v_total_count >= 40 OR v_total_bytes + p_byte_size > 18000000 THEN
    RAISE EXCEPTION 'mail_size_limit';
  END IF;

  RETURN QUERY
  INSERT INTO facai.mail_staged_attachments (
    workspace_id,
    account_id,
    auth_generation,
    owner_scope,
    draft_local_id,
    client_upload_key,
    filename,
    content_type,
    content_id,
    byte_size,
    sha256,
    content_bytes
  )
  VALUES (
    p_ws,
    p_account_id,
    p_auth_generation,
    p_owner_scope,
    p_draft_local_id,
    v_clean_key,
    p_filename,
    COALESCE(NULLIF(btrim(p_content_type), ''), 'application/octet-stream'),
    v_clean_cid,
    p_byte_size,
    p_sha256,
    p_content_bytes
  )
  RETURNING
    facai.mail_staged_attachments.id,
    facai.mail_staged_attachments.filename,
    facai.mail_staged_attachments.content_type,
    facai.mail_staged_attachments.content_id,
    facai.mail_staged_attachments.byte_size,
    facai.mail_staged_attachments.sha256,
    facai.mail_staged_attachments.auth_generation;
END
$fn$;
REVOKE ALL ON FUNCTION facai.stage_mail_draft_attachment(uuid,uuid,bigint,text,uuid,text,text,text,text,bigint,text,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.stage_mail_draft_attachment(uuid,uuid,bigint,text,uuid,text,text,text,text,bigint,text,bytea) TO getrich_mail_app, getrich_mail_sync;

-- The active authorization generation is authoritative. An ordinary selected
-- attachment in the current generation is never age-expired: its formal draft
-- can exist only on the user's offline device. Preparations are reconstructible
-- and are removable only when idle for an entire day. Job-bound bytes are
-- untouched, even if the mailbox was disconnected or reauthorized.
CREATE OR REPLACE FUNCTION facai.prune_mail_staging_garbage(p_limit integer DEFAULT 100)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  v_limit integer := LEAST(200, GREATEST(1, COALESCE(p_limit, 100)));
  v_deleted integer;
BEGIN
  -- Acquire row locks on the exact bounded candidate set, using the same
  -- mailbox/attachment lock order as staging and preparation; avoid waiting
  -- behind queue transitions or live uploads.
  WITH candidates AS MATERIALIZED (
    SELECT a.workspace_id, a.id
    FROM facai.mail_accounts a
    WHERE EXISTS (
      SELECT 1 FROM facai.mail_staged_attachments s
      WHERE s.workspace_id = a.workspace_id AND s.account_id = a.id
        AND s.bound_send_job_id IS NULL
        AND (s.auth_generation <> a.auth_generation::bigint
             OR a.disconnected_at IS NOT NULL
             OR (s.client_upload_key LIKE 'prep:%' AND NOT EXISTS (
               SELECT 1 FROM facai.mail_staged_attachment_preparations p
               WHERE p.workspace_id = s.workspace_id AND p.account_id = s.account_id
                 AND p.auth_generation = s.auth_generation AND p.owner_scope = s.owner_scope
                 AND p.draft_local_id = s.draft_local_id
                 AND p.preparation_key::text = split_part(s.client_upload_key, ':', 2)))
             OR EXISTS (SELECT 1 FROM facai.mail_staged_attachment_revoked_keys k
               WHERE k.workspace_id = s.workspace_id AND k.account_id = s.account_id
                 AND k.auth_generation = s.auth_generation AND k.owner_scope = s.owner_scope
                 AND k.draft_local_id = s.draft_local_id AND k.client_upload_key = '*'))
    )
    OR EXISTS (
      SELECT 1 FROM facai.mail_staged_attachment_preparations p
      WHERE p.workspace_id = a.workspace_id AND p.account_id = a.id
        AND (p.auth_generation <> a.auth_generation::bigint
             OR a.disconnected_at IS NOT NULL
             OR p.updated_at < pg_catalog.now() - interval '1 day')
    )
    OR EXISTS (
      SELECT 1 FROM facai.mail_staged_attachment_revoked_keys k
      WHERE k.workspace_id = a.workspace_id AND k.account_id = a.id
        AND (k.auth_generation <> a.auth_generation::bigint OR a.disconnected_at IS NOT NULL
          OR (k.client_upload_key <> '*' AND EXISTS (
            SELECT 1 FROM facai.mail_staged_attachment_revoked_keys t
            WHERE t.workspace_id = k.workspace_id AND t.account_id = k.account_id
              AND t.auth_generation = k.auth_generation AND t.owner_scope = k.owner_scope
              AND t.draft_local_id = k.draft_local_id AND t.client_upload_key = '*')))
    )
    ORDER BY a.workspace_id, a.id LIMIT v_limit FOR UPDATE SKIP LOCKED
  ), retired AS MATERIALIZED (
    SELECT a.workspace_id, a.id, a.auth_generation::bigint AS current_generation, a.disconnected_at
    FROM facai.mail_accounts a JOIN candidates c ON c.workspace_id = a.workspace_id AND c.id = a.id
  ), prune_preparations AS MATERIALIZED (
    SELECT p.ctid AS rid, p.workspace_id, p.account_id, p.auth_generation, p.owner_scope, p.draft_local_id
    FROM facai.mail_staged_attachment_preparations p JOIN retired a ON
      a.workspace_id = p.workspace_id AND a.id = p.account_id
    WHERE p.auth_generation <> a.current_generation OR a.disconnected_at IS NOT NULL
       OR p.updated_at < pg_catalog.now() - interval '1 day'
    LIMIT v_limit
  ), drop_preparations AS (
    DELETE FROM facai.mail_staged_attachment_preparations p
      USING prune_preparations t WHERE p.ctid = t.rid
      RETURNING p.workspace_id, p.account_id, p.auth_generation, p.owner_scope, p.draft_local_id
  ), prune_bytes AS MATERIALIZED (
    SELECT s.id FROM facai.mail_staged_attachments s JOIN retired a ON
      a.workspace_id = s.workspace_id AND a.id = s.account_id
    WHERE s.bound_send_job_id IS NULL
      AND (s.auth_generation <> a.current_generation OR a.disconnected_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM facai.mail_staged_attachment_revoked_keys k
          WHERE k.workspace_id = s.workspace_id AND k.account_id = s.account_id
            AND k.auth_generation = s.auth_generation AND k.owner_scope = s.owner_scope
            AND k.draft_local_id = s.draft_local_id AND k.client_upload_key = '*')
        OR (s.client_upload_key LIKE 'prep:%' AND (
          NOT EXISTS (SELECT 1 FROM facai.mail_staged_attachment_preparations p
            WHERE p.workspace_id = s.workspace_id AND p.account_id = s.account_id
              AND p.auth_generation = s.auth_generation AND p.owner_scope = s.owner_scope
              AND p.draft_local_id = s.draft_local_id
              AND p.preparation_key::text = split_part(s.client_upload_key, ':', 2))
          OR EXISTS (
            SELECT 1 FROM drop_preparations p WHERE p.workspace_id = s.workspace_id AND p.account_id = s.account_id
              AND p.auth_generation = s.auth_generation AND p.owner_scope = s.owner_scope AND p.draft_local_id = s.draft_local_id))))
    LIMIT v_limit FOR UPDATE OF s SKIP LOCKED
  ), drop_bytes AS (
    DELETE FROM facai.mail_staged_attachments s USING prune_bytes q
      WHERE s.id = q.id AND s.bound_send_job_id IS NULL RETURNING 1
  ), prune_keys AS MATERIALIZED (
    SELECT k.ctid AS rid FROM facai.mail_staged_attachment_revoked_keys k JOIN retired a ON
      a.workspace_id = k.workspace_id AND a.id = k.account_id
    WHERE k.auth_generation <> a.current_generation OR a.disconnected_at IS NOT NULL
      OR (k.client_upload_key <> '*' AND EXISTS (
          SELECT 1 FROM facai.mail_staged_attachment_revoked_keys t
          WHERE t.workspace_id = k.workspace_id AND t.account_id = k.account_id
            AND t.auth_generation = k.auth_generation AND t.owner_scope = k.owner_scope
            AND t.draft_local_id = k.draft_local_id AND t.client_upload_key = '*'))
    LIMIT v_limit
  ), drop_keys AS (
    DELETE FROM facai.mail_staged_attachment_revoked_keys k
      USING prune_keys q WHERE k.ctid = q.rid RETURNING 1
  )
  SELECT (SELECT count(*) FROM drop_preparations) + (SELECT count(*) FROM drop_bytes)
       + (SELECT count(*) FROM drop_keys) INTO v_deleted;
  RETURN v_deleted;
END
$fn$;
REVOKE ALL ON FUNCTION facai.prune_mail_staging_garbage(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.prune_mail_staging_garbage(integer) TO getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.discard_mail_draft_staged_attachments(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_owner_scope text,
  p_draft_local_id uuid
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  v_deleted integer := 0;
BEGIN
  PERFORM 1 FROM facai.mail_accounts a
  WHERE a.workspace_id = p_ws AND a.id = p_account_id
    AND a.disconnected_at IS NULL AND a.auth_generation::bigint = p_auth_generation
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'identity_changed_reauth_required';
  END IF;
  IF EXISTS (SELECT 1 FROM facai.mail_staged_attachments s
    WHERE s.workspace_id = p_ws AND s.account_id = p_account_id
      AND s.auth_generation = p_auth_generation AND s.owner_scope = p_owner_scope
      AND s.draft_local_id = p_draft_local_id AND s.bound_send_job_id IS NOT NULL) THEN
    -- Negative means blocked, not an idempotent successful removal.
    RETURN -1;
  END IF;
  INSERT INTO facai.mail_staged_attachment_revoked_keys
    VALUES (p_ws, p_account_id, p_auth_generation, p_owner_scope, p_draft_local_id, '*')
    ON CONFLICT DO NOTHING;
  DELETE FROM facai.mail_staged_attachment_preparations
  WHERE workspace_id = p_ws AND account_id = p_account_id
    AND auth_generation = p_auth_generation AND owner_scope = p_owner_scope
    AND draft_local_id = p_draft_local_id;
  DELETE FROM facai.mail_staged_attachments s
  WHERE s.workspace_id = p_ws
    AND s.account_id = p_account_id
    AND s.auth_generation = p_auth_generation
    AND s.owner_scope = p_owner_scope
    AND s.draft_local_id = p_draft_local_id
    AND s.bound_send_job_id IS NULL;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$fn$;
REVOKE ALL ON FUNCTION facai.discard_mail_draft_staged_attachments(uuid,uuid,bigint,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.discard_mail_draft_staged_attachments(uuid,uuid,bigint,text,uuid) TO getrich_mail_app, getrich_mail_sync;
