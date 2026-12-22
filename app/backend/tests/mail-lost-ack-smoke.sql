DO $test$
DECLARE
 ws constant uuid := '00000000-0000-0000-0000-000000000001';
 j uuid := gen_random_uuid();
 positive uuid := gen_random_uuid();
 lease uuid := gen_random_uuid();
 claim smallint;
 final_evidence jsonb;
BEGIN
 INSERT INTO facai.background_jobs
   (workspace_id,id,queue,job_type,subject_ref,dedupe_key,status,lease_token,lease_until,created_at,payload)
 VALUES(ws,j,'mail_send','mail.send','lost ack smoke','lost-ack-smoke','running',lease,
   clock_timestamp()+interval '5 minutes',clock_timestamp()-interval '2 days',
   '{"app_id":"mail-test-app","region":"us","account_id":"mail-test-grant","payload":{"body":"test"}}');
 IF facai.arm_mail_lost_ack(j,gen_random_uuid()) OR NOT facai.arm_mail_lost_ack(j,lease) THEN
   RAISE EXCEPTION 'only the current send lease can arm verification';
 END IF;
 UPDATE facai.background_jobs SET status='blocked',lease_token=NULL,lease_until=NULL,
   updated_at=clock_timestamp(),payload=payload-'payload'
 WHERE id=j;
 SELECT evidence_attempt INTO claim FROM facai.claim_mail_lost_ack('mail-test-app','us','mail-test-grant');
 IF FOUND THEN RAISE EXCEPTION 'an early read was allowed'; END IF;

 FOR i IN 1..3 LOOP
   UPDATE facai.background_jobs SET mail_evidence_next_at=clock_timestamp()-interval '1 second' WHERE id=j;
   PERFORM facai.claim_mail_lost_ack('mail-test-app','us','wrong-grant');
   IF FOUND THEN RAISE EXCEPTION 'another grant claimed verification'; END IF;
   SELECT evidence_attempt INTO STRICT claim FROM facai.claim_mail_lost_ack('mail-test-app','us','mail-test-grant');
   IF claim<>i THEN RAISE EXCEPTION 'verification is not bounded'; END IF;
   IF NOT facai.record_mail_lost_ack_read('mail-test-app','us','mail-test-grant',j,claim,true,NULL) THEN
     RAISE EXCEPTION 'inconclusive outcome could not be recorded';
   END IF;
   IF facai.record_mail_lost_ack_read('mail-test-app','us','mail-test-grant',j,claim,true,NULL) THEN
     RAISE EXCEPTION 'inconclusive outcome was recorded twice';
   END IF;
 END LOOP;
 UPDATE facai.background_jobs SET mail_evidence_next_at=clock_timestamp()-interval '1 second' WHERE id=j;
 PERFORM facai.claim_mail_lost_ack('mail-test-app','us','mail-test-grant');
 IF FOUND THEN RAISE EXCEPTION 'a fourth read was allowed'; END IF;
 IF facai.finish_mail_lost_ack('mail-test-app','us','mail-test-grant',j,2::smallint,'sent','thread') IS NOT NULL
   OR NOT EXISTS(SELECT FROM facai.background_jobs WHERE id=j AND status='blocked') THEN
   RAISE EXCEPTION 'superseded proof or a missing result changed send state';
 END IF;
 INSERT INTO facai.background_jobs
   (workspace_id,id,queue,job_type,subject_ref,dedupe_key,status,mail_evidence_next_at,created_at,payload)
 VALUES(ws,positive,'mail_send','mail.send','lost ack positive','lost-ack-positive','blocked',
   statement_timestamp()-interval '1 second',statement_timestamp()-interval '2 days',
   '{"app_id":"mail-test-app","region":"us","account_id":"mail-test-grant"}');
 -- An unavailable read leaves the three-inconclusive budget intact and
 -- durably defers the next HTTP read rather than scheduling it at one minute.
 SELECT evidence_attempt INTO STRICT claim FROM facai.claim_mail_lost_ack('mail-test-app','us','mail-test-grant');
 IF claim<>1 OR NOT facai.record_mail_lost_ack_read('mail-test-app','us','mail-test-grant',positive,claim,false,statement_timestamp()+interval '20 minutes') THEN
   RAISE EXCEPTION 'unavailable outcome could not be recorded';
 END IF;
 IF NOT EXISTS(SELECT FROM facai.background_jobs WHERE id=positive AND mail_evidence_inconclusive=0
                   AND mail_evidence_next_at=statement_timestamp()+interval '20 minutes') THEN
   RAISE EXCEPTION 'unavailable outcome shortened delay or consumed budget';
 END IF;
 UPDATE facai.background_jobs SET mail_evidence_next_at=statement_timestamp()-interval '1 second' WHERE id=positive;
 SELECT evidence_attempt INTO STRICT claim FROM facai.claim_mail_lost_ack('mail-test-app','us','mail-test-grant');
 IF claim<>2 THEN RAISE EXCEPTION 'new claim did not receive a new generation'; END IF;
 final_evidence := facai.finish_mail_lost_ack('mail-test-app','us','mail-test-grant',positive,claim,'sent','thread');
 IF final_evidence IS NULL THEN RAISE EXCEPTION 'positive proof was rejected'; END IF;
 IF NOT EXISTS(SELECT FROM facai.background_jobs WHERE id=positive AND status='succeeded'
                 AND mail_evidence_next_at IS NULL AND payload ? 'sent_copy_confirmed_at') THEN
   RAISE EXCEPTION 'positive proof failed to recover old queued job after a recent send';
 END IF;
 IF has_function_privilege('getrich_mail_app','facai.arm_mail_lost_ack(uuid,uuid)','EXECUTE')
   OR NOT has_function_privilege('getrich_mail_sync','facai.arm_mail_lost_ack(uuid,uuid)','EXECUTE') THEN
   RAISE EXCEPTION 'wrong worker privileges';
 END IF;
END
$test$;
