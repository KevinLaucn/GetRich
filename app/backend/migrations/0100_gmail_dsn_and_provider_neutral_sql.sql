-- Provider-neutral delivery failure evidence (RFC 3464 DSN), Gmail sync health
-- checks, and scoped action thread/message resolution & label patching.
-- Preserves all historical rows from facai.nylas_mail_delivery_failures.

CREATE TABLE facai.mail_delivery_failures (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  provider_message_id text NOT NULL CHECK (length(provider_message_id) BETWEEN 1 AND 1024),
  event_digest text NOT NULL CHECK (event_digest ~ '^[a-f0-9]{64}$'),
  smtp_code smallint NOT NULL CHECK (smtp_code BETWEEN 400 AND 599),
  failure_kind text NOT NULL DEFAULT 'permanent'
    CHECK (failure_kind IN ('permanent', 'transient', 'ambiguous')),
  action text,
  dsn_status text,
  final_recipient text,
  original_rfc_message_id text,
  dsn_gmail_message_id text,
  reported_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (workspace_id, account_id, provider_message_id),
  UNIQUE (workspace_id, account_id, event_digest),
  FOREIGN KEY (workspace_id, account_id)
    REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE CASCADE
);
REVOKE ALL ON facai.mail_delivery_failures FROM PUBLIC;

CREATE INDEX mail_delivery_failures_by_age
  ON facai.mail_delivery_failures (workspace_id, account_id, reported_at);

INSERT INTO facai.mail_delivery_failures (
  workspace_id, account_id, provider_message_id, event_digest,
  smtp_code, failure_kind, reported_at
)
SELECT
  workspace_id, account_id, provider_message_id, event_digest,
  smtp_code, 'permanent', reported_at
FROM facai.nylas_mail_delivery_failures
ON CONFLICT DO NOTHING;

CREATE INDEX background_accepted_mail_rfc_message
  ON facai.background_jobs (
    (payload->>'app_id'),
    (payload->>'region'),
    (payload->>'account_id'),
    (payload->>'rfc_message_id')
  )
  WHERE queue = 'mail_send'
    AND job_type = 'mail.send'
    AND status = 'succeeded'
    AND payload->>'rfc_message_id' IS NOT NULL;

CREATE OR REPLACE FUNCTION facai.recent_mail_outbox_bounces(
  app_id text,
  region text,
  grant_ref text,
  owner_ref text
)
RETURNS TABLE (job_id uuid, smtp_code smallint, reported_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT j.id, f.smtp_code, f.reported_at
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  JOIN facai.mail_delivery_failures f USING (workspace_id, account_id)
  JOIN facai.background_jobs j ON j.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND j.queue = 'mail_send'
    AND j.job_type = 'mail.send'
    AND j.status = 'succeeded'
    AND (j.payload->>'app_id', j.payload->>'region', j.payload->>'account_id') = (app_id, region, grant_ref)
    AND (
      j.payload->>'provider_message_id' = f.provider_message_id
      OR (
        f.original_rfc_message_id IS NOT NULL
        AND j.payload->>'rfc_message_id' = f.original_rfc_message_id
      )
    )
    AND j.payload ? 'owner_scope'
    AND j.payload->>'owner_scope' = owner_ref
  WHERE f.reported_at >= statement_timestamp() - interval '7 days'
  ORDER BY f.reported_at DESC, j.id DESC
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
    AND (
      j.payload->>'provider_message_id' = f.provider_message_id
      OR (
        f.original_rfc_message_id IS NOT NULL
        AND j.payload->>'rfc_message_id' = f.original_rfc_message_id
      )
    )
  ORDER BY f.reported_at DESC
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
BEGIN
  IF orig_rfc_msg_id IS NULL OR length(trim(orig_rfc_msg_id)) = 0 THEN
    RETURN false;
  END IF;

  SELECT workspace_id, account_id
  INTO v_ws, v_acct
  FROM facai.local_tracking_account(app_id, region, grant_ref)
  LIMIT 1;
  IF v_ws IS NULL OR v_acct IS NULL THEN
    RETURN false;
  END IF;

  SELECT count(*), max(coalesce(nullif(payload->>'provider_message_id', ''), payload->>'rfc_message_id'))
  INTO v_match_count, v_provider_msg_id
  FROM facai.background_jobs
  WHERE workspace_id = '00000000-0000-0000-0000-000000000001'
    AND queue = 'mail_send'
    AND job_type = 'mail.send'
    AND status = 'succeeded'
    AND payload->>'app_id' = app_id
    AND payload->>'region' = region
    AND payload->>'account_id' = grant_ref
    AND payload->>'rfc_message_id' = orig_rfc_msg_id;

  IF v_match_count <> 1 OR v_provider_msg_id IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO facai.mail_delivery_failures (
    workspace_id, account_id, provider_message_id, event_digest,
    smtp_code, failure_kind, action, dsn_status, final_recipient,
    original_rfc_message_id, dsn_gmail_message_id, reported_at
  )
  VALUES (
    v_ws, v_acct, v_provider_msg_id, digest,
    code, kind, action_val, status_val, recipient_val,
    orig_rfc_msg_id, dsn_msg_id, coalesce(reported, statement_timestamp())
  )
  ON CONFLICT (workspace_id, account_id, provider_message_id) DO UPDATE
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

CREATE OR REPLACE FUNCTION facai.has_overdue_mail_sync(app_id text, region text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM facai.mail_accounts a
    JOIN facai.workspaces w ON w.id = a.workspace_id
    LEFT JOIN facai.gmail_mailbox_sync s
      ON s.workspace_id = a.workspace_id AND s.account_id = a.id
    WHERE w.slug = 'studio'
      AND a.connector = 'gmail'
      AND a.disconnected_at IS NULL
      AND a.owner_user_id IS NULL
      AND a.visibility = 'workspace'
      AND a.provider_application_id = app_id
      AND a.provider_region = region
      AND (
        EXISTS (
          SELECT 1 FROM facai.gmail_bad_messages b
          WHERE b.workspace_id = a.workspace_id
            AND b.account_id = a.id
            AND b.resolved_at IS NULL
        )
        OR (s.watch_expiration IS NOT NULL AND s.watch_expiration < statement_timestamp())
        OR (s.last_history_sync_at IS NOT NULL AND s.last_history_sync_at < statement_timestamp() - interval '2 hours')
      )
  )
$fn$;
REVOKE ALL ON FUNCTION facai.has_overdue_mail_sync(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.has_overdue_mail_sync(text, text) TO getrich_mail_app;

CREATE OR REPLACE FUNCTION facai.resolve_gmail_action_threads(
  app_id text,
  region text,
  grant_ref text,
  target_ref text,
  target_is_uuid boolean
)
RETURNS TABLE (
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
REVOKE ALL ON FUNCTION facai.resolve_gmail_action_threads(text, text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.resolve_gmail_action_threads(text, text, text, text, boolean) TO getrich_mail_app;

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
  v_thread_ids uuid[];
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
END
$fn$;
REVOKE ALL ON FUNCTION facai.patch_gmail_message_labels(text, text, text, text[], text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.patch_gmail_message_labels(text, text, text, text[], text[], text[]) TO getrich_mail_app;
