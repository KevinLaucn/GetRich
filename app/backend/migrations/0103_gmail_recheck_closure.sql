-- Gmail 0102 recheck closure:
-- 1. N-S2: Isolate ambiguous DSNs instead of attributing to multiple or arbitrary send jobs.
-- 2. S08/A4/A1: Strip rawMimeB64 & clear watch state on disconnect/rebind; isolate unknown legacy sub on rebind.
-- 3. H4/H6/H7: Track seen IDs per scan_generation so temporary 503s never get deleted as missing;
--              add lease+atomic bad-message resolution to message deletion.
-- 4. N-UI2: Keep mail_folders & mail_message_folders synchronized inside patch_gmail_message_labels.

-- =====================================================================
-- 1. N-S2: Strict Unique Bounce Attribution (Exclude Ambiguous)
-- =====================================================================
CREATE OR REPLACE FUNCTION facai.recent_mail_outbox_bounces(
  app_id text,
  region text,
  grant_ref text,
  owner_ref text
)
RETURNS TABLE (job_id uuid, smtp_code smallint, reported_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT DISTINCT ON (j.id) j.id, f.smtp_code, f.reported_at
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_delivery_failures f USING (workspace_id, account_id)
  JOIN facai.background_jobs j ON j.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND j.queue = 'mail_send'
    AND j.job_type = 'mail.send'
    AND j.status = 'succeeded'
    AND (j.payload->>'app_id', j.payload->>'region', j.payload->>'account_id') = (app_id, region, grant_ref)
    AND f.failure_kind <> 'ambiguous'
    AND (
      j.payload->>'provider_message_id' = f.provider_message_id
      OR (
        j.payload->>'provider_message_id' IS NULL
        AND f.original_rfc_message_id IS NOT NULL
        AND coalesce(nullif(j.payload->>'rfcMessageId', ''), j.payload->>'rfc_message_id') = f.original_rfc_message_id
      )
    )
    AND j.payload ? 'owner_scope'
    AND j.payload->>'owner_scope' = owner_ref
  WHERE f.reported_at >= statement_timestamp() - interval '7 days'
  ORDER BY j.id DESC,
    CASE f.failure_kind WHEN 'permanent' THEN 0 ELSE 1 END,
    f.reported_at DESC
  LIMIT 41
$fn$;
REVOKE ALL ON FUNCTION facai.recent_mail_outbox_bounces(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.recent_mail_outbox_bounces(text, text, text, text) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.get_mail_delivery_failure(
  app_id text,
  region text,
  grant_ref text,
  target_job_id uuid
)
RETURNS TABLE (smtp_code smallint, reported_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT f.smtp_code, f.reported_at
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_delivery_failures f USING (workspace_id, account_id)
  JOIN facai.background_jobs j ON j.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND j.id = target_job_id
    AND j.queue = 'mail_send'
    AND j.job_type = 'mail.send'
    AND j.status = 'succeeded'
    AND (j.payload->>'app_id', j.payload->>'region', j.payload->>'account_id') = (app_id, region, grant_ref)
    AND f.failure_kind <> 'ambiguous'
    AND (
      j.payload->>'provider_message_id' = f.provider_message_id
      OR (
        j.payload->>'provider_message_id' IS NULL
        AND f.original_rfc_message_id IS NOT NULL
        AND coalesce(nullif(j.payload->>'rfcMessageId', ''), j.payload->>'rfc_message_id') = f.original_rfc_message_id
      )
    )
  ORDER BY
    CASE f.failure_kind WHEN 'permanent' THEN 0 ELSE 1 END,
    f.reported_at DESC
  LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION facai.get_mail_delivery_failure(text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.get_mail_delivery_failure(text, text, text, uuid) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.record_gmail_delivery_failure(
  app_id text,
  region text,
  grant_ref text,
  orig_rfc_msg_id text,
  dsn_msg_id text,
  digest text,
  code smallint,
  kind text,
  action_val text,
  status_val text,
  recipient_val text,
  reported timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_ws uuid;
  v_acct uuid;
  v_provider_msg_id text;
  v_match_count integer;
  v_recip_key text;
BEGIN
  IF orig_rfc_msg_id IS NULL OR length(btrim(orig_rfc_msg_id)) = 0 THEN
    RETURN false;
  END IF;

  SELECT workspace_id, account_id
  INTO v_ws, v_acct
  FROM facai.local_tracking_account(app_id, region, grant_ref)
  LIMIT 1;
  IF v_ws IS NULL OR v_acct IS NULL THEN
    RETURN false;
  END IF;

  SELECT count(*),
         max(coalesce(
           nullif(payload->>'provider_message_id', ''),
           nullif(payload->>'gmailMessageId', ''),
           nullif(payload->>'rfcMessageId', ''),
           payload->>'rfc_message_id'
         ))
  INTO v_match_count, v_provider_msg_id
  FROM facai.background_jobs
  WHERE workspace_id = '00000000-0000-0000-0000-000000000001'
    AND queue = 'mail_send'
    AND job_type = 'mail.send'
    AND status = 'succeeded'
    AND payload->>'app_id' = app_id
    AND payload->>'region' = region
    AND payload->>'account_id' = grant_ref
    AND coalesce(nullif(payload->>'rfcMessageId', ''), payload->>'rfc_message_id') = orig_rfc_msg_id;

  IF v_match_count <> 1 OR v_provider_msg_id IS NULL THEN
    -- Unmatched (early) or ambiguous (>1 match): quarantine in pending table, NEVER assign to an arbitrary send job.
    INSERT INTO facai.mail_pending_dsn_events (
      workspace_id, account_id, original_rfc_message_id, dsn_gmail_message_id,
      event_digest, smtp_code, failure_kind, action, dsn_status, final_recipient, reported_at
    )
    VALUES (
      v_ws, v_acct, orig_rfc_msg_id, dsn_msg_id,
      digest, code, CASE WHEN v_match_count > 1 THEN 'ambiguous' ELSE kind END,
      action_val, status_val, recipient_val, coalesce(reported, statement_timestamp())
    )
    ON CONFLICT (workspace_id, account_id, event_digest) DO NOTHING;
    RETURN v_match_count = 0;
  END IF;

  v_recip_key := lower(btrim(coalesce(recipient_val, '')));

  INSERT INTO facai.mail_delivery_failures (
    workspace_id, account_id, provider_message_id, recipient_key, event_digest,
    smtp_code, failure_kind, action, dsn_status, final_recipient,
    original_rfc_message_id, dsn_gmail_message_id, reported_at
  )
  VALUES (
    v_ws, v_acct, v_provider_msg_id, v_recip_key, digest,
    code, kind, action_val, status_val, recipient_val,
    orig_rfc_msg_id, dsn_msg_id, coalesce(reported, statement_timestamp())
  )
  ON CONFLICT (workspace_id, account_id, provider_message_id, recipient_key) DO UPDATE
  SET
    smtp_code = CASE
      WHEN facai.mail_delivery_failures.failure_kind = 'permanent' AND EXCLUDED.failure_kind <> 'permanent'
        THEN facai.mail_delivery_failures.smtp_code
      ELSE EXCLUDED.smtp_code
    END,
    failure_kind = CASE
      WHEN facai.mail_delivery_failures.failure_kind = 'permanent' AND EXCLUDED.failure_kind <> 'permanent'
        THEN facai.mail_delivery_failures.failure_kind
      ELSE EXCLUDED.failure_kind
    END,
    action = coalesce(EXCLUDED.action, facai.mail_delivery_failures.action),
    dsn_status = coalesce(EXCLUDED.dsn_status, facai.mail_delivery_failures.dsn_status),
    final_recipient = coalesce(EXCLUDED.final_recipient, facai.mail_delivery_failures.final_recipient),
    dsn_gmail_message_id = coalesce(EXCLUDED.dsn_gmail_message_id, facai.mail_delivery_failures.dsn_gmail_message_id),
    reported_at = GREATEST(facai.mail_delivery_failures.reported_at, EXCLUDED.reported_at);

  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.record_gmail_delivery_failure(text, text, text, text, text, text, smallint, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.record_gmail_delivery_failure(text, text, text, text, text, text, smallint, text, text, text, text, timestamptz)
  TO getrich_mail_sync, getrich_mail_app;

-- =====================================================================
-- 2. S08 + A4 + A1: Strip MIME on Disconnect/Rebind, Clear Watch, Isolate Unknown Legacy Sub
-- =====================================================================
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

  UPDATE facai.mail_accounts
  SET disconnected_at = clock_timestamp(),
      auth_status = 'disconnected',
      reauth_reason = 'user_disconnected',
      auth_generation = auth_generation + 1
  WHERE workspace_id = ws AND id = acct;

  DELETE FROM facai.gmail_oauth_credentials
  WHERE workspace_id = ws AND account_id = acct;

  -- A4: Clear watch state on disconnect so rebind triggers fresh watch immediately.
  UPDATE facai.gmail_mailbox_sync
  SET watch_expiration = NULL,
      watch_topic = NULL,
      watch_client_id = NULL,
      watch_generation = watch_generation + 1,
      updated_at = clock_timestamp()
  WHERE workspace_id = ws AND account_id = acct;

  -- S08: Strip sensitive rawMimeB64 and release locks when freezing queued jobs on disconnect.
  UPDATE facai.background_jobs
  SET status = 'blocked',
      payload = payload - 'rawMimeB64' - 'payload' - 'archive_snapshot',
      lease_token = NULL,
      lease_until = NULL,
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
  effective_grant text := account_grant;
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
      UPDATE facai.mail_accounts
      SET grant_id = 'disconnected:' || existing_rec.id::text || ':' || account_grant,
          auth_generation = existing_rec.auth_generation + 1
      WHERE facai.mail_accounts.workspace_id = ws
        AND facai.mail_accounts.id = existing_rec.id;

      UPDATE facai.background_jobs
      SET status = 'blocked',
          payload = payload - 'rawMimeB64' - 'payload' - 'archive_snapshot',
          lease_token = NULL,
          lease_until = NULL,
          next_run_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE facai.background_jobs.workspace_id = '00000000-0000-0000-0000-000000000001'
        AND queue = 'mail_send'
        AND job_type IN ('mail.send', 'mail.send_followup')
        AND status IN ('pending', 'running')
        AND payload->>'account_id' = account_grant;

      did_reset := true;
      effective_grant := account_grant || '#' || left(md5(clean_sub), 12);
    ELSIF existing_rec.disconnected_at IS NOT NULL
      AND (existing_rec.google_sub IS NULL OR btrim(existing_rec.google_sub) = '')
    THEN
      -- A1: Legacy disconnected account with unknown google_sub must NEVER be blindly reused.
      UPDATE facai.mail_accounts
      SET grant_id = 'disconnected:' || existing_rec.id::text || ':' || account_grant,
          auth_generation = existing_rec.auth_generation + 1
      WHERE facai.mail_accounts.workspace_id = ws
        AND facai.mail_accounts.id = existing_rec.id;

      UPDATE facai.background_jobs
      SET status = 'blocked',
          payload = payload - 'rawMimeB64' - 'payload' - 'archive_snapshot',
          lease_token = NULL,
          lease_until = NULL,
          next_run_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE facai.background_jobs.workspace_id = '00000000-0000-0000-0000-000000000001'
        AND queue = 'mail_send'
        AND job_type IN ('mail.send', 'mail.send_followup')
        AND status IN ('pending', 'running')
        AND payload->>'account_id' = account_grant;

      did_reset := true;
      effective_grant := account_grant || '#' || left(md5(clean_sub), 12);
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
      (ws, clean_email, 'google', 'gmail', effective_grant, 'workspace',
       app_client_id, 'google', 'active', NULL, NULL, clean_sub, 1)
    ON CONFLICT (workspace_id, connector, grant_id) DO UPDATE SET
      address = EXCLUDED.address,
      provider_application_id = EXCLUDED.provider_application_id,
      provider_region = 'google',
      auth_status = 'active',
      reauth_reason = NULL,
      disconnected_at = NULL,
      auth_generation = a.auth_generation + 1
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

-- =====================================================================
-- 3. H4/H6/H7: Seen-ID Tracking per Scan Generation & Atomic 404 Delete+Resolve
-- =====================================================================
CREATE TABLE IF NOT EXISTS facai.gmail_scan_seen_ids (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  scan_generation bigint NOT NULL,
  external_message_id text NOT NULL,
  PRIMARY KEY (workspace_id, account_id, scan_generation, external_message_id),
  FOREIGN KEY (workspace_id, account_id)
    REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);
REVOKE ALL ON FUNCTION facai.gmail_mark_unseen_deleted(uuid, uuid, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON facai.gmail_scan_seen_ids FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.gmail_record_scan_seen(
  ws uuid,
  acct uuid,
  scan_gen bigint,
  ext_ids text[]
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  INSERT INTO facai.gmail_scan_seen_ids (workspace_id, account_id, scan_generation, external_message_id)
  SELECT ws, acct, scan_gen, x
  FROM unnest(coalesce(ext_ids, '{}'::text[])) x
  WHERE length(btrim(x)) > 0
  ON CONFLICT DO NOTHING
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_record_scan_seen(uuid, uuid, bigint, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_record_scan_seen(uuid, uuid, bigint, text[])
  TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.gmail_mark_unseen_deleted_by_scan(
  ws uuid,
  acct uuid,
  scan_gen bigint,
  observed timestamptz
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  affected integer;
BEGIN
  UPDATE facai.mail_messages m
  SET deleted_at = observed,
      provider_observed_at = greatest(m.provider_observed_at, observed)
  WHERE m.workspace_id = ws
    AND m.account_id = acct
    AND m.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM facai.gmail_scan_seen_ids s
      WHERE s.workspace_id = ws
        AND s.account_id = acct
        AND s.scan_generation = scan_gen
        AND s.external_message_id = m.external_id
    );
  GET DIAGNOSTICS affected = ROW_COUNT;

  DELETE FROM facai.gmail_scan_seen_ids
  WHERE workspace_id = ws AND account_id = acct AND scan_generation <= scan_gen;

  RETURN affected;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_mark_unseen_deleted_by_scan(uuid, uuid, bigint, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_mark_unseen_deleted_by_scan(uuid, uuid, bigint, timestamptz)
  TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.gmail_mark_message_deleted_with_lease(
  ws uuid,
  acct uuid,
  ext_id text,
  observed timestamptz,
  expected_lease uuid DEFAULT NULL,
  resolve_bad boolean DEFAULT false,
  delete_history_id numeric DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE current_history_id numeric(20, 0); tombstone_at timestamptz;
BEGIN
  IF expected_lease IS NOT NULL THEN
    PERFORM 1 FROM facai.gmail_mailbox_sync s
    WHERE s.workspace_id = ws AND s.account_id = acct
      AND s.sync_lease_token = expected_lease
      AND s.sync_lease_until > clock_timestamp()
    FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'stale_sync_lease'; END IF;
    IF delete_history_id IS NULL THEN RAISE EXCEPTION 'missing_gmail_delete_history_id'; END IF;
  END IF;

  SELECT m.gmail_history_id INTO current_history_id
  FROM facai.mail_messages m
  WHERE m.workspace_id = ws AND m.account_id = acct AND m.external_id = ext_id
  FOR UPDATE;
  IF FOUND AND current_history_id IS NOT NULL
      AND (delete_history_id IS NULL OR current_history_id > delete_history_id) THEN
    -- A newer confirmed live/deleted state wins over an older replay.
    RETURN;
  END IF;

  tombstone_at := clock_timestamp();
  UPDATE facai.mail_messages
  SET deleted_at = coalesce(deleted_at, tombstone_at),
      provider_observed_at = greatest(provider_observed_at, tombstone_at),
      gmail_history_id = greatest(gmail_history_id, delete_history_id)
  WHERE workspace_id = ws AND account_id = acct AND external_id = ext_id;

  IF expected_lease IS NOT NULL AND resolve_bad AND delete_history_id IS NOT NULL THEN
    UPDATE facai.gmail_bad_messages
    SET resolved_at = tombstone_at
    WHERE workspace_id = ws AND account_id = acct AND external_message_id = ext_id
      AND resolved_at IS NULL AND last_failed_at <= observed;
  END IF;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_mark_message_deleted_with_lease(uuid, uuid, text, timestamptz, uuid, boolean, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_mark_message_deleted_with_lease(uuid, uuid, text, timestamptz, uuid, boolean, numeric)
  TO getrich_mail_app, getrich_mail_sync;

-- =====================================================================
-- 4. N-UI2: Sync mail_folders & mail_message_folders in patch_gmail_message_labels
-- =====================================================================
CREATE OR REPLACE FUNCTION facai.patch_gmail_message_labels(
  app_id text,
  region text,
  grant_ref text,
  ext_message_ids text[],
  add_labels text[],
  remove_labels text[]
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_ws uuid;
  v_acct uuid;
BEGIN
  IF coalesce(array_length(ext_message_ids, 1), 0) = 0 THEN
    RETURN;
  END IF;

  SELECT a.workspace_id, a.account_id
  INTO v_ws, v_acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  LIMIT 1;
  IF v_ws IS NULL OR v_acct IS NULL THEN
    RETURN;
  END IF;

  UPDATE facai.mail_messages m
  SET
    gmail_label_ids = coalesce((
      SELECT array_agg(DISTINCT lbl ORDER BY lbl)
      FROM (
        SELECT unnest(coalesce(m.gmail_label_ids, '{}'::text[])) AS lbl
        UNION ALL
        SELECT unnest(coalesce(add_labels, '{}'::text[])) AS lbl
      ) combined
      WHERE NOT (lbl = ANY(coalesce(remove_labels, '{}'::text[])))
    ), '{}'::text[]),
    unread = CASE
      WHEN 'UNREAD' = ANY(coalesce(add_labels, '{}'::text[])) THEN true
      WHEN 'UNREAD' = ANY(coalesce(remove_labels, '{}'::text[])) THEN false
      ELSE m.unread
    END,
    starred = CASE
      WHEN 'STARRED' = ANY(coalesce(add_labels, '{}'::text[])) THEN true
      WHEN 'STARRED' = ANY(coalesce(remove_labels, '{}'::text[])) THEN false
      ELSE m.starred
    END,
    provider_observed_at = statement_timestamp()
  WHERE m.workspace_id = v_ws
    AND m.account_id = v_acct
    AND m.external_id = ANY(ext_message_ids)
    AND m.deleted_at IS NULL;

  INSERT INTO facai.mail_folders (workspace_id, account_id, external_id, name, attributes)
  SELECT v_ws, v_acct, f, f,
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
  FROM unnest(coalesce(add_labels, '{}'::text[])) f
  WHERE length(f) BETWEEN 1 AND 1024
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    attributes = CASE
      WHEN facai.mail_folders.attributes = '{}'::text[] THEN excluded.attributes
      ELSE facai.mail_folders.attributes
    END;

  DELETE FROM facai.mail_message_folders mf
  USING facai.mail_messages m, facai.mail_folders f
  WHERE mf.workspace_id = v_ws
    AND mf.account_id = v_acct
    AND m.workspace_id = v_ws
    AND m.account_id = v_acct
    AND m.external_id = ANY(ext_message_ids)
    AND m.deleted_at IS NULL
    AND mf.message_id = m.id
    AND f.workspace_id = v_ws
    AND f.account_id = v_acct
    AND f.id = mf.folder_id
    AND f.external_id = ANY(coalesce(remove_labels, '{}'::text[]));

  INSERT INTO facai.mail_message_folders (workspace_id, account_id, message_id, folder_id)
  SELECT v_ws, v_acct, m.id, f.id
  FROM facai.mail_messages m
  JOIN facai.mail_folders f
    ON f.workspace_id = v_ws
   AND f.account_id = v_acct
   AND f.external_id = ANY(coalesce(add_labels, '{}'::text[]))
  WHERE m.workspace_id = v_ws
    AND m.account_id = v_acct
    AND m.external_id = ANY(ext_message_ids)
    AND m.deleted_at IS NULL
  ON CONFLICT DO NOTHING;
END
$fn$;
REVOKE ALL ON FUNCTION facai.patch_gmail_message_labels(text, text, text, text[], text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.patch_gmail_message_labels(text, text, text, text[], text[], text[]) TO getrich_mail_app;
