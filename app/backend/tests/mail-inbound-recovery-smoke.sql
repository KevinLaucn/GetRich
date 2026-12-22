BEGIN;

DO $test$
DECLARE
  app constant text := 'fixture-inbound-guard';
  region constant text := 'us';
  grant_a constant text := 'fixture-inbound-paused';
  grant_b constant text := 'fixture-inbound-healthy';
  cp jsonb;
  claim_token uuid := '00000000-0000-4000-8000-000000000081';
  other_token uuid := '00000000-0000-4000-8000-000000000082';
  rejected uuid;
  next_mailbox text;
BEGIN
  PERFORM facai.upsert_local_nylas_binding(app,region,grant_a,'a-inbound@example.test','google');
  PERFORM facai.upsert_local_nylas_binding(app,region,grant_b,'b-inbound@example.test','google');
  cp := facai.claim_local_mail_archive(app,region,grant_a,'initial');
  IF cp IS NULL OR NOT facai.commit_local_mail_archive(app,region,grant_a,'initial',
    '{"state":"failed","error":"provider_auth","mode":"full","cursor":"preserve-me","lastRunAt":"fixture-watermark","nextAt":"2099-01-01T00:00:00Z"}') THEN
    RAISE EXCEPTION 'failed to seed auth-terminal checkpoint';
  END IF;
  PERFORM facai.upsert_local_nylas_binding(app,region,grant_a,'a-inbound@example.test','google');
  cp := facai.claim_local_mail_archive(app,region,grant_a,'stale-auth');
  IF cp IS NULL OR cp->>'cursor' IS DISTINCT FROM 'preserve-me'
    OR cp->>'lastRunAt' IS DISTINCT FROM 'fixture-watermark' THEN
    RAISE EXCEPTION 'verified reauth did not preserve paging progress or release auth terminal';
  END IF;
  PERFORM facai.upsert_local_nylas_binding(app,region,grant_a,'a-inbound@example.test','google');
  IF NOT facai.commit_local_mail_archive(app,region,grant_a,'stale-auth',
    '{"state":"failed","error":"provider_auth","mode":"full","cursor":"lease-kept","nextAt":"2099-01-01T00:00:00Z"}') THEN
    RAISE EXCEPTION 'current lease failed to commit';
  END IF;
  cp := facai.claim_local_mail_archive(app,region,grant_a,'regular-throttle');
  IF cp IS NULL OR cp->>'cursor' IS DISTINCT FROM 'lease-kept' THEN
    RAISE EXCEPTION 'stale 401 from a pre-reauth lease re-blocked polling';
  END IF;
  IF NOT facai.commit_local_mail_archive(app,region,grant_a,'regular-throttle',
    '{"state":"retrying","error":"provider_limit","nextAt":"2099-01-01T00:00:00Z"}') THEN
    RAISE EXCEPTION 'failed to seed unrelated polling throttle';
  END IF;
  PERFORM facai.upsert_local_nylas_binding(app,region,grant_a,'a-inbound@example.test','google');
  IF facai.claim_local_mail_archive(app,region,grant_a,'do-not-bypass') IS NOT NULL THEN
    RAISE EXCEPTION 'reauth bypassed a provider-limit checkpoint';
  END IF;

  PERFORM facai.enqueue_nylas_webhook(app,region,grant_a,repeat('a',64),'pending-a-first','message.created');
  PERFORM facai.enqueue_nylas_webhook(app,region,grant_a,repeat('b',64),'pending-a-second','message.created');
  -- This entire block has one statement_timestamp, unlike the separate
  -- enqueue and claim requests made by the real webhook worker.
  UPDATE facai.nylas_webhook_jobs j SET available_at=statement_timestamp()
  FROM facai.local_tracking_account(app,region,grant_a) a
  WHERE (j.workspace_id,j.account_id)=(a.workspace_id,a.account_id)
    AND j.message_ref IN ('pending-a-first','pending-a-second');
  SELECT id INTO rejected FROM facai.claim_nylas_webhook(app,region,claim_token);
  IF rejected IS NULL THEN RAISE EXCEPTION 'fixture did not claim first provider request'; END IF;
  IF facai.finish_nylas_webhook_rate_limited(app,region,rejected,other_token,
      now()+interval '120 seconds',now()+interval '120 seconds') THEN
    RAISE EXCEPTION 'another lease imposed a grant cooldown';
  END IF;
  IF NOT facai.finish_nylas_webhook_rate_limited(app,region,rejected,claim_token,
      now()+interval '120 seconds',now()+interval '120 seconds') THEN
    RAISE EXCEPTION '429 did not park the leased event';
  END IF;
  PERFORM facai.enqueue_nylas_webhook(app,region,grant_b,repeat('c',64),'pending-b','message.created');
  UPDATE facai.nylas_webhook_jobs j SET available_at=statement_timestamp()
  FROM facai.local_tracking_account(app,region,grant_b) a
  WHERE (j.workspace_id,j.account_id)=(a.workspace_id,a.account_id) AND j.message_ref='pending-b';
  SELECT grant_ref INTO next_mailbox FROM facai.claim_nylas_webhook(app,region,other_token);
  IF next_mailbox IS DISTINCT FROM grant_b THEN
    RAISE EXCEPTION 'same-grant fresh events bypassed cooldown or blocked a healthy grant';
  END IF;
END $test$;

ROLLBACK;
