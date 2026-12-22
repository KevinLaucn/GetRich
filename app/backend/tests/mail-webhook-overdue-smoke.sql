BEGIN;
DO $test$
DECLARE
  ws uuid;
  acct uuid;
  job uuid;
BEGIN
  PERFORM facai.upsert_local_nylas_binding('overdue-fixture','us','overdue-grant','fixture@example.test','google');
  SELECT a.workspace_id,a.account_id INTO STRICT ws,acct
  FROM facai.local_tracking_account('overdue-fixture','us','overdue-grant') a;
  INSERT INTO facai.nylas_webhook_jobs
    (workspace_id,account_id,delivery_digest,message_ref,kind,received_at,available_at)
  VALUES (ws,acct,repeat('8',64),'overdue-fixture-message','message.created',
          now()-interval '1 hour',now()+interval '10 minutes')
  RETURNING id INTO job;

  IF facai.has_overdue_nylas_webhooks('overdue-fixture','us') THEN
    RAISE EXCEPTION 'a scheduled future retry was marked overdue';
  END IF;
  UPDATE facai.nylas_webhook_jobs SET available_at=now()-interval '5 minutes' WHERE id=job;
  INSERT INTO facai.nylas_webhook_grant_cooldown (workspace_id,account_id,until_at)
  VALUES(ws,acct,now()+interval '10 minutes');
  IF facai.has_overdue_nylas_webhooks('overdue-fixture','us') THEN
    RAISE EXCEPTION 'a provider-cooled grant was marked overdue';
  END IF;
  UPDATE facai.nylas_webhook_grant_cooldown SET until_at=now()-interval '30 seconds'
  WHERE (workspace_id,account_id)=(ws,acct);
  IF facai.has_overdue_nylas_webhooks('overdue-fixture','us') THEN
    RAISE EXCEPTION 'a recently recovered grant did not receive dispatch grace';
  END IF;
  UPDATE facai.nylas_webhook_grant_cooldown SET until_at=now()-interval '4 minutes'
  WHERE (workspace_id,account_id)=(ws,acct);
  UPDATE facai.nylas_webhook_jobs SET lease_until=now()-interval '30 seconds' WHERE id=job;
  IF facai.has_overdue_nylas_webhooks('overdue-fixture','us') THEN
    RAISE EXCEPTION 'a recently expired lease did not receive reclaim grace';
  END IF;
  UPDATE facai.nylas_webhook_jobs SET lease_until=now()-interval '4 minutes' WHERE id=job;
  IF NOT facai.has_overdue_nylas_webhooks('overdue-fixture','us') THEN
    RAISE EXCEPTION 'a due job ignored by the worker was not detected';
  END IF;
  IF facai.has_overdue_nylas_webhooks('overdue-fixture','eu')
     OR facai.has_overdue_nylas_webhooks('another-fixture','us') THEN
    RAISE EXCEPTION 'a different deployment observed the queue';
  END IF;
  UPDATE facai.nylas_webhook_jobs SET finished_at=now() WHERE id=job;
  IF facai.has_overdue_nylas_webhooks('overdue-fixture','us') THEN
    RAISE EXCEPTION 'a finished job was marked overdue';
  END IF;
END
$test$;
ROLLBACK;
