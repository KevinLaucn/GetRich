-- 0151: Durable staged draft attachments (18,000,000-byte total limit, independent of 30d R2 mail cache).
-- Never grants raw table access to getrich_mail_app or getrich_mail_sync.

CREATE TABLE IF NOT EXISTS facai.mail_staged_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  auth_generation bigint NOT NULL,
  owner_scope text NOT NULL,
  draft_local_id uuid NOT NULL,
  client_upload_key text,
  filename text NOT NULL,
  content_type text NOT NULL DEFAULT 'application/octet-stream',
  content_id text,
  byte_size bigint NOT NULL CHECK (byte_size >= 0 AND byte_size <= 18000000),
  sha256 text NOT NULL,
  content_bytes bytea NOT NULL,
  bound_send_job_id uuid,
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT mail_staged_attachments_account_fk
    FOREIGN KEY (workspace_id, account_id)
    REFERENCES facai.mail_accounts (workspace_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS mail_staged_attachments_draft_idx
  ON facai.mail_staged_attachments (workspace_id, account_id, draft_local_id)
  WHERE released_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS mail_staged_attachments_client_key_uq
  ON facai.mail_staged_attachments (workspace_id, account_id, auth_generation, owner_scope, draft_local_id, client_upload_key)
  WHERE released_at IS NULL AND client_upload_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS mail_staged_attachments_send_job_idx
  ON facai.mail_staged_attachments (bound_send_job_id)
  WHERE bound_send_job_id IS NOT NULL;

REVOKE ALL ON TABLE facai.mail_staged_attachments FROM PUBLIC;

-- Generated inline parts and forwarded attachments are disposable preparation
-- artifacts, not the user's selected draft files. Fence delayed/aborted requests
-- by preparation generation so their bytes cannot contaminate a later attempt.
CREATE TABLE facai.mail_staged_attachment_preparations (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  auth_generation bigint NOT NULL,
  owner_scope text NOT NULL,
  draft_local_id uuid NOT NULL,
  preparation_key uuid NOT NULL,
  PRIMARY KEY (workspace_id, account_id, auth_generation, owner_scope, draft_local_id),
  FOREIGN KEY (workspace_id, account_id)
    REFERENCES facai.mail_accounts (workspace_id, id) ON DELETE CASCADE
);
REVOKE ALL ON TABLE facai.mail_staged_attachment_preparations FROM PUBLIC;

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
      VALUES (p_ws, p_account_id, p_auth_generation, p_owner_scope, p_draft_local_id, p_preparation_key)
    ON CONFLICT (workspace_id, account_id, auth_generation, owner_scope, draft_local_id)
    DO UPDATE SET preparation_key = EXCLUDED.preparation_key;
  END IF;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.prepare_mail_draft_attachments(uuid,uuid,bigint,text,uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.prepare_mail_draft_attachments(uuid,uuid,bigint,text,uuid,uuid,boolean) TO getrich_mail_app, getrich_mail_sync;

-- A selected-file removal can race the upload before its HTTP response
-- arrives. A scoped key tombstone prevents a late commit from resurrecting it.
CREATE TABLE facai.mail_staged_attachment_revoked_keys (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  auth_generation bigint NOT NULL,
  owner_scope text NOT NULL,
  draft_local_id uuid NOT NULL,
  client_upload_key text NOT NULL,
  PRIMARY KEY (workspace_id, account_id, auth_generation, owner_scope, draft_local_id, client_upload_key),
  FOREIGN KEY (workspace_id, account_id)
    REFERENCES facai.mail_accounts (workspace_id, id) ON DELETE CASCADE
);
REVOKE ALL ON TABLE facai.mail_staged_attachment_revoked_keys FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.revoke_mail_draft_attachment_key(
  p_ws uuid, p_account_id uuid, p_auth_generation bigint, p_owner_scope text,
  p_draft_local_id uuid, p_client_upload_key text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  IF p_client_upload_key IS NULL OR btrim(p_client_upload_key) = ''
      OR length(p_client_upload_key) > 128 OR p_client_upload_key = '*' OR p_client_upload_key LIKE 'prep:%' THEN
    RAISE EXCEPTION 'invalid_mail_input';
  END IF;
  PERFORM 1 FROM facai.mail_accounts a
  WHERE a.workspace_id = p_ws AND a.id = p_account_id
    AND a.disconnected_at IS NULL AND a.auth_generation::bigint = p_auth_generation
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'identity_changed_reauth_required';
  END IF;
  -- Never change a bound send's originals. The caller is removing its
  -- editable draft selection, not revoking an admitted message.
  IF EXISTS (SELECT 1 FROM facai.mail_staged_attachments s
    WHERE s.workspace_id = p_ws AND s.account_id = p_account_id
      AND s.auth_generation = p_auth_generation AND s.owner_scope = p_owner_scope
      AND s.draft_local_id = p_draft_local_id AND s.client_upload_key = p_client_upload_key
      AND s.bound_send_job_id IS NOT NULL) THEN
    RETURN false;
  END IF;
  INSERT INTO facai.mail_staged_attachment_revoked_keys
    VALUES (p_ws, p_account_id, p_auth_generation, p_owner_scope, p_draft_local_id, p_client_upload_key)
    ON CONFLICT DO NOTHING;
  DELETE FROM facai.mail_staged_attachments s
  WHERE s.workspace_id = p_ws AND s.account_id = p_account_id
    AND s.auth_generation = p_auth_generation AND s.owner_scope = p_owner_scope
    AND s.draft_local_id = p_draft_local_id AND s.client_upload_key = p_client_upload_key
    AND s.bound_send_job_id IS NULL;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.revoke_mail_draft_attachment_key(uuid,uuid,bigint,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.revoke_mail_draft_attachment_key(uuid,uuid,bigint,text,uuid,text) TO getrich_mail_app, getrich_mail_sync;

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

  IF v_clean_key LIKE 'prep:%' THEN
    SELECT preparation_key INTO v_preparation
    FROM facai.mail_staged_attachment_preparations
    WHERE workspace_id = p_ws AND account_id = p_account_id
      AND auth_generation = p_auth_generation AND owner_scope = p_owner_scope
      AND draft_local_id = p_draft_local_id;
    IF v_preparation IS NULL OR split_part(v_clean_key, ':', 2) <> v_preparation::text THEN
      RAISE EXCEPTION 'staged_attachment_preparation_changed';
    END IF;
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

CREATE OR REPLACE FUNCTION facai.list_mail_draft_staged_attachments(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_owner_scope text,
  p_draft_local_id uuid
)
RETURNS TABLE (
  id uuid,
  filename text,
  content_type text,
  content_id text,
  byte_size bigint,
  sha256 text,
  auth_generation bigint,
  bound_send_job_id uuid
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  RETURN QUERY
  SELECT
    s.id,
    s.filename,
    s.content_type,
    s.content_id,
    s.byte_size,
    s.sha256,
    s.auth_generation,
    s.bound_send_job_id
  FROM facai.mail_staged_attachments s
  JOIN facai.mail_accounts a
    ON a.workspace_id = s.workspace_id
   AND a.id = s.account_id
  WHERE s.workspace_id = p_ws
    AND s.account_id = p_account_id
    AND s.auth_generation = p_auth_generation
    AND a.disconnected_at IS NULL
    AND a.auth_generation::bigint = p_auth_generation
    AND s.owner_scope = p_owner_scope
    AND s.draft_local_id = p_draft_local_id
    AND s.released_at IS NULL
  ORDER BY s.created_at ASC, s.id ASC;
END
$fn$;
REVOKE ALL ON FUNCTION facai.list_mail_draft_staged_attachments(uuid,uuid,bigint,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.list_mail_draft_staged_attachments(uuid,uuid,bigint,text,uuid) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.delete_mail_draft_staged_attachment(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_owner_scope text,
  p_draft_local_id uuid,
  p_staged_id uuid
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  v_deleted integer := 0;
BEGIN
  DELETE FROM facai.mail_staged_attachments s
  WHERE s.id = p_staged_id
    AND s.workspace_id = p_ws
    AND s.account_id = p_account_id
    AND s.auth_generation = p_auth_generation
    AND s.owner_scope = p_owner_scope
    AND s.draft_local_id = p_draft_local_id
    AND s.bound_send_job_id IS NULL;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END
$fn$;
REVOKE ALL ON FUNCTION facai.delete_mail_draft_staged_attachment(uuid,uuid,bigint,text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.delete_mail_draft_staged_attachment(uuid,uuid,bigint,text,uuid,uuid) TO getrich_mail_app, getrich_mail_sync;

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
    RETURN 0;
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

CREATE OR REPLACE FUNCTION facai.read_mail_staged_attachments_for_send(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_owner_scope text,
  p_draft_local_id uuid,
  p_staged_ids uuid[]
)
RETURNS TABLE (
  id uuid,
  filename text,
  content_type text,
  content_id text,
  byte_size bigint,
  sha256 text,
  content_bytes bytea
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  v_acct_gen bigint;
  v_disconnected timestamptz;
BEGIN
  SELECT a.auth_generation::bigint, a.disconnected_at
    INTO v_acct_gen, v_disconnected
  FROM facai.mail_accounts a
  WHERE a.workspace_id = p_ws AND a.id = p_account_id
  FOR SHARE;

  IF NOT FOUND OR v_disconnected IS NOT NULL OR v_acct_gen <> p_auth_generation THEN
    RAISE EXCEPTION 'identity_changed_reauth_required';
  END IF;

  RETURN QUERY
  SELECT
    s.id,
    s.filename,
    s.content_type,
    s.content_id,
    s.byte_size,
    s.sha256,
    s.content_bytes
  FROM facai.mail_staged_attachments s
  WHERE s.id = ANY(p_staged_ids)
    AND s.workspace_id = p_ws
    AND s.account_id = p_account_id
    AND s.auth_generation = p_auth_generation
    AND s.owner_scope = p_owner_scope
    AND s.draft_local_id = p_draft_local_id
    AND s.released_at IS NULL
    AND s.bound_send_job_id IS NULL;
END
$fn$;
REVOKE ALL ON FUNCTION facai.read_mail_staged_attachments_for_send(uuid,uuid,bigint,text,uuid,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_mail_staged_attachments_for_send(uuid,uuid,bigint,text,uuid,uuid[]) TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.bind_mail_staged_attachments_to_send(
  p_ws uuid,
  p_account_id uuid,
  p_auth_generation bigint,
  p_owner_scope text,
  p_draft_local_id uuid,
  p_staged_ids uuid[],
  p_send_job_id uuid
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  v_updated integer := 0;
BEGIN
  -- Binding must refer to the just-admitted Gmail job and its exact draft claim.
  -- The caller creates both in the same transaction, before the worker can see the job.
  IF NOT EXISTS (
    SELECT 1 FROM facai.background_jobs j
    JOIN facai.mail_draft_send_claims c ON c.workspace_id = j.workspace_id AND c.job_id = j.id
    JOIN facai.mail_accounts a ON a.workspace_id = p_ws AND a.id = p_account_id
      AND a.connector = 'gmail' AND a.grant_id = c.grant_ref
    -- Mail sends occupy the system queue workspace; mailbox records use
    -- their own workspace. Join the claimed grant to the exact mailbox instead.
    WHERE j.id = p_send_job_id AND j.workspace_id = '00000000-0000-0000-0000-000000000001'::uuid
      AND j.queue = 'mail_send' AND j.job_type = 'mail.send'
      AND j.payload->>'account_id' = c.grant_ref
      AND j.status = 'pending' AND j.payload->>'provider' = 'gmail'
      AND j.payload->>'accountUuid' = p_account_id::text
      AND j.payload->>'authGeneration' = p_auth_generation::text
      AND c.owner_scope = p_owner_scope AND c.local_draft_id = p_draft_local_id
      AND j.payload->>'owner_scope' = p_owner_scope
  ) THEN
    RAISE EXCEPTION 'staged_attachment_job_conflict';
  END IF;
  PERFORM 1 FROM facai.mail_accounts a
    WHERE a.workspace_id = p_ws AND a.id = p_account_id
      AND a.disconnected_at IS NULL AND a.auth_generation::bigint = p_auth_generation
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'identity_changed_reauth_required';
  END IF;
  UPDATE facai.mail_staged_attachments s
  SET
    bound_send_job_id = p_send_job_id,
    updated_at = pg_catalog.now()
  WHERE s.id = ANY(p_staged_ids)
    AND s.workspace_id = p_ws
    AND s.account_id = p_account_id
    AND s.auth_generation = p_auth_generation
    AND s.owner_scope = p_owner_scope
    AND s.draft_local_id = p_draft_local_id
    AND s.released_at IS NULL
    AND (s.bound_send_job_id IS NULL OR s.bound_send_job_id = p_send_job_id);
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = cardinality(p_staged_ids) THEN
    DELETE FROM facai.mail_staged_attachment_preparations
    WHERE workspace_id = p_ws AND account_id = p_account_id
      AND auth_generation = p_auth_generation AND owner_scope = p_owner_scope
      AND draft_local_id = p_draft_local_id;
    DELETE FROM facai.mail_staged_attachments s
    WHERE s.workspace_id = p_ws AND s.account_id = p_account_id
      AND s.auth_generation = p_auth_generation AND s.owner_scope = p_owner_scope
      AND s.draft_local_id = p_draft_local_id AND s.bound_send_job_id IS NULL
      AND s.client_upload_key LIKE 'prep:%';
  END IF;
  RETURN v_updated;
END
$fn$;
REVOKE ALL ON FUNCTION facai.bind_mail_staged_attachments_to_send(uuid,uuid,bigint,text,uuid,uuid[],uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.bind_mail_staged_attachments_to_send(uuid,uuid,bigint,text,uuid,uuid[],uuid) TO getrich_mail_app, getrich_mail_sync;

-- Make attachment lifecycle a transactionally enforced consequence of the
-- authoritative queue transition, including lease expiry and restart recovery.
-- A timeout or retry is NEVER evidence that Gmail did not send the message.
CREATE OR REPLACE FUNCTION facai.reconcile_mail_staged_attachment_job()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
BEGIN
  IF NEW.queue <> 'mail_send' OR NEW.job_type <> 'mail.send'
     OR NEW.payload->>'provider' IS DISTINCT FROM 'gmail'
     OR NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'succeeded'
     AND NULLIF(NEW.payload->>'sent_copy_confirmed_at', '') IS NOT NULL THEN
    DELETE FROM facai.mail_staged_attachments WHERE bound_send_job_id = NEW.id;
  ELSIF NEW.status IN ('failed', 'cancelled')
     AND NEW.mail_submission_started IS NOT TRUE
     AND COALESCE(NULLIF(NEW.payload->>'submissionPhase', ''), NEW.payload->>'submission_phase', 'pending')
         NOT IN ('submitting', 'submitted_uncertain', 'accepted') THEN
    UPDATE facai.mail_staged_attachments
      SET bound_send_job_id = NULL, updated_at = pg_catalog.now()
      WHERE bound_send_job_id = NEW.id;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION facai.reconcile_mail_staged_attachment_job() FROM PUBLIC;
CREATE TRIGGER reconcile_mail_staged_attachment_job
  AFTER UPDATE OF status ON facai.background_jobs
  FOR EACH ROW EXECUTE FUNCTION facai.reconcile_mail_staged_attachment_job();
