-- Immutable Gmail send receipt ledger (protected against stale worker payload
-- overwrites), blocked-job reconciliation recovery, and real RFC Message-ID DSN correlation.

CREATE TABLE IF NOT EXISTS facai.gmail_send_receipts (
  job_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  mailbox_ws uuid NOT NULL,
  mailbox_id uuid NOT NULL,
  auth_generation integer NOT NULL,
  account_grant text NOT NULL,
  content_digest text NOT NULL,
  gmail_message_id text NOT NULL,
  gmail_thread_id text,
  gmail_rfc_message_id text,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE OR REPLACE FUNCTION facai.record_gmail_send_receipt_fenced(
  job_ws uuid,
  job uuid,
  mailbox_ws uuid,
  mailbox uuid,
  expected_generation integer,
  grant_ref text,
  expected_content_digest text,
  gmail_msg_id text,
  gmail_thread_id text,
  gmail_rfc_msg_id text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  j facai.background_jobs%ROWTYPE;
  existing facai.gmail_send_receipts%ROWTYPE;
  first_receipt boolean;
BEGIN
  IF gmail_msg_id IS NULL OR length(btrim(gmail_msg_id)) = 0 THEN
    RETURN false;
  END IF;

  SELECT * INTO j
  FROM facai.background_jobs
  WHERE workspace_id = job_ws
    AND queue = 'mail_send'
    AND job_type = 'mail.send'
    AND id = job
  FOR UPDATE;

  IF NOT FOUND
    OR j.mail_submission_started IS NOT TRUE
    OR j.status NOT IN ('running', 'pending', 'blocked')
    OR j.payload->>'provider' IS DISTINCT FROM 'gmail'
    OR j.payload->>'accountGrant' IS DISTINCT FROM grant_ref
    OR j.payload->>'accountUuid' IS DISTINCT FROM mailbox::text
    OR j.payload->>'authGeneration' IS DISTINCT FROM expected_generation::text
    OR nullif(j.payload->>'contentDigest', '') IS DISTINCT FROM expected_content_digest
  THEN
    RETURN false;
  END IF;

  SELECT r.* INTO existing
  FROM facai.gmail_send_receipts r
  WHERE r.job_id = job;

  first_receipt := NOT FOUND;
  IF NOT first_receipt AND (
    (existing.workspace_id, existing.mailbox_ws, existing.mailbox_id,
     existing.auth_generation, existing.account_grant, existing.content_digest, existing.gmail_message_id)
      IS DISTINCT FROM (job_ws, mailbox_ws, mailbox, expected_generation, grant_ref, expected_content_digest, gmail_msg_id)
    OR (existing.gmail_thread_id IS NOT NULL AND nullif(gmail_thread_id, '') IS NOT NULL AND existing.gmail_thread_id <> gmail_thread_id)
    OR (existing.gmail_rfc_message_id IS NOT NULL AND nullif(gmail_rfc_msg_id, '') IS NOT NULL AND existing.gmail_rfc_message_id <> gmail_rfc_msg_id)
  ) THEN
    RETURN false;
  END IF;
  IF coalesce(nullif(j.payload->>'gmailMessageId', ''), gmail_msg_id) <> gmail_msg_id THEN
    RETURN false;
  END IF;

  INSERT INTO facai.gmail_send_receipts (
    job_id, workspace_id, mailbox_ws, mailbox_id, auth_generation,
    account_grant, content_digest, gmail_message_id, gmail_thread_id, gmail_rfc_message_id
  ) VALUES (
    job, job_ws, mailbox_ws, mailbox, expected_generation,
    grant_ref, expected_content_digest, gmail_msg_id, nullif(gmail_thread_id, ''), nullif(gmail_rfc_msg_id, '')
  )
  ON CONFLICT (job_id) DO UPDATE SET
    gmail_thread_id = coalesce(facai.gmail_send_receipts.gmail_thread_id, EXCLUDED.gmail_thread_id),
    gmail_rfc_message_id = coalesce(facai.gmail_send_receipts.gmail_rfc_message_id, nullif(EXCLUDED.gmail_rfc_message_id, ''));

  UPDATE facai.background_jobs
  SET payload = (payload - 'rawMimeB64') || jsonb_strip_nulls(jsonb_build_object(
        'submissionPhase', 'accepted',
        'gmailMessageId', gmail_msg_id,
        'provider_message_id', gmail_msg_id,
        'gmailThreadId', coalesce(nullif(gmail_thread_id, ''), nullif(payload->>'gmailThreadId', '')),
        'provider_thread_id', coalesce(nullif(gmail_thread_id, ''), nullif(payload->>'provider_thread_id', '')),
        'gmailRfcMessageId', coalesce(nullif(gmail_rfc_msg_id, ''), nullif(payload->>'gmailRfcMessageId', ''))
      )) || CASE WHEN first_receipt THEN jsonb_build_object('receiptReconcilePending', true, 'reconcileAttempt', 0, 'queryErrorCount', 0) ELSE '{}'::jsonb END,
      status = CASE WHEN status = 'blocked' AND first_receipt THEN 'pending' ELSE status END,
      next_run_at = CASE WHEN status = 'blocked' AND first_receipt THEN clock_timestamp() ELSE next_run_at END,
      lease_token = CASE WHEN status = 'blocked' AND first_receipt THEN NULL ELSE lease_token END,
      lease_until = CASE WHEN status = 'blocked' AND first_receipt THEN NULL ELSE lease_until END,
      updated_at = clock_timestamp()
  WHERE workspace_id = job_ws AND id = job;

  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.record_gmail_send_receipt_fenced(uuid,uuid,uuid,uuid,integer,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.record_gmail_send_receipt_fenced(uuid,uuid,uuid,uuid,integer,text,text,text,text,text)
  TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.read_gmail_send_receipt(
  job_ws uuid,
  job uuid
) RETURNS TABLE(gmail_message_id text, gmail_thread_id text, gmail_rfc_message_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT r.gmail_message_id, r.gmail_thread_id, r.gmail_rfc_message_id
  FROM facai.gmail_send_receipts r
  WHERE r.workspace_id = job_ws AND r.job_id = job;
$fn$;
REVOKE ALL ON FUNCTION facai.read_gmail_send_receipt(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_gmail_send_receipt(uuid,uuid)
  TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.persist_gmail_send_job_payload(
  job_ws uuid,
  job uuid,
  lease uuid,
  new_payload jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  r facai.gmail_send_receipts%ROWTYPE;
  j facai.background_jobs%ROWTYPE;
  merged jsonb;
  updated_id uuid;
BEGIN
  -- Lock job before reading receipt; receipt writers always acquire this same lock first.
  SELECT * INTO j FROM facai.background_jobs
  WHERE workspace_id = job_ws AND id = job AND queue = 'mail_send'
    AND job_type = 'mail.send' AND status = 'running' AND lease_token = lease
    AND lease_until > clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  SELECT * INTO r FROM facai.gmail_send_receipts WHERE workspace_id = job_ws AND job_id = job;
  IF FOUND THEN
    IF (new_payload->>'accountGrant', new_payload->>'accountUuid',
        new_payload->>'authGeneration', new_payload->>'contentDigest')
        IS DISTINCT FROM (r.account_grant, r.mailbox_id::text, r.auth_generation::text, r.content_digest)
      OR coalesce(nullif(new_payload->>'gmailMessageId', ''), r.gmail_message_id) <> r.gmail_message_id
      OR coalesce(nullif(new_payload->>'provider_message_id', ''), r.gmail_message_id) <> r.gmail_message_id
    THEN RETURN false; END IF;
    merged := (new_payload - 'rawMimeB64') || jsonb_strip_nulls(jsonb_build_object(
      'submissionPhase', 'accepted',
      'gmailMessageId', r.gmail_message_id,
      'provider_message_id', r.gmail_message_id,
      'gmailThreadId', coalesce(r.gmail_thread_id, nullif(new_payload->>'gmailThreadId', '')),
      'provider_thread_id', coalesce(r.gmail_thread_id, nullif(new_payload->>'provider_thread_id', '')),
      'gmailRfcMessageId', coalesce(r.gmail_rfc_message_id, nullif(new_payload->>'gmailRfcMessageId', ''))
    )) || jsonb_build_object('receiptReconcilePending',
          j.payload->>'receiptReconcilePending' = 'true'
          AND coalesce(new_payload->>'gmailMessageId', '') <> r.gmail_message_id);
    IF j.payload->>'receiptReconcilePending' = 'true' THEN
      -- A stale unknown-ID worker must not consume the newly proven receipt's query budget.
      merged := merged || jsonb_build_object('reconcileAttempt', 0, 'queryErrorCount', 0);
    END IF;
  ELSE
    merged := new_payload;
  END IF;

  UPDATE facai.background_jobs
  SET payload = merged, updated_at = clock_timestamp()
  WHERE workspace_id = job_ws
    AND id = job
    AND status = 'running'
    AND lease_token = lease
    AND lease_until > clock_timestamp()
  RETURNING id INTO updated_id;

  RETURN updated_id IS NOT NULL;
END
$fn$;
REVOKE ALL ON FUNCTION facai.persist_gmail_send_job_payload(uuid,uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.persist_gmail_send_job_payload(uuid,uuid,uuid,jsonb)
  TO getrich_mail_app, getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.record_gmail_send_rfc_id(
  job_ws uuid,
  job uuid,
  gmail_msg_id text,
  gmail_rfc_msg_id text, mailbox_ws uuid, mailbox uuid, expected_generation integer, grant_ref text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  j facai.background_jobs%ROWTYPE;
  r facai.gmail_send_receipts%ROWTYPE;
BEGIN
  IF gmail_msg_id IS NULL OR length(btrim(gmail_msg_id)) = 0
     OR gmail_rfc_msg_id IS NULL OR length(btrim(gmail_rfc_msg_id)) = 0 THEN
    RETURN false;
  END IF;

  SELECT * INTO j FROM facai.background_jobs
  WHERE workspace_id = job_ws AND id = job AND queue = 'mail_send'
    AND job_type = 'mail.send' AND status = 'succeeded'
  FOR UPDATE;
  IF NOT FOUND
    OR (j.payload->>'provider', j.payload->>'accountUuid', j.payload->>'authGeneration', j.payload->>'accountGrant')
      IS DISTINCT FROM ('gmail', mailbox::text, expected_generation::text, grant_ref)
    OR coalesce(nullif(j.payload->>'gmailMessageId', ''), j.payload->>'provider_message_id') IS DISTINCT FROM gmail_msg_id
    OR coalesce(nullif(j.payload->>'gmailRfcMessageId', ''), gmail_rfc_msg_id) <> gmail_rfc_msg_id
  THEN RETURN false; END IF;
  SELECT * INTO r FROM facai.gmail_send_receipts WHERE workspace_id = job_ws AND job_id = job;
  IF FOUND AND ((r.mailbox_ws,r.mailbox_id,r.auth_generation,r.account_grant) IS DISTINCT FROM (mailbox_ws,mailbox,expected_generation,grant_ref)
    OR r.gmail_message_id <> gmail_msg_id
    OR coalesce(r.gmail_rfc_message_id, gmail_rfc_msg_id) <> gmail_rfc_msg_id)
  THEN RETURN false; END IF;

  UPDATE facai.gmail_send_receipts SET gmail_rfc_message_id = gmail_rfc_msg_id
  WHERE workspace_id = job_ws AND job_id = job AND gmail_rfc_message_id IS NULL;
  UPDATE facai.background_jobs SET
    payload = jsonb_set(payload, '{gmailRfcMessageId}', to_jsonb(gmail_rfc_msg_id)),
    updated_at = clock_timestamp()
  WHERE workspace_id = job_ws AND id = job;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.record_gmail_send_rfc_id(uuid,uuid,text,text,uuid,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.record_gmail_send_rfc_id(uuid,uuid,text,text,uuid,uuid,integer,text)
  TO getrich_mail_app, getrich_mail_sync;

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
  LEFT JOIN facai.gmail_send_receipts r
    ON r.workspace_id = b.workspace_id AND r.job_id = b.id
  WHERE b.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND b.queue = 'mail_send' AND b.job_type = 'mail.send'
    AND (b.payload->>'app_id', b.payload->>'region', b.payload->>'account_id') = (app_id, region, grant_ref)
    AND (b.payload->>'accountUuid' IS NULL OR b.payload->>'accountUuid' = acct::text)
    AND (
      coalesce(nullif(b.payload->>'rfcMessageId', ''), b.payload->>'rfc_message_id') = p.original_rfc_message_id
      OR nullif(b.payload->>'gmailRfcMessageId', '') = p.original_rfc_message_id
      OR nullif(r.gmail_rfc_message_id, '') = p.original_rfc_message_id
    );

  IF match_count = 0 THEN RETURN false; END IF;
  IF match_count > 1 THEN
    UPDATE facai.mail_pending_dsn_events SET failure_kind = 'ambiguous' WHERE id = p.id;
    RETURN false;
  END IF;
  SELECT * INTO j FROM facai.background_jobs b
  WHERE b.workspace_id = '00000000-0000-0000-0000-000000000001'
    AND b.id = match_ids[1] FOR SHARE;
  IF NOT FOUND OR j.status <> 'succeeded' THEN RETURN false; END IF;
  SELECT coalesce(
    nullif(j.payload->>'provider_message_id', ''),
    nullif(j.payload->>'gmailMessageId', ''),
    r.gmail_message_id
  ) INTO provider_id
  FROM facai.gmail_send_receipts r
  WHERE r.workspace_id = j.workspace_id AND r.job_id = j.id;
  IF provider_id IS NULL THEN
    provider_id := coalesce(nullif(j.payload->>'provider_message_id', ''), nullif(j.payload->>'gmailMessageId', ''));
  END IF;
  IF provider_id IS NULL THEN RETURN false; END IF;
  recip := lower(btrim(coalesce(p.final_recipient, '')));
  IF recip = '' OR NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(j.payload->'recipientEmails') = 'array'
           THEN j.payload->'recipientEmails' ELSE '[]'::jsonb END
    ) a(value) WHERE lower(btrim(a.value)) = recip
  ) THEN
    UPDATE facai.mail_pending_dsn_events SET failure_kind = 'ambiguous' WHERE id = p.id;
    RETURN false;
  END IF;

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
  DELETE FROM facai.mail_pending_dsn_events WHERE id = p.id;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.correlate_gmail_dsn_event(text,text,text,uuid,uuid,uuid) FROM PUBLIC;
