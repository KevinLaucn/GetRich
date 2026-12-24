-- Gmail second-round closure hardening:
-- 1. A1: Persistent mailbox identity (google_sub, auth_generation) on facai.mail_accounts
--        survives disconnect; sub mismatch isolates into a brand-new account_id & freezes legacy jobs.
-- 2. H6: Version & lease guards at the transaction entry of gmail_upsert_message & delete.
-- 3. H2: Resumable history pagination state on gmail_mailbox_sync.
-- 4. U3: Authoritative local message_id / conversation_id resolution for sent mail receipts.
-- 5. U7: Persistent Gmail draft mapping table for idempotent draft save & conflict detection.
-- 6. U8: Native Gmail archiveReady evidence in list_desktop_mail_sync_batch.

-- =====================================================================
-- 1. A1: Durable Mailbox Identity & Generation on facai.mail_accounts
-- =====================================================================
ALTER TABLE facai.mail_accounts
  ADD COLUMN IF NOT EXISTS google_sub text,
  ADD COLUMN IF NOT EXISTS auth_generation integer NOT NULL DEFAULT 1;

UPDATE facai.mail_accounts a
SET google_sub = coalesce(nullif(a.google_sub, ''), c.google_sub),
    auth_generation = greatest(a.auth_generation, c.auth_generation)
FROM facai.gmail_oauth_credentials c
WHERE c.workspace_id = a.workspace_id
  AND c.account_id = a.id
  AND a.connector = 'gmail';

CREATE OR REPLACE FUNCTION facai.gmail_disconnect_account(target_grant_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  ws uuid;
  acct uuid;
BEGIN
  SELECT a.workspace_id, a.id INTO ws, acct
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio'
    AND a.connector = 'gmail'
    AND a.grant_id = target_grant_id
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace';
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Preserve google_sub for future identity verification and bump auth_generation
  -- so any pre-disconnect queued jobs, sync leases, or drafts are invalidated.
  UPDATE facai.mail_accounts
  SET disconnected_at = clock_timestamp(),
      auth_status = 'disconnected',
      reauth_reason = 'user_disconnected',
      auth_generation = auth_generation + 1
  WHERE workspace_id = ws AND id = acct;

  DELETE FROM facai.gmail_oauth_credentials
  WHERE workspace_id = ws AND account_id = acct;

  -- Freeze any pending/running mail_send jobs for this disconnected grant so they
  -- can never auto-send under a future re-authorization.
  UPDATE facai.background_jobs
  SET status = 'blocked',
      next_run_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE workspace_id = '00000000-0000-0000-0000-000000000001'
    AND queue = 'mail_send'
    AND job_type IN ('mail.send', 'mail.send_followup')
    AND status IN ('pending', 'running')
    AND payload->>'account_id' = target_grant_id;

  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_disconnect_account(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_disconnect_account(text) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.gmail_upsert_account_with_sub(
  app_client_id text,
  account_grant text,
  account_email text,
  google_sub_val text,
  sender_name_val text DEFAULT NULL
)
RETURNS TABLE (
  workspace_id uuid,
  account_id uuid,
  auth_generation integer,
  identity_reset boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
  ws uuid;
  acct uuid;
  clean_email text;
  clean_sub text;
  existing_rec record;
  next_gen integer := 1;
  did_reset boolean := false;
BEGIN
  clean_email := lower(btrim(coalesce(account_email, '')));
  clean_sub := btrim(coalesce(google_sub_val, ''));
  IF char_length(coalesce(app_client_id, '')) NOT BETWEEN 1 AND 256
    OR char_length(coalesce(account_grant, '')) NOT BETWEEN 1 AND 1024
    OR char_length(clean_email) NOT BETWEEN 3 AND 254
    OR position('@' IN clean_email) < 2
    OR char_length(clean_sub) = 0
  THEN
    RAISE EXCEPTION 'Invalid Gmail mailbox identity';
  END IF;

  SELECT w.id INTO STRICT ws FROM facai.workspaces w WHERE w.slug = 'studio';

  SELECT a.id, a.google_sub, a.auth_generation, a.disconnected_at, a.provider_application_id
  INTO existing_rec
  FROM facai.mail_accounts a
  WHERE a.workspace_id = ws
    AND a.connector = 'gmail'
    AND a.grant_id = account_grant
  FOR UPDATE;

  IF FOUND THEN
    IF existing_rec.google_sub IS NOT NULL
      AND btrim(existing_rec.google_sub) <> ''
      AND btrim(existing_rec.google_sub) <> clean_sub
    THEN
      IF existing_rec.disconnected_at IS NULL THEN
        RAISE EXCEPTION 'identity_mismatch';
      END IF;
      -- Different Google person binding the same email after disconnect:
      -- retire old account_id under an archived grant_id so history/sync/drafts are NEVER inherited.
      UPDATE facai.mail_accounts
      SET grant_id = 'disconnected:' || existing_rec.id::text || ':' || account_grant,
          auth_generation = existing_rec.auth_generation + 1
      WHERE facai.mail_accounts.workspace_id = ws
        AND facai.mail_accounts.id = existing_rec.id;

      UPDATE facai.background_jobs
      SET status = 'blocked',
          next_run_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE facai.background_jobs.workspace_id = '00000000-0000-0000-0000-000000000001'
        AND queue = 'mail_send'
        AND job_type IN ('mail.send', 'mail.send_followup')
        AND status IN ('pending', 'running')
        AND payload->>'account_id' = account_grant;

      did_reset := true;
    ELSE
      acct := existing_rec.id;
      IF existing_rec.disconnected_at IS NOT NULL
        OR existing_rec.provider_application_id IS DISTINCT FROM app_client_id
      THEN
        next_gen := existing_rec.auth_generation + 1;
      ELSE
        next_gen := existing_rec.auth_generation;
      END IF;

      UPDATE facai.mail_accounts
      SET address = clean_email,
          provider_application_id = app_client_id,
          provider_region = 'google',
          auth_status = 'active',
          reauth_reason = NULL,
          disconnected_at = NULL,
          google_sub = coalesce(nullif(btrim(existing_rec.google_sub), ''), clean_sub),
          auth_generation = next_gen
      WHERE facai.mail_accounts.workspace_id = ws
        AND facai.mail_accounts.id = acct;
    END IF;
  END IF;

  IF acct IS NULL THEN
    INSERT INTO facai.mail_accounts AS a
      (workspace_id, address, provider, connector, grant_id, visibility,
       provider_application_id, provider_region, auth_status, reauth_reason,
       disconnected_at, google_sub, auth_generation)
    VALUES
      (ws, clean_email, 'google', 'gmail', account_grant, 'workspace',
       app_client_id, 'google', 'active', NULL, NULL, clean_sub, 1)
    RETURNING a.id INTO acct;
    next_gen := 1;
  END IF;

  IF sender_name_val IS NOT NULL AND btrim(sender_name_val) <> '' THEN
    UPDATE facai.mail_accounts
    SET sender_display_name = CASE WHEN sender_display_name = '' THEN left(btrim(sender_name_val), 100) ELSE sender_display_name END
    WHERE facai.mail_accounts.workspace_id = ws AND facai.mail_accounts.id = acct;
  END IF;

  INSERT INTO facai.mail_account_rebindings (workspace_id, legacy_account_id, gmail_account_id, verified_email)
  SELECT ws, legacy.id, acct, clean_email
  FROM facai.mail_accounts legacy
  WHERE legacy.workspace_id = ws
    AND legacy.connector = 'nylas'
    AND lower(btrim(legacy.address)) = clean_email
  ON CONFLICT (workspace_id, legacy_account_id) DO NOTHING;

  RETURN QUERY SELECT ws, acct, next_gen, did_reset;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_upsert_account_with_sub(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_upsert_account_with_sub(text, text, text, text, text) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.gmail_resolve_account_identity(target_grant_id text)
RETURNS TABLE (
  workspace_id uuid,
  account_id uuid,
  email text,
  auth_status text,
  google_sub text,
  auth_generation integer
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT a.workspace_id, a.id, a.address, a.auth_status, a.google_sub, a.auth_generation
  FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id = a.workspace_id
  WHERE w.slug = 'studio'
    AND a.connector = 'gmail'
    AND a.grant_id = target_grant_id
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
  LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_resolve_account_identity(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_resolve_account_identity(text)
  TO getrich_mail_app, getrich_mail_sync;

-- =====================================================================
-- 2. H2: Resumable History Pagination State
-- =====================================================================
ALTER TABLE facai.gmail_mailbox_sync
  ADD COLUMN IF NOT EXISTS history_page_token text,
  ADD COLUMN IF NOT EXISTS history_target_id numeric(20, 0);

-- =====================================================================
-- 3. H6: Version & Lease Guards in gmail_upsert_message
-- =====================================================================
CREATE OR REPLACE FUNCTION facai.gmail_upsert_message(
  ws uuid,
  acct uuid,
  msg jsonb,
  observed timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  thread_ref uuid;
  message_ref uuid;
  ext_id text;
  ext_thread_id text;
  msg_date timestamptz;
  label_arr text[];
  new_history_id numeric(20, 0);
  expected_lease uuid;
  existing_msg record;
  repair_before timestamptz;
BEGIN
  ext_id := msg->>'id';
  ext_thread_id := msg->>'thread_id';
  IF coalesce(length(ext_id), 0) NOT BETWEEN 1 AND 1024
    OR coalesce(length(ext_thread_id), 0) NOT BETWEEN 1 AND 1024
    OR observed IS NULL
  THEN
    RAISE EXCEPTION 'Invalid Gmail message identity';
  END IF;

  IF nullif(msg->>'expected_lease_token', '') IS NOT NULL THEN
    expected_lease := (msg->>'expected_lease_token')::uuid;
    -- Hold the lease row until the complete message/parts/repair write commits.
    -- Otherwise a replacement lease or OAuth rebind could win after an EXISTS check.
    PERFORM 1 FROM facai.gmail_mailbox_sync s
    WHERE s.workspace_id = ws
      AND s.account_id = acct
      AND s.sync_lease_token = expected_lease
      AND s.sync_lease_until > clock_timestamp()
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'stale_sync_lease';
    END IF;
    repair_before := nullif(msg->>'repair_observed_before', '')::timestamptz;
  END IF;

  new_history_id := nullif(msg->>'gmail_history_id', '')::numeric(20, 0);

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  SELECT m.id, m.gmail_history_id, m.deleted_at
  INTO existing_msg
  FROM facai.mail_messages m
  WHERE m.workspace_id = ws
    AND m.account_id = acct
    AND m.external_id = ext_id
  FOR UPDATE;

  IF FOUND THEN
    IF existing_msg.gmail_history_id IS NOT NULL
      AND (new_history_id IS NULL OR new_history_id < existing_msg.gmail_history_id)
    THEN
      RETURN existing_msg.id;
    END IF;

    IF existing_msg.deleted_at IS NOT NULL
      AND (
        new_history_id IS NULL
        OR existing_msg.gmail_history_id IS NULL
        OR new_history_id <= existing_msg.gmail_history_id
      )
    THEN
      RETURN existing_msg.id;
    END IF;
  END IF;

  msg_date := to_timestamp((msg->>'date')::double precision);
  SELECT coalesce(array_agg(x), '{}'::text[])
    INTO label_arr
    FROM jsonb_array_elements_text(coalesce(msg->'label_ids', '[]'::jsonb)) x;

  INSERT INTO facai.mail_threads AS t (workspace_id, account_id, external_id, subject, last_activity_at)
  VALUES (ws, acct, ext_thread_id, msg->>'subject', msg_date)
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    subject = CASE
      WHEN t.last_activity_at IS NULL OR excluded.last_activity_at >= t.last_activity_at
        THEN coalesce(excluded.subject, t.subject)
      ELSE t.subject
    END,
    last_activity_at = greatest(t.last_activity_at, excluded.last_activity_at)
  RETURNING id INTO thread_ref;

  INSERT INTO facai.mail_messages AS m (
    workspace_id, account_id, thread_id, external_id,
    sender, recipients, message_at, subject, snippet,
    body_text, body_html, direction, unread, starred,
    provider_observed_at, archive_seen_at,
    rfc_message_id, in_reply_to, references_header,
    gmail_history_id, gmail_internal_date_ms, gmail_label_ids, deleted_at
  )
  VALUES (
    ws, acct, thread_ref, ext_id,
    msg->'from',
    jsonb_strip_nulls(jsonb_build_object(
      'to', msg->'to',
      'cc', msg->'cc',
      'bcc', msg->'bcc',
      'reply_to', msg->'reply_to'
    )),
    msg_date,
    msg->>'subject',
    msg->>'snippet',
    msg->>'body_text',
    msg->>'body_html',
    msg->>'direction',
    coalesce((msg->>'unread')::boolean, false),
    coalesce((msg->>'starred')::boolean, false),
    observed,
    observed,
    msg->>'rfc_message_id',
    msg->>'in_reply_to',
    msg->>'references_header',
    new_history_id,
    (msg->>'gmail_internal_date_ms')::bigint,
    label_arr,
    NULL
  )
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    thread_id = excluded.thread_id,
    sender = coalesce(excluded.sender, m.sender),
    recipients = m.recipients || excluded.recipients,
    message_at = coalesce(excluded.message_at, m.message_at),
    subject = coalesce(excluded.subject, m.subject),
    snippet = coalesce(excluded.snippet, m.snippet),
    body_text = coalesce(excluded.body_text, m.body_text),
    body_html = coalesce(excluded.body_html, m.body_html),
    direction = coalesce(excluded.direction, m.direction),
    unread = excluded.unread,
    starred = excluded.starred,
    provider_observed_at = greatest(m.provider_observed_at, observed),
    archive_seen_at = greatest(m.archive_seen_at, observed),
    rfc_message_id = coalesce(excluded.rfc_message_id, m.rfc_message_id),
    in_reply_to = coalesce(excluded.in_reply_to, m.in_reply_to),
    references_header = coalesce(excluded.references_header, m.references_header),
    gmail_history_id = greatest(m.gmail_history_id, excluded.gmail_history_id),
    gmail_internal_date_ms = coalesce(excluded.gmail_internal_date_ms, m.gmail_internal_date_ms),
    gmail_label_ids = excluded.gmail_label_ids,
    deleted_at = NULL
  RETURNING id INTO message_ref;

  IF jsonb_typeof(msg->'body_html') = 'string' OR jsonb_typeof(msg->'body_text') = 'string' THEN
    INSERT INTO facai.mail_message_bodies AS b (workspace_id, account_id, message_id, original_body, archived_at)
    VALUES (ws, acct, message_ref, coalesce(msg->>'body_html', msg->>'body_text', ''), observed)
    ON CONFLICT (workspace_id, account_id, message_id) DO UPDATE SET
      original_body = excluded.original_body,
      archived_at = excluded.archived_at;
  END IF;

  DELETE FROM facai.mail_message_participants p
  WHERE p.workspace_id = ws AND p.account_id = acct AND p.message_id = message_ref;

  INSERT INTO facai.mail_message_participants (workspace_id, account_id, message_id, address_type, address, display_name)
  SELECT ws, acct, message_ref, k, v->>'email', v->>'name'
  FROM unnest(ARRAY['from','to','cc','bcc','reply_to']) AS k
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(msg->k) = 'array' THEN msg->k ELSE '[]'::jsonb END
  ) v
  WHERE length(v->>'email') BETWEEN 1 AND 320
  ON CONFLICT DO NOTHING;

  IF jsonb_typeof(msg->'attachments') = 'array' THEN
    DELETE FROM facai.mail_attachments a
    WHERE a.workspace_id = ws AND a.message_id = message_ref;
    INSERT INTO facai.mail_attachments
      (workspace_id, message_id, external_id, filename, mime_type, byte_size, is_inline, content_id, content_disposition)
    SELECT ws, message_ref, v->>'id', v->>'filename', v->>'content_type', (v->>'size')::bigint,
      coalesce((v->>'is_inline')::boolean, false), v->>'content_id', v->>'content_disposition'
    FROM jsonb_array_elements(msg->'attachments') v
    WHERE length(v->>'id') BETWEEN 1 AND 1024
    ON CONFLICT DO NOTHING;
  END IF;

  INSERT INTO facai.mail_folders (workspace_id, account_id, external_id, name, attributes)
  SELECT ws, acct, f, f,
    CASE f
      WHEN 'INBOX' THEN ARRAY['\Inbox']
      WHEN 'SENT' THEN ARRAY['\Sent']
      WHEN 'TRASH' THEN ARRAY['\Trash']
      WHEN 'SPAM' THEN ARRAY['\Junk']
      WHEN 'DRAFT' THEN ARRAY['\Drafts']
      WHEN 'STARRED' THEN ARRAY['\Flagged']
      WHEN 'IMPORTANT' THEN ARRAY['\Important']
      ELSE '{}'::text[]
    END
  FROM unnest(label_arr) f
  WHERE length(f) BETWEEN 1 AND 1024
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    attributes = CASE
      WHEN facai.mail_folders.attributes = '{}'::text[] THEN excluded.attributes
      ELSE facai.mail_folders.attributes
    END;

  DELETE FROM facai.mail_message_folders f
  WHERE f.workspace_id = ws AND f.account_id = acct AND f.message_id = message_ref;

  INSERT INTO facai.mail_message_folders (workspace_id, account_id, message_id, folder_id)
  SELECT ws, acct, message_ref, f.id
  FROM facai.mail_folders f
  WHERE f.workspace_id = ws AND f.account_id = acct AND f.external_id = ANY(label_arr)
  ON CONFLICT DO NOTHING;

  -- Only an actual accepted authoritative fetch can resolve repair, in the
  -- same transaction. An earlier fetch cannot erase a later failure.
  IF expected_lease IS NOT NULL AND repair_before IS NOT NULL AND new_history_id IS NOT NULL THEN
    UPDATE facai.gmail_bad_messages b
    SET resolved_at = greatest(observed, clock_timestamp())
    WHERE b.workspace_id = ws AND b.account_id = acct AND b.external_message_id = ext_id
      AND b.resolved_at IS NULL AND b.last_failed_at <= repair_before;
  END IF;

  RETURN message_ref;
END
$fn$;

-- =====================================================================
-- 4. U3: Local ID Mapping for Sent Mail Receipts
-- =====================================================================
CREATE OR REPLACE FUNCTION facai.resolve_sent_mail_local_refs(
  app_id text,
  region text,
  grant_ref text,
  provider_msg_id text
)
RETURNS TABLE (local_message_id uuid, local_thread_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT m.id AS local_message_id,
         coalesce(ct.conversation_id, m.thread_id) AS local_thread_id
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_messages m
    ON m.workspace_id = a.workspace_id
   AND m.account_id = a.account_id
   AND m.external_id = provider_msg_id
   AND m.deleted_at IS NULL
  LEFT JOIN facai.mail_conversation_threads ct
    ON ct.workspace_id = m.workspace_id
   AND ct.account_id = m.account_id
   AND ct.thread_id = m.thread_id
   AND ct.unlinked_at IS NULL
  LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION facai.resolve_sent_mail_local_refs(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.resolve_sent_mail_local_refs(text, text, text, text) TO getrich_mail_app;

-- =====================================================================
-- 5. U7: Persistent Draft Mappings
-- =====================================================================
CREATE TABLE IF NOT EXISTS facai.gmail_draft_mappings (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  local_draft_id uuid NOT NULL,
  provider_draft_id text NOT NULL,
  content_digest text NOT NULL,
  last_revision text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, account_id, local_draft_id),
  FOREIGN KEY (workspace_id, account_id)
    REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);
REVOKE ALL ON facai.gmail_draft_mappings FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.gmail_get_draft_mapping(
  p_ws uuid,
  p_acct uuid,
  p_local_draft_id uuid
)
RETURNS TABLE (
  provider_draft_id text,
  content_digest text,
  last_revision text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT provider_draft_id, content_digest, last_revision
  FROM facai.gmail_draft_mappings
  WHERE workspace_id = p_ws
    AND account_id = p_acct
    AND local_draft_id = p_local_draft_id
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_get_draft_mapping(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_get_draft_mapping(uuid, uuid, uuid) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.gmail_upsert_draft_mapping(
  p_ws uuid,
  p_acct uuid,
  p_local_draft_id uuid,
  p_provider_draft_id text,
  p_content_digest text,
  p_last_revision text
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  INSERT INTO facai.gmail_draft_mappings
    (workspace_id, account_id, local_draft_id, provider_draft_id, content_digest, last_revision, updated_at)
  VALUES
    (p_ws, p_acct, p_local_draft_id, p_provider_draft_id, p_content_digest, p_last_revision, clock_timestamp())
  ON CONFLICT (workspace_id, account_id, local_draft_id) DO UPDATE SET
    provider_draft_id = excluded.provider_draft_id,
    content_digest = excluded.content_digest,
    last_revision = excluded.last_revision,
    updated_at = clock_timestamp()
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_upsert_draft_mapping(uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_upsert_draft_mapping(uuid, uuid, uuid, text, text, text) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.gmail_delete_draft_mapping(
  p_ws uuid,
  p_acct uuid,
  p_local_draft_id uuid
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  DELETE FROM facai.gmail_draft_mappings
  WHERE workspace_id = p_ws
    AND account_id = p_acct
    AND local_draft_id = p_local_draft_id
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_delete_draft_mapping(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_delete_draft_mapping(uuid, uuid, uuid) TO getrich_mail_app;

-- =====================================================================
-- 6. U8: Native Gmail archiveReady in list_desktop_mail_sync_batch
-- =====================================================================
CREATE OR REPLACE FUNCTION facai.list_desktop_mail_sync_batch(
  app_id text,
  region text,
  grant_ref text,
  since_at timestamptz,
  updated_after timestamptz,
  cursor_ts timestamptz,
  cursor_id uuid,
  batch_limit integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, n.provider,
           coalesce(c.changed_at + interval '1 microsecond', 'epoch'::timestamptz) AS next_change,
           CASE
             WHEN n.connector = 'gmail' THEN
               (gs.last_full_sync_at IS NOT NULL
                AND gs.bootstrap_page_token IS NULL
                AND gs.sync_status IN ('idle', 'repair_needed'))
             ELSE
               (s.last_success_at IS NOT NULL)
           END AS archive_ready
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id, gs.account_id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
      AND s.sync_scope = 'nylas-archive-v1'
    LEFT JOIN facai.desktop_mail_clock c ON (c.workspace_id,c.account_id)=(a.workspace_id,a.account_id)
  ),
  lim AS (
    SELECT least(greatest(coalesce(batch_limit, 25), 1), 50) AS n
  ),
  candidates AS MATERIALIZED (
    SELECT
      m.workspace_id,
      m.account_id,
      m.id AS message_id,
      m.external_id AS provider_message_id,
      m.thread_id,
      t.external_id AS provider_thread_id,
      t.subject AS thread_subject,
      t.last_activity_at AS thread_last_activity_at,
      ct.conversation_id,
      conv.custom_subject,
      m.message_at,
      changes.scan_ts,
      m.subject,
      m.snippet,
      m.sender,
      m.recipients,
      coalesce(m.unread, false) AS unread,
      coalesce(m.starred, false) AS starred,
      m.deleted_at,
      b.original_body,
      s.provider
    FROM scope s
    JOIN facai.mail_messages m USING (workspace_id, account_id)
    JOIN facai.mail_threads t ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
      AND ct.unlinked_at IS NULL
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id, conv.account_id, conv.id) = (m.workspace_id, m.account_id, ct.conversation_id)
    LEFT JOIN facai.mail_message_bodies b ON (b.workspace_id, b.account_id, b.message_id) = (m.workspace_id, m.account_id, m.id)
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN updated_after IS NULL THEN coalesce(m.message_at, 'epoch'::timestamptz)
        ELSE m.desktop_changed_at
      END AS scan_ts
    ) changes
    WHERE (since_at IS NULL OR m.message_at IS NULL OR m.message_at >= since_at)
      AND (
        (updated_after IS NULL AND m.deleted_at IS NULL
          AND (cursor_id IS NULL OR (changes.scan_ts, m.id) < (cursor_ts, cursor_id)))
        OR
        (updated_after IS NOT NULL
          AND changes.scan_ts >= updated_after
          AND (cursor_id IS NULL OR (changes.scan_ts, m.id) > (cursor_ts, cursor_id)))
      )
    ORDER BY
      CASE WHEN updated_after IS NULL THEN changes.scan_ts END DESC NULLS LAST,
      CASE WHEN updated_after IS NULL THEN m.id END DESC,
      CASE WHEN updated_after IS NOT NULL THEN changes.scan_ts END ASC NULLS LAST,
      CASE WHEN updated_after IS NOT NULL THEN m.id END ASC
    LIMIT (SELECT n + 1 FROM lim)
  ),
  page AS MATERIALIZED (
    SELECT * FROM candidates
    ORDER BY
      CASE WHEN updated_after IS NULL THEN scan_ts END DESC NULLS LAST,
      CASE WHEN updated_after IS NULL THEN message_id END DESC,
      CASE WHEN updated_after IS NOT NULL THEN scan_ts END ASC NULLS LAST,
      CASE WHEN updated_after IS NOT NULL THEN message_id END ASC
    LIMIT (SELECT n FROM lim)
  ),
  meta AS (
    SELECT
      coalesce((SELECT bool_or(archive_ready) FROM scope), false) AS archive_ready,
      (SELECT count(*) > (SELECT n FROM lim) FROM candidates) AS has_more,
      (SELECT max(next_change) FROM scope) AS server_time
  ),
  last_row AS (
    SELECT
      scan_ts AS next_ts,
      message_id AS next_id
    FROM page
    ORDER BY
      CASE WHEN updated_after IS NULL THEN scan_ts END ASC,
      CASE WHEN updated_after IS NULL THEN message_id END ASC,
      CASE WHEN updated_after IS NOT NULL THEN scan_ts END DESC,
      CASE WHEN updated_after IS NOT NULL THEN message_id END DESC
    LIMIT 1
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM scope) THEN jsonb_build_object(
    'archiveReady', (SELECT archive_ready FROM meta),
    'serverTime', (SELECT server_time FROM meta),
    'hasMore', (SELECT has_more FROM meta),
    'nextCursorTs', CASE WHEN (SELECT has_more FROM meta) THEN (SELECT next_ts FROM last_row) END,
    'nextCursorId', CASE WHEN (SELECT has_more FROM meta) THEN (SELECT next_id FROM last_row) END,
    'items', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'messageId', p.message_id,
        'providerMessageId', p.provider_message_id,
        'threadId', p.thread_id,
        'providerThreadId', p.provider_thread_id,
        'conversationId', p.conversation_id,
        'customSubject', p.custom_subject,
        'threadSubject', p.thread_subject,
        'threadLastActivityAt', extract(epoch FROM p.thread_last_activity_at)::bigint,
        'timestamp', extract(epoch FROM p.message_at)::bigint,
        'subject', p.subject,
        'snippet', p.snippet,
        'from', coalesce(p.sender, '[]'::jsonb),
        'to', coalesce(p.recipients->'to', '[]'::jsonb),
        'cc', coalesce(p.recipients->'cc', '[]'::jsonb),
        'bcc', coalesce(p.recipients->'bcc', '[]'::jsonb),
        'replyTo', coalesce(p.recipients->'reply_to', '[]'::jsonb),
        'unread', p.unread,
        'starred', p.starred,
        'deletedAt', CASE WHEN p.deleted_at IS NOT NULL THEN to_char(p.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
        'body', p.original_body,
        'folders', coalesce((
          SELECT jsonb_agg(DISTINCT role_name)
          FROM (
            SELECT CASE
              WHEN '\inbox' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'INBOX') THEN 'inbox'
              WHEN '\sent' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'SENT') THEN 'sent'
              WHEN '\archive' = ANY(f.attributes) THEN 'archive'
              WHEN '\junk' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'SPAM') THEN 'junk'
              WHEN '\trash' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'TRASH') THEN 'trash'
            END AS role_name
            FROM facai.mail_message_folders l
            JOIN facai.mail_folders f ON (f.workspace_id, f.account_id, f.id) = (l.workspace_id, l.account_id, l.folder_id)
            WHERE (l.workspace_id, l.account_id, l.message_id) = (p.workspace_id, p.account_id, p.message_id)
          ) roles
          WHERE role_name IS NOT NULL
        ), '[]'::jsonb),
        'attachments', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', a.external_id,
            'filename', coalesce(a.filename, ''),
            'contentType', coalesce(a.mime_type, 'application/octet-stream'),
            'byteSize', a.byte_size,
            'isInline', a.is_inline,
            'contentId', a.content_id
          ) ORDER BY a.external_id)
          FROM facai.mail_attachments a
          WHERE a.workspace_id = p.workspace_id AND a.message_id = p.message_id
        ), '[]'::jsonb)
      ) ORDER BY
        CASE WHEN updated_after IS NULL THEN p.scan_ts END DESC NULLS LAST,
        CASE WHEN updated_after IS NULL THEN p.message_id END DESC,
        CASE WHEN updated_after IS NOT NULL THEN p.scan_ts END ASC NULLS LAST,
        CASE WHEN updated_after IS NOT NULL THEN p.message_id END ASC
      )
      FROM page p
    ), '[]'::jsonb)
  ) END
$fn$;

-- =====================================================================
-- 7. H4: Full-scan verified permanent-deletion reconciliation
-- =====================================================================
CREATE OR REPLACE FUNCTION facai.gmail_mark_unseen_deleted(
  ws uuid,
  acct uuid,
  scan_started timestamptz,
  observed timestamptz
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  affected integer;
BEGIN
  UPDATE facai.mail_messages
  SET deleted_at = observed,
      provider_observed_at = greatest(provider_observed_at, observed)
  WHERE workspace_id = ws
    AND account_id = acct
    AND deleted_at IS NULL
    AND archive_seen_at < scan_started;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_mark_unseen_deleted(uuid, uuid, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_mark_unseen_deleted(uuid, uuid, timestamptz, timestamptz)
  TO getrich_mail_app, getrich_mail_sync;
