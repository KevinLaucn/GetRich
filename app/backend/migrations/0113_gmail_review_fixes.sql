-- 0113: Gmail Native code review & production hardening fixes
-- 1. P1-05: Filter unlinked_at IS NULL in facai.resolve_gmail_action_threads
-- 2. P1-06: Acquire advisory lock 114 in facai.patch_gmail_message_labels
-- 3. P1-07: Migrate facai.read_local_mail_health_summary to Gmail native tables
-- 4. Phase 1.4: Drop obsolete Nylas-only functions and table while preserving all mail/CRM data

CREATE OR REPLACE FUNCTION facai.resolve_gmail_action_threads(
  app_id text,
  region text,
  grant_ref text,
  target_ref text,
  target_is_uuid boolean
)
RETURNS TABLE(
  thread_id uuid,
  external_thread_id text,
  message_id uuid,
  external_message_id text,
  folder text,
  unread boolean,
  starred boolean,
  label_ids jsonb
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_ws uuid;
  v_acct uuid;
  v_target_uuid uuid;
  v_conv_id uuid;
  v_thread_id uuid;
BEGIN
  SELECT a.workspace_id, a.account_id
  INTO v_ws, v_acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  LIMIT 1;
  IF v_ws IS NULL OR v_acct IS NULL THEN
    RETURN;
  END IF;

  IF target_is_uuid THEN
    BEGIN
      v_target_uuid := target_ref::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RETURN;
    END;

    SELECT ct.conversation_id, t.id
    INTO v_conv_id, v_thread_id
    FROM facai.mail_threads t
    LEFT JOIN facai.mail_conversation_threads ct
      ON ct.workspace_id = t.workspace_id
     AND ct.account_id = t.account_id
     AND ct.thread_id = t.id
     AND ct.unlinked_at IS NULL
    WHERE t.workspace_id = v_ws
      AND t.account_id = v_acct
      AND t.id = v_target_uuid
    LIMIT 1;

    IF v_thread_id IS NULL THEN
      SELECT c.id
      INTO v_conv_id
      FROM facai.mail_conversations c
      WHERE c.workspace_id = v_ws
        AND c.account_id = v_acct
        AND c.id = v_target_uuid
      LIMIT 1;
    END IF;
  ELSE
    SELECT ct.conversation_id, t.id
    INTO v_conv_id, v_thread_id
    FROM facai.mail_threads t
    LEFT JOIN facai.mail_conversation_threads ct
      ON ct.workspace_id = t.workspace_id
     AND ct.account_id = t.account_id
     AND ct.thread_id = t.id
     AND ct.unlinked_at IS NULL
    WHERE t.workspace_id = v_ws
      AND t.account_id = v_acct
      AND t.external_id = target_ref
    LIMIT 1;
  END IF;

  IF v_conv_id IS NOT NULL THEN
    RETURN QUERY
    SELECT
      t.id,
      t.external_id,
      m.id,
      m.external_id,
      CASE
        WHEN 'DRAFT' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'draft'
        WHEN 'TRASH' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'trash'
        WHEN 'SPAM' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'spam'
        WHEN 'INBOX' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'inbox'
        WHEN 'SENT' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'sent'
        ELSE 'archive'
      END,
      coalesce(m.unread, false),
      coalesce(m.starred, false),
      to_jsonb(coalesce(m.gmail_label_ids, '{}'::text[]))
    FROM facai.mail_conversation_threads ct
    JOIN facai.mail_threads t
      ON t.workspace_id = ct.workspace_id
     AND t.account_id = ct.account_id
     AND t.id = ct.thread_id
    LEFT JOIN facai.mail_messages m
      ON m.workspace_id = t.workspace_id
     AND m.account_id = t.account_id
     AND m.thread_id = t.id
     AND m.deleted_at IS NULL
    WHERE ct.workspace_id = v_ws
      AND ct.account_id = v_acct
      AND ct.conversation_id = v_conv_id
      AND ct.unlinked_at IS NULL
    ORDER BY t.id, m.message_at NULLS LAST, m.id;
  ELSIF v_thread_id IS NOT NULL THEN
    RETURN QUERY
    SELECT
      t.id,
      t.external_id,
      m.id,
      m.external_id,
      CASE
        WHEN 'DRAFT' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'draft'
        WHEN 'TRASH' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'trash'
        WHEN 'SPAM' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'spam'
        WHEN 'INBOX' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'inbox'
        WHEN 'SENT' = ANY(coalesce(m.gmail_label_ids, '{}'::text[])) THEN 'sent'
        ELSE 'archive'
      END,
      coalesce(m.unread, false),
      coalesce(m.starred, false),
      to_jsonb(coalesce(m.gmail_label_ids, '{}'::text[]))
    FROM facai.mail_threads t
    LEFT JOIN facai.mail_messages m
      ON m.workspace_id = t.workspace_id
     AND m.account_id = t.account_id
     AND m.thread_id = t.id
     AND m.deleted_at IS NULL
    WHERE t.workspace_id = v_ws
      AND t.account_id = v_acct
      AND t.id = v_thread_id
    ORDER BY m.message_at NULLS LAST, m.id;
  END IF;
END
$fn$;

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

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_acct::text, 114));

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
    provider_observed_at = greatest(m.provider_observed_at, clock_timestamp())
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

CREATE OR REPLACE FUNCTION facai.read_local_mail_health_summary(
  app_id text,
  region text
)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scoped_accounts AS (
    SELECT a.workspace_id, a.id, a.address, a.provider, a.grant_id, a.disconnected_at, a.auth_status
    FROM facai.mail_accounts a
    JOIN facai.workspaces w ON w.id = a.workspace_id
    WHERE w.slug = 'studio'
      AND a.connector = 'gmail'
      AND a.owner_user_id IS NULL AND a.visibility = 'workspace'
      AND a.provider_application_id = app_id AND a.provider_region = region
    ORDER BY a.address ASC, a.id ASC
  ),
  msg_counts AS (
    SELECT m.account_id, count(*) FILTER (WHERE m.deleted_at IS NULL) AS active_count
    FROM facai.mail_messages m
    JOIN scoped_accounts a ON a.id = m.account_id
    GROUP BY m.account_id
  ),
  sync_rows AS (
    SELECT
      s.account_id,
      s.sync_status,
      s.last_error,
      s.last_history_sync_at,
      s.last_full_sync_at,
      s.watch_expiration
    FROM facai.gmail_mailbox_sync s
    JOIN scoped_accounts a ON a.workspace_id = s.workspace_id AND a.id = s.account_id
  ),
  bad_counts AS (
    SELECT b.account_id, count(*) FILTER (WHERE b.resolved_at IS NULL) AS unresolved_count, max(b.attempts) FILTER (WHERE b.resolved_at IS NULL) AS attempts
    FROM facai.gmail_bad_messages b
    JOIN scoped_accounts a ON a.workspace_id = b.workspace_id AND a.id = b.account_id
    GROUP BY b.account_id
  ),
  account_recovery AS (
    SELECT
      a.id AS account_id,
      a.address,
      a.disconnected_at,
      greatest(sr.last_history_sync_at, sr.last_full_sync_at) AS recovered_at
    FROM scoped_accounts a
    LEFT JOIN sync_rows sr ON sr.account_id = a.id
  ),
  account_json AS (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'accountId', a.grant_id,
      'address', a.address,
      'provider', coalesce(a.provider, 'gmail'),
      'connected', a.disconnected_at IS NULL,
      'disconnectedAt', CASE WHEN a.disconnected_at IS NOT NULL
        THEN to_char(a.disconnected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
      'syncState', CASE
        WHEN a.auth_status <> 'active' THEN a.auth_status
        WHEN coalesce(bc.unresolved_count, 0) > 0 AND coalesce(sr.sync_status, 'idle') = 'idle' THEN 'repair_needed'
        ELSE coalesce(sr.sync_status, 'idle')
      END,
      'syncError', sr.last_error,
      'syncAttempts', coalesce(bc.attempts, 0),
      'localMessageCount', coalesce(mc.active_count, 0),
      'lastSyncedAt', CASE WHEN sr.last_history_sync_at IS NOT NULL
        THEN to_char(sr.last_history_sync_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
      'lastFullAt', CASE WHEN sr.last_full_sync_at IS NOT NULL
        THEN to_char(sr.last_full_sync_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
      'lastRepairAt', NULL,
      'lastCompletedAt', CASE WHEN greatest(sr.last_full_sync_at, sr.last_history_sync_at) IS NOT NULL
        THEN to_char(greatest(sr.last_full_sync_at, sr.last_history_sync_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
      'nextAt', CASE WHEN sr.watch_expiration IS NOT NULL
        THEN to_char(sr.watch_expiration AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
    ) ORDER BY a.address ASC, a.id ASC), '[]'::jsonb) AS items
    FROM scoped_accounts a
    LEFT JOIN msg_counts mc ON mc.account_id = a.id
    LEFT JOIN sync_rows sr ON sr.account_id = a.id
    LEFT JOIN bad_counts bc ON bc.account_id = a.id
  ),
  webhook_stats AS (
    SELECT
      count(*) FILTER (WHERE n.status = 'pending' AND n.attempts = 0) AS pending,
      count(*) FILTER (WHERE n.status IN ('pending', 'processing') AND n.attempts > 0) AS retrying,
      count(*) FILTER (WHERE n.status = 'failed' AND n.received_at >= statement_timestamp() - interval '7 days') AS exhausted_7d,
      count(*) FILTER (WHERE n.last_error IS NOT NULL AND n.received_at >= statement_timestamp() - interval '7 days') AS errors_7d,
      count(*) FILTER (
        WHERE n.status = 'failed'
          AND n.last_error IS NOT NULL
          AND n.received_at >= statement_timestamp() - interval '7 days'
          AND (ar.recovered_at IS NULL OR ar.recovered_at < coalesce(n.processed_at, n.received_at))
      ) AS unresolved_errors,
      max(n.received_at) AS latest_received_at,
      max(n.processed_at) AS latest_finished_at
    FROM facai.gmail_pubsub_notifications n
    JOIN account_recovery ar ON ar.account_id = n.account_id AND ar.disconnected_at IS NULL
  ),
  recent_webhook_failures AS (
    SELECT coalesce(jsonb_agg(item), '[]'::jsonb) AS items
    FROM (
      SELECT jsonb_build_object(
        'address', ar.address,
        'errorCode', n.last_error,
        'attempts', n.attempts,
        'status', CASE
          WHEN n.status = 'pending' AND n.attempts > 0 THEN 'retrying'
          WHEN n.status IN ('pending', 'processing') THEN 'pending'
          ELSE 'exhausted'
        END,
        'lastAttemptAt', to_char(
          coalesce(n.processed_at, n.available_at, n.received_at) AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        ),
        'reconciled', (
          n.status = 'failed'
          AND ar.recovered_at IS NOT NULL
          AND ar.recovered_at >= coalesce(n.processed_at, n.received_at)
        )
      ) AS item
      FROM facai.gmail_pubsub_notifications n
      JOIN account_recovery ar ON ar.account_id = n.account_id AND ar.disconnected_at IS NULL
      WHERE n.last_error IS NOT NULL
        AND n.received_at >= statement_timestamp() - interval '7 days'
      ORDER BY coalesce(n.processed_at, n.available_at, n.received_at) DESC, n.id DESC
      LIMIT 10
    ) latest
  ),
  send_stats AS (
    SELECT
      count(*) FILTER (WHERE j.status = 'succeeded' AND j.updated_at >= statement_timestamp() - interval '7 days') AS succeeded_7d,
      count(*) FILTER (WHERE j.status = 'blocked') AS unconfirmed,
      count(*) FILTER (WHERE j.status = 'failed' AND j.updated_at >= statement_timestamp() - interval '7 days') AS failed_7d
    FROM facai.background_jobs j
    WHERE j.queue = 'mail_send'
      AND j.job_type = 'mail.send'
      AND coalesce(j.payload->>'not_admitted', 'false') <> 'true'
      AND j.payload->>'app_id' = app_id
      AND j.payload->>'region' = region
  )
  SELECT jsonb_build_object(
    'accounts', (SELECT items FROM account_json),
    'webhookPending', coalesce((SELECT pending FROM webhook_stats), 0),
    'webhookRetrying', coalesce((SELECT retrying FROM webhook_stats), 0),
    'webhookExhausted7d', coalesce((SELECT exhausted_7d FROM webhook_stats), 0),
    'webhookErrors7d', coalesce((SELECT errors_7d FROM webhook_stats), 0),
    'webhookUnresolvedErrors', coalesce((SELECT unresolved_errors FROM webhook_stats), 0),
    'webhookRecentFailures', (SELECT items FROM recent_webhook_failures),
    'latestWebhookReceivedAt', (SELECT CASE WHEN latest_received_at IS NOT NULL
      THEN to_char(latest_received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END FROM webhook_stats),
    'latestWebhookFinishedAt', (SELECT CASE WHEN latest_finished_at IS NOT NULL
      THEN to_char(latest_finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END FROM webhook_stats),
    'sendSucceeded7d', (SELECT succeeded_7d FROM send_stats),
    'sendUnconfirmed', (SELECT unconfirmed FROM send_stats),
    'sendFailed7d', (SELECT failed_7d FROM send_stats)
  );
$fn$;

DROP FUNCTION IF EXISTS facai.gmail_legacy_accounts_status();


-- Fence full snapshots against concurrent confirmed local actions.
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

  SELECT m.id, m.gmail_history_id, m.deleted_at, m.provider_observed_at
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

    -- A fetch begun before a local provider-confirmed modification cannot
    -- replace its labels using a same/unknown history ID; force a new fetch
    -- before checkpoint advancement. A newer provider history ID also cannot
    -- prove it includes a local action whose history ID has not been recorded.
    IF repair_before IS NOT NULL AND existing_msg.provider_observed_at > repair_before
      AND existing_msg.deleted_at IS NULL THEN
      RAISE EXCEPTION 'stale_gmail_observation' USING ERRCODE = '40001';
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


CREATE OR REPLACE FUNCTION facai.list_local_mail_inbox(
  app_id text, region text, grant_ref text, before_at timestamptz, before_id uuid
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, lower(n.provider) IN ('google', 'gmail') AS is_gmail
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id,n.id) = (a.workspace_id,a.account_id)
    LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
    WHERE (gs.last_full_sync_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM facai.mail_messages m
        WHERE (m.workspace_id,m.account_id) = (a.workspace_id,a.account_id) AND m.deleted_at IS NULL
      ))
  ),
  folders AS MATERIALIZED (
    SELECT f.workspace_id, f.account_id, f.id FROM scope s
    JOIN facai.mail_folders f USING (workspace_id,account_id)
    WHERE '\inbox' = ANY(f.attributes) OR (s.is_gmail AND f.external_id = 'INBOX')
  ),
  excluded_folders AS MATERIALIZED (
    SELECT f.workspace_id, f.account_id, f.id FROM scope s
    JOIN facai.mail_folders f USING (workspace_id,account_id)
    WHERE '\junk' = ANY(f.attributes) OR '\trash' = ANY(f.attributes)
       OR (s.is_gmail AND f.external_id IN ('SPAM','TRASH'))
  ),
  inbox_keys AS (
    SELECT m.workspace_id, m.account_id, coalesce(ct.conversation_id,m.thread_id) AS logical_id,
           ct.conversation_id, m.message_at, m.unread
    FROM facai.mail_messages m
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id,ct.account_id,ct.thread_id) = (m.workspace_id,m.account_id,m.thread_id)
      AND ct.unlinked_at IS NULL
    WHERE m.deleted_at IS NULL AND EXISTS (
      SELECT 1 FROM folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    ) AND NOT EXISTS (
      SELECT 1 FROM excluded_folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    )
  ),
  page AS MATERIALIZED (
    SELECT workspace_id,account_id,logical_id,max(conversation_id::text)::uuid AS conversation_id,
           max(coalesce(message_at,'epoch'::timestamptz)) AS sort_at,bool_or(unread) AS unread
    FROM inbox_keys
    GROUP BY workspace_id,account_id,logical_id
    HAVING before_id IS NULL OR (max(coalesce(message_at,'epoch'::timestamptz)),logical_id) < (before_at,before_id)
    ORDER BY sort_at DESC,logical_id DESC
    LIMIT 51
  ),
  page_threads AS MATERIALIZED (
    SELECT p.workspace_id,p.account_id,p.logical_id,coalesce(ct.thread_id,p.logical_id) AS thread_id
    FROM page p
    LEFT JOIN facai.mail_conversation_threads ct
      ON p.conversation_id IS NOT NULL
      AND (ct.workspace_id,ct.account_id,ct.conversation_id) = (p.workspace_id,p.account_id,p.conversation_id)
      AND ct.unlinked_at IS NULL
  ),
  page_messages AS MATERIALIZED (
    SELECT pt.logical_id,m.workspace_id,m.account_id,m.id,m.thread_id,m.message_at,
           m.sender,m.recipients,m.subject,m.snippet,m.starred,EXISTS (
      SELECT 1 FROM folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    ) AS in_view
    FROM page_threads pt JOIN facai.mail_messages m USING (workspace_id,account_id,thread_id)
    WHERE m.deleted_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM excluded_folders f JOIN facai.mail_message_folders l
        ON (l.workspace_id,l.account_id,l.folder_id) = (f.workspace_id,f.account_id,f.id)
      WHERE (l.workspace_id,l.account_id,l.message_id) = (m.workspace_id,m.account_id,m.id)
    )
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM scope) THEN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'localId',p.logical_id,'conversationId',p.conversation_id,
      'isMerged',(p.conversation_id IS NOT NULL AND a.provider_thread_count > 1),
      'providerThreadCount',a.provider_thread_count,'customSubject',conv.custom_subject,
      'providerId',t.external_id,'sortAt',p.sort_at,'subject',coalesce(conv.custom_subject,m.subject,t.subject),
      'snippet',m.snippet,'date',extract(epoch FROM m.message_at)::bigint,
      'participantLists',jsonb_build_array(m.sender,m.recipients->'to',m.recipients->'cc'),
      'count',a.count,'unread',coalesce(p.unread,false),'starred',coalesce(a.starred,false),
      'hasAttachments',EXISTS (
        SELECT 1 FROM page_messages pm JOIN facai.mail_attachments x
          ON (x.workspace_id,x.message_id) = (pm.workspace_id,pm.id)
        WHERE pm.logical_id = p.logical_id
          AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id)
      )
    ) ORDER BY p.sort_at DESC,p.logical_id DESC)
    FROM page p
    CROSS JOIN LATERAL (
      SELECT count(*) AS count,count(DISTINCT pm.thread_id) AS provider_thread_count,bool_or(pm.starred) AS starred
      FROM page_messages pm WHERE pm.logical_id = p.logical_id
    ) a
    CROSS JOIN LATERAL (
      SELECT pm.workspace_id,pm.account_id,pm.thread_id,pm.message_at,pm.sender,pm.recipients,pm.subject,pm.snippet
      FROM page_messages pm WHERE pm.logical_id = p.logical_id AND pm.in_view
      ORDER BY pm.message_at DESC NULLS LAST,pm.id DESC LIMIT 1
    ) m
    JOIN facai.mail_threads t ON (t.workspace_id,t.account_id,t.id) = (m.workspace_id,m.account_id,m.thread_id)
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id,conv.account_id,conv.id) = (m.workspace_id,m.account_id,p.conversation_id)
  ),'[]'::jsonb) END;
$fn$;


CREATE OR REPLACE FUNCTION facai.local_mail_inbox_conversation_total(app_id text, region text, grant_ref text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT (
    SELECT count(DISTINCT coalesce(c.conversation_id,m.thread_id)) FROM facai.mail_messages m
    LEFT JOIN facai.mail_conversation_threads c
      ON (c.workspace_id,c.account_id,c.thread_id)=(m.workspace_id,m.account_id,m.thread_id)
      AND c.unlinked_at IS NULL
    WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id)
      AND m.deleted_at IS NULL
      AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
      )
      AND NOT EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND (f.attributes && ARRAY[E'\\junk',E'\\trash']
            OR (lower(n.provider) IN ('google','gmail') AND f.external_id IN ('SPAM','TRASH')))
      )
  )
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
  LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
  WHERE (gs.last_full_sync_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
    ))
$fn$;


CREATE OR REPLACE FUNCTION facai.list_local_mail_conversations(
  app_id text,
  region text,
  grant_ref text,
  tab text,
  search_text text,
  before_at timestamptz,
  before_id uuid
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_term text := nullif(btrim(coalesce(search_text, '')), '');
  v_result jsonb;
BEGIN
  IF v_term IS NULL AND tab IN ('all', 'inbox', 'unread', 'starred', 'sent', 'junk', 'trash') THEN
    WITH scope AS MATERIALIZED (
      SELECT a.workspace_id, a.account_id, n.provider,
             lower(n.provider) IN ('google', 'gmail') AS is_gmail
      FROM facai.local_tracking_account(app_id, region, grant_ref) a
      JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
      LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
      WHERE (
        gs.last_full_sync_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )
      )
    ),
    label AS (
      SELECT CASE WHEN tab = 'unread' THEN 'inbox' ELSE tab END AS role
    ),
    folders AS MATERIALIZED (
      SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
      CROSS JOIN label
      WHERE ('\' || label.role) = ANY(f.attributes)
        OR (s.is_gmail AND f.external_id = CASE label.role
          WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
    ),
    excluded_folders AS MATERIALIZED (
      SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
      WHERE tab NOT IN ('junk', 'trash')
        AND (
          '\junk' = ANY(f.attributes) OR '\trash' = ANY(f.attributes)
          OR (s.is_gmail AND f.external_id IN ('SPAM', 'TRASH'))
        )
    ),
    ready AS MATERIALIZED (
      SELECT * FROM scope WHERE tab IN ('all', 'starred') OR is_gmail OR EXISTS (SELECT 1 FROM folders)
    ),
    scoped_keys AS (
      SELECT
        m.workspace_id,
        m.account_id,
        m.id,
        m.thread_id,
        coalesce(ct.conversation_id, m.thread_id) AS logical_id,
        ct.conversation_id,
        m.message_at,
        m.unread,
        m.starred,
        (
          tab IN ('all', 'starred')
          OR EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        ) AS in_view
      FROM ready r
      JOIN facai.mail_messages m USING (workspace_id, account_id)
      LEFT JOIN facai.mail_conversation_threads ct
        ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
        AND ct.unlinked_at IS NULL
      WHERE m.deleted_at IS NULL
        AND (
          tab IN ('junk', 'trash')
          OR NOT EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN excluded_folders ef ON ef.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        )
    ),
    filtered_keys AS (
      SELECT * FROM scoped_keys
      WHERE tab NOT IN ('junk', 'trash') OR in_view
    ),
    grouped AS (
      SELECT
        workspace_id,
        account_id,
        logical_id,
        max(conversation_id::text)::uuid AS conversation_id,
        max(coalesce(message_at, 'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
        count(*) AS count,
        count(DISTINCT thread_id) AS provider_thread_count,
        bool_or(unread) FILTER (WHERE in_view) AS unread,
        bool_or(starred) AS starred
      FROM filtered_keys
      GROUP BY workspace_id, account_id, logical_id
      HAVING bool_or(in_view)
        AND (tab <> 'starred' OR bool_or(starred))
        AND (tab <> 'unread' OR bool_or(unread) FILTER (WHERE in_view))
    ),
    page AS MATERIALIZED (
      SELECT * FROM grouped
      WHERE before_id IS NULL OR (sort_at, logical_id) < (before_at, before_id)
      ORDER BY sort_at DESC, logical_id DESC
      LIMIT 51
    ),
    page_threads AS MATERIALIZED (
      SELECT
        p.workspace_id,
        p.account_id,
        p.logical_id,
        coalesce(ct.thread_id, p.logical_id) AS thread_id
      FROM page p
      LEFT JOIN facai.mail_conversation_threads ct
        ON p.conversation_id IS NOT NULL
        AND (ct.workspace_id, ct.account_id, ct.conversation_id) = (p.workspace_id, p.account_id, p.conversation_id)
        AND ct.unlinked_at IS NULL
    ),
    page_messages AS MATERIALIZED (
      SELECT
        pt.logical_id,
        m.workspace_id,
        m.account_id,
        m.id,
        m.thread_id,
        m.message_at,
        (
          tab IN ('all', 'starred')
          OR EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        ) AS in_view
      FROM page_threads pt
      CROSS JOIN LATERAL (
        SELECT src.workspace_id, src.account_id, src.id, src.thread_id, src.message_at
        FROM facai.mail_messages src
        WHERE (src.workspace_id, src.account_id, src.thread_id) =
          (pt.workspace_id, pt.account_id, pt.thread_id) AND src.deleted_at IS NULL
        OFFSET 0
      ) m
      WHERE (
          tab IN ('junk', 'trash')
          OR NOT EXISTS (
            SELECT 1 FROM facai.mail_message_folders l JOIN excluded_folders ef ON ef.id = l.folder_id
            WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          )
        )
    ),
    page_latest AS MATERIALIZED (
      SELECT DISTINCT ON (workspace_id, account_id, logical_id) workspace_id, account_id, logical_id, id
      FROM page_messages WHERE in_view
      ORDER BY workspace_id, account_id, logical_id, message_at DESC NULLS LAST, id DESC
    ),
    page_attachment_flags AS MATERIALIZED (
      SELECT DISTINCT pm.workspace_id, pm.account_id, pm.logical_id
      FROM page_messages pm
      CROSS JOIN LATERAL (
        SELECT 1 FROM facai.mail_attachments x
        WHERE (x.workspace_id, x.message_id) = (pm.workspace_id, pm.id)
          AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id)
        LIMIT 1
      ) present
      WHERE tab NOT IN ('junk', 'trash') OR pm.in_view
    )
    SELECT CASE WHEN EXISTS (SELECT 1 FROM ready) THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'localId', p.logical_id,
        'conversationId', p.conversation_id,
        'isMerged', (p.conversation_id IS NOT NULL AND p.provider_thread_count > 1),
        'providerThreadCount', p.provider_thread_count,
        'customSubject', conv.custom_subject,
        'providerId', t.external_id,
        'sortAt', p.sort_at,
        'subject', coalesce(conv.custom_subject, m.subject, t.subject),
        'snippet', m.snippet,
        'date', extract(epoch FROM m.message_at)::bigint,
        'participantLists', jsonb_build_array(m.sender, m.recipients->'to', m.recipients->'cc'),
        'count', p.count,
        'unread', coalesce(p.unread, false),
        'starred', coalesce(p.starred, false),
        'hasAttachments', flags.logical_id IS NOT NULL
      ) ORDER BY p.sort_at DESC, p.logical_id DESC)
      FROM page p
      JOIN page_latest latest USING (workspace_id, account_id, logical_id)
      JOIN facai.mail_messages m
        ON (m.workspace_id, m.account_id, m.id) = (latest.workspace_id, latest.account_id, latest.id)
      LEFT JOIN page_attachment_flags flags
        ON (flags.workspace_id, flags.account_id, flags.logical_id) = (p.workspace_id, p.account_id, p.logical_id)
      JOIN facai.mail_threads t
        ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
      LEFT JOIN facai.mail_conversations conv
        ON (conv.workspace_id, conv.account_id, conv.id) = (m.workspace_id, m.account_id, p.conversation_id)
    ), '[]'::jsonb) END INTO v_result;
    RETURN v_result;
  END IF;

  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, n.provider,
           lower(n.provider) IN ('google', 'gmail') AS is_gmail
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.gmail_mailbox_sync gs ON (gs.workspace_id,gs.account_id)=(a.workspace_id,a.account_id)
    WHERE (
      (tab IN ('important', 'other') AND lower(n.provider) IN ('google', 'gmail')
        AND (gs.account_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )))
      OR (tab IN ('inbox', 'unread', 'starred', 'sent', 'all', 'archive', 'junk', 'trash')
        AND (gs.last_full_sync_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )))
    )
  ),
  label AS (
    SELECT CASE WHEN tab IN ('important', 'other', 'unread') THEN 'inbox' ELSE tab END AS role
  ),
  folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    CROSS JOIN label
    WHERE ('\' || label.role) = ANY(f.attributes)
      OR (s.is_gmail AND f.external_id = CASE label.role
        WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
  ),
  excluded_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab NOT IN ('junk', 'trash')
      AND (
        '\junk' = ANY(f.attributes) OR '\trash' = ANY(f.attributes)
        OR (s.is_gmail AND f.external_id IN ('SPAM', 'TRASH'))
      )
  ),
  inbox_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE (tab IN ('important', 'other') OR (tab = 'archive' AND s.is_gmail))
      AND ('\inbox' = ANY(f.attributes) OR (s.is_gmail AND f.external_id = 'INBOX'))
  ),
  important_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab IN ('important', 'other') AND s.is_gmail AND f.external_id = 'IMPORTANT'
  ),
  gmail_archive_exclusions AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab = 'archive' AND s.is_gmail
      AND f.external_id IN ('INBOX', 'SENT', 'DRAFT', 'DRAFTS', 'SPAM', 'TRASH')
  ),
  ready AS MATERIALIZED (
    SELECT * FROM scope WHERE tab IN ('important', 'other', 'all', 'starred')
      OR (tab = 'archive' AND is_gmail)
      OR is_gmail OR EXISTS (SELECT 1 FROM folders)
  ),
  scoped_keys AS (
    SELECT
      m.workspace_id,
      m.account_id,
      m.id,
      m.thread_id,
      coalesce(ct.conversation_id, m.thread_id) AS logical_id,
      ct.conversation_id,
      m.message_at,
      m.unread,
      m.starred,
      CASE WHEN tab = 'archive' AND r.is_gmail THEN
        NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN gmail_archive_exclusions f ON f.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      WHEN tab IN ('important', 'other') THEN EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN inbox_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      )
      ELSE tab IN ('all', 'starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ) END AS in_view,
      (tab = 'archive' AND r.is_gmail AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN inbox_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      )) AS gmail_inbox,
      (tab IN ('important', 'other') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN important_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      )) AS important,
      CASE WHEN v_term IS NULL THEN true ELSE (
        coalesce(m.subject, '') ILIKE ('%' || v_term || '%')
        OR coalesce(m.snippet, '') ILIKE ('%' || v_term || '%')
        OR EXISTS (
          SELECT 1 FROM facai.mail_message_participants p
          WHERE (p.workspace_id, p.account_id, p.message_id) = (m.workspace_id, m.account_id, m.id)
            AND (p.normalized_address ILIKE ('%' || lower(v_term) || '%') OR coalesce(p.display_name, '') ILIKE ('%' || v_term || '%'))
        )
      ) END AS matches_search
    FROM ready r
    JOIN facai.mail_messages m USING (workspace_id, account_id)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
      AND ct.unlinked_at IS NULL
    WHERE m.deleted_at IS NULL
      AND (
        tab IN ('junk', 'trash')
        OR NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN excluded_folders ef ON ef.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      )
  ),
  filtered_keys AS (
    SELECT * FROM scoped_keys
    WHERE tab NOT IN ('junk', 'trash') OR in_view
  ),
  grouped AS (
    SELECT
      workspace_id,
      account_id,
      logical_id,
      max(conversation_id::text)::uuid AS conversation_id,
      max(coalesce(message_at, 'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
      count(*) AS count,
      count(DISTINCT thread_id) AS provider_thread_count,
      bool_or(unread) FILTER (WHERE in_view) AS unread,
      bool_or(starred) AS starred
    FROM filtered_keys
    GROUP BY workspace_id, account_id, logical_id
    HAVING bool_or(in_view)
      AND bool_or(matches_search)
      AND (tab <> 'archive' OR NOT bool_or(gmail_inbox))
      AND (tab <> 'starred' OR bool_or(starred))
      AND (tab <> 'important' OR bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'other' OR NOT bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'unread' OR bool_or(unread) FILTER (WHERE in_view))
  ),
  page AS MATERIALIZED (
    SELECT * FROM grouped
    WHERE before_id IS NULL OR (sort_at, logical_id) < (before_at, before_id)
    ORDER BY sort_at DESC, logical_id DESC
    LIMIT 51
  ),
  page_threads AS MATERIALIZED (
    SELECT
      p.workspace_id,
      p.account_id,
      p.logical_id,
      coalesce(ct.thread_id, p.logical_id) AS thread_id
    FROM page p
    LEFT JOIN facai.mail_conversation_threads ct
      ON p.conversation_id IS NOT NULL
      AND (ct.workspace_id, ct.account_id, ct.conversation_id) = (p.workspace_id, p.account_id, p.conversation_id)
      AND ct.unlinked_at IS NULL
  ),
  page_messages AS MATERIALIZED (
    SELECT
      pt.logical_id,
      m.workspace_id,
      m.account_id,
      m.id,
      m.thread_id,
      m.message_at,
      CASE WHEN tab = 'archive' AND r.is_gmail THEN
        NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN gmail_archive_exclusions f ON f.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      WHEN tab IN ('important', 'other') THEN EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN inbox_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      )
      ELSE tab IN ('all', 'starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ) END AS in_view
    FROM page_threads pt
    JOIN ready r ON (r.workspace_id, r.account_id) = (pt.workspace_id, pt.account_id)
    CROSS JOIN LATERAL (
      SELECT src.workspace_id, src.account_id, src.id, src.thread_id, src.message_at
      FROM facai.mail_messages src
      WHERE (src.workspace_id, src.account_id, src.thread_id) =
        (pt.workspace_id, pt.account_id, pt.thread_id) AND src.deleted_at IS NULL
      OFFSET 0
    ) m
    WHERE (
        tab IN ('junk', 'trash')
        OR NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN excluded_folders ef ON ef.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      )
  ),
  page_latest AS MATERIALIZED (
    SELECT DISTINCT ON (workspace_id, account_id, logical_id) workspace_id, account_id, logical_id, id
    FROM page_messages WHERE in_view
    ORDER BY workspace_id, account_id, logical_id, message_at DESC NULLS LAST, id DESC
  ),
  page_attachment_flags AS MATERIALIZED (
    SELECT DISTINCT pm.workspace_id, pm.account_id, pm.logical_id
    FROM page_messages pm
    CROSS JOIN LATERAL (
      SELECT 1 FROM facai.mail_attachments x
      WHERE (x.workspace_id, x.message_id) = (pm.workspace_id, pm.id)
        AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id)
      LIMIT 1
    ) present
    WHERE tab NOT IN ('junk', 'trash') OR pm.in_view
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM ready) THEN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'localId', p.logical_id,
      'conversationId', p.conversation_id,
      'isMerged', (p.conversation_id IS NOT NULL AND p.provider_thread_count > 1),
      'providerThreadCount', p.provider_thread_count,
      'customSubject', conv.custom_subject,
      'providerId', t.external_id,
      'sortAt', p.sort_at,
      'subject', coalesce(conv.custom_subject, m.subject, t.subject),
      'snippet', m.snippet,
      'date', extract(epoch FROM m.message_at)::bigint,
      'participantLists', jsonb_build_array(m.sender, m.recipients->'to', m.recipients->'cc'),
      'count', p.count,
      'unread', coalesce(p.unread, false),
      'starred', coalesce(p.starred, false),
      'hasAttachments', flags.logical_id IS NOT NULL
    ) ORDER BY p.sort_at DESC, p.logical_id DESC)
    FROM page p
    JOIN page_latest latest USING (workspace_id, account_id, logical_id)
    JOIN facai.mail_messages m
      ON (m.workspace_id, m.account_id, m.id) = (latest.workspace_id, latest.account_id, latest.id)
    LEFT JOIN page_attachment_flags flags
      ON (flags.workspace_id, flags.account_id, flags.logical_id) = (p.workspace_id, p.account_id, p.logical_id)
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id, conv.account_id, conv.id) = (m.workspace_id, m.account_id, p.conversation_id)
  ), '[]'::jsonb) END INTO v_result;
  RETURN v_result;
END;
$fn$;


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

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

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


CREATE OR REPLACE FUNCTION facai.gmail_confirm_scan_absence(
  ws uuid, acct uuid, lease uuid, scan_gen bigint, ext_id text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE cutoff timestamptz; baseline numeric(20, 0); observed timestamptz;
BEGIN
  SELECT s.scan_started_at, s.baseline_history_id INTO cutoff, baseline
  FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
    AND s.scan_generation = scan_gen AND s.bootstrap_list_complete
  FOR UPDATE;
  IF NOT FOUND OR cutoff IS NULL OR baseline IS NULL THEN RETURN false; END IF;

  -- Only an ID absent from the completed listing and confirmed 404 may be
  -- tombstoned, and never overwrite newer local/upstream observations.
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  observed := clock_timestamp();
  UPDATE facai.mail_messages m
  SET deleted_at = observed, provider_observed_at = greatest(m.provider_observed_at, observed)
  WHERE m.workspace_id = ws AND m.account_id = acct AND m.external_id = ext_id
    AND m.deleted_at IS NULL AND m.provider_observed_at < cutoff
    AND (m.gmail_history_id IS NULL OR m.gmail_history_id <= baseline)
    AND NOT EXISTS (
      SELECT 1 FROM facai.gmail_scan_seen_ids s
      WHERE s.workspace_id = ws AND s.account_id = acct AND s.scan_generation = scan_gen
        AND s.external_message_id = ext_id
    );
  IF FOUND THEN
    UPDATE facai.gmail_bad_messages b
    SET resolved_at = observed
    WHERE b.workspace_id = ws AND b.account_id = acct
      AND b.external_message_id = ext_id AND b.resolved_at IS NULL;
  END IF;
  RETURN true;
END
$fn$;
