-- Preserve DSN evidence before acknowledging a Gmail history page. Early and
-- ambiguous reports never fan out, and pending correlation is replayable.
ALTER TABLE facai.mail_pending_dsn_events
  ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
ALTER TABLE facai.mail_delivery_failures
  ADD COLUMN IF NOT EXISTS sent_job_id uuid;

CREATE INDEX IF NOT EXISTS gmail_pending_dsn_retry
  ON facai.mail_pending_dsn_events (workspace_id, account_id, last_attempt_at ASC NULLS FIRST, id)
  WHERE failure_kind <> 'ambiguous';

-- Called only inside the security-definer entry points below. Lock the event,
-- match across *all* same-ID jobs, then wait for its single candidate to succeed.
CREATE OR REPLACE FUNCTION facai.correlate_gmail_dsn_event(
  app_id text, region text, grant_ref text, ws uuid, acct uuid, event_id uuid
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  p facai.mail_pending_dsn_events%ROWTYPE;
  j facai.background_jobs%ROWTYPE;
  match_count bigint;
  match_ids uuid[];
  provider_id text;
  recip text;
BEGIN
  SELECT * INTO p FROM facai.mail_pending_dsn_events
  WHERE id = event_id AND workspace_id = ws AND account_id = acct
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND OR p.failure_kind = 'ambiguous' THEN RETURN false; END IF;

  UPDATE facai.mail_pending_dsn_events SET last_attempt_at = clock_timestamp()
  WHERE id = p.id;
  SELECT count(*), array_agg(b.id) INTO match_count, match_ids
  FROM facai.background_jobs b
  WHERE b.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND b.queue = 'mail_send' AND b.job_type = 'mail.send'
    AND (b.payload->>'app_id', b.payload->>'region', b.payload->>'account_id') = (app_id, region, grant_ref)
    AND (b.payload->>'accountUuid' IS NULL OR b.payload->>'accountUuid' = acct::text)
    AND coalesce(nullif(b.payload->>'rfcMessageId', ''), b.payload->>'rfc_message_id') = p.original_rfc_message_id;

  IF match_count = 0 THEN RETURN false; END IF;
  IF match_count > 1 THEN
    UPDATE facai.mail_pending_dsn_events SET failure_kind = 'ambiguous' WHERE id = p.id;
    RETURN false;
  END IF;
  SELECT * INTO j FROM facai.background_jobs b
  WHERE b.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND b.id = match_ids[1] FOR SHARE;
  IF NOT FOUND OR j.status <> 'succeeded' THEN RETURN false; END IF;
  provider_id := coalesce(nullif(j.payload->>'provider_message_id', ''), nullif(j.payload->>'gmailMessageId', ''));
  IF provider_id IS NULL THEN RETURN false; END IF;
  recip := lower(btrim(coalesce(p.final_recipient, '')));
  -- The immutable envelope snapshot includes To/Cc/Bcc. Historical jobs
  -- without this proof are retained as ambiguous rather than guessed.
  IF recip = '' OR NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(j.payload->'recipientEmails') = 'array'
           THEN j.payload->'recipientEmails' ELSE '[]'::jsonb END
    ) a(value) WHERE lower(btrim(a.value)) = recip
  ) THEN
    UPDATE facai.mail_pending_dsn_events SET failure_kind = 'ambiguous' WHERE id = p.id;
    RETURN false;
  END IF;

  -- Existing evidence must not be reassigned to a different job, or collide
  -- with old ambiguous provider rows from pre-migration implementations.
  IF EXISTS (
    SELECT 1 FROM facai.mail_delivery_failures f
    WHERE f.workspace_id = ws AND f.account_id = acct
      AND ((f.event_digest = p.event_digest AND
            (f.provider_message_id <> provider_id OR f.recipient_key <> recip))
           OR (f.provider_message_id = provider_id AND f.recipient_key = recip
               AND f.sent_job_id IS NOT NULL AND f.sent_job_id <> j.id))
  ) THEN
    UPDATE facai.mail_pending_dsn_events SET failure_kind = 'ambiguous' WHERE id = p.id;
    RETURN false;
  END IF;
  INSERT INTO facai.mail_delivery_failures (
    workspace_id, account_id, provider_message_id, recipient_key, event_digest,
    smtp_code, failure_kind, action, dsn_status, final_recipient,
    original_rfc_message_id, dsn_gmail_message_id, reported_at, sent_job_id
  ) VALUES (
    ws, acct, provider_id, recip, p.event_digest, p.smtp_code, p.failure_kind,
    p.action, p.dsn_status, p.final_recipient, p.original_rfc_message_id,
    p.dsn_gmail_message_id, p.reported_at, j.id
  )
  ON CONFLICT (workspace_id, account_id, provider_message_id, recipient_key) DO UPDATE SET
    smtp_code = EXCLUDED.smtp_code,
    failure_kind = EXCLUDED.failure_kind,
    action = EXCLUDED.action,
    dsn_status = EXCLUDED.dsn_status,
    final_recipient = EXCLUDED.final_recipient,
    dsn_gmail_message_id = EXCLUDED.dsn_gmail_message_id,
    original_rfc_message_id = EXCLUDED.original_rfc_message_id,
    event_digest = EXCLUDED.event_digest,
    reported_at = EXCLUDED.reported_at,
    sent_job_id = EXCLUDED.sent_job_id
  WHERE (facai.mail_delivery_failures.sent_job_id IS NULL OR facai.mail_delivery_failures.sent_job_id = EXCLUDED.sent_job_id)
    AND (facai.mail_delivery_failures.failure_kind <> 'permanent' OR EXCLUDED.failure_kind = 'permanent')
    AND (facai.mail_delivery_failures.sent_job_id IS NULL
         OR EXCLUDED.reported_at >= facai.mail_delivery_failures.reported_at
         OR (EXCLUDED.failure_kind = 'permanent' AND facai.mail_delivery_failures.failure_kind <> 'permanent'));
  -- Preserve attribution proof, and don't let another DSN downgrade a known permanent failure.
  DELETE FROM facai.mail_pending_dsn_events WHERE id = p.id;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.correlate_gmail_dsn_event(text,text,text,uuid,uuid,uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.record_gmail_delivery_failure_scoped(
  app_id text, region text, grant_ref text, expected_account uuid,
  orig_rfc_msg_id text, dsn_msg_id text, digest text, code smallint,
  kind text, action_val text, status_val text, recipient_val text, reported timestamptz
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_ws uuid;
  v_acct uuid;
  v_event uuid;
BEGIN
  SELECT a.workspace_id, a.account_id INTO v_ws, v_acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  WHERE a.account_id = expected_account LIMIT 1;
  IF v_ws IS NULL OR orig_rfc_msg_id IS NULL OR length(btrim(orig_rfc_msg_id)) = 0 THEN
    RETURN false;
  END IF;
  -- Replaying the same Gmail message must not create duplicate DSN events.
  INSERT INTO facai.mail_pending_dsn_events (
    workspace_id, account_id, original_rfc_message_id, dsn_gmail_message_id,
    event_digest, smtp_code, failure_kind, action, dsn_status, final_recipient, reported_at
  ) VALUES (
    v_ws, v_acct, orig_rfc_msg_id, dsn_msg_id, digest, code, kind,
    action_val, status_val, recipient_val, coalesce(reported, statement_timestamp())
  ) ON CONFLICT (workspace_id, account_id, event_digest) DO NOTHING;
  SELECT id INTO v_event FROM facai.mail_pending_dsn_events
  WHERE workspace_id = v_ws AND account_id = v_acct AND event_digest = digest;
  PERFORM facai.correlate_gmail_dsn_event(app_id, region, grant_ref, v_ws, v_acct, v_event);
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.record_gmail_delivery_failure_scoped(text,text,text,uuid,text,text,text,smallint,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.record_gmail_delivery_failure_scoped(text,text,text,uuid,text,text,text,smallint,text,text,text,text,timestamptz)
  TO getrich_mail_sync, getrich_mail_app;

-- Existing caller compatibility, sharing the exact same durable implementation.
CREATE OR REPLACE FUNCTION facai.record_gmail_delivery_failure(
  app_id text, region text, grant_ref text, orig_rfc_msg_id text, dsn_msg_id text,
  digest text, code smallint, kind text, action_val text, status_val text,
  recipient_val text, reported timestamptz
)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT coalesce((
    SELECT facai.record_gmail_delivery_failure_scoped(
      app_id, region, grant_ref, a.account_id, orig_rfc_msg_id, dsn_msg_id,
      digest, code, kind, action_val, status_val, recipient_val, reported)
    FROM facai.local_tracking_account(app_id, region, grant_ref) a LIMIT 1
  ), false)
$fn$;

-- Fair bounded retry of pending reports, including after a successful send
-- whose worker died before its post-success correlation hook.
CREATE OR REPLACE FUNCTION facai.correlate_pending_gmail_dsns(app_id text, region text, grant_ref text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_ws uuid;
  v_acct uuid;
  v_event uuid;
  v_count integer := 0;
BEGIN
  SELECT a.workspace_id,a.account_id INTO v_ws,v_acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a LIMIT 1;
  IF v_ws IS NULL THEN RETURN 0; END IF;
  FOR v_event IN
    SELECT id FROM facai.mail_pending_dsn_events
    WHERE workspace_id = v_ws AND account_id = v_acct AND failure_kind <> 'ambiguous'
    ORDER BY last_attempt_at NULLS FIRST, id LIMIT 100 FOR UPDATE SKIP LOCKED
  LOOP
    IF facai.correlate_gmail_dsn_event(app_id,region,grant_ref,v_ws,v_acct,v_event) THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END
$fn$;

-- Bind recorded native DSNs to the unique job; retain exact provider-ID-only legacy evidence.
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
      f.sent_job_id = j.id
      OR (f.original_rfc_message_id IS NULL AND f.sent_job_id IS NULL
          AND j.payload->>'provider_message_id' = f.provider_message_id)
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
      f.sent_job_id = j.id
      OR (f.original_rfc_message_id IS NULL AND f.sent_job_id IS NULL
          AND j.payload->>'provider_message_id' = f.provider_message_id)
    )
  ORDER BY
    CASE f.failure_kind WHEN 'permanent' THEN 0 ELSE 1 END,
    f.reported_at DESC
  LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION facai.get_mail_delivery_failure(text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.get_mail_delivery_failure(text, text, text, uuid) TO getrich_mail_app;

