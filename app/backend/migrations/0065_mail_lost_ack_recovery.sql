-- Read-only recovery scheduling is stored beside the send, not in a second
-- outbox. Only a job explicitly armed before a Gmail submission is eligible.
ALTER TABLE facai.background_jobs
  ADD COLUMN mail_evidence_next_at timestamptz,
  ADD COLUMN mail_evidence_attempt smallint NOT NULL DEFAULT 0;

CREATE INDEX mail_send_lost_ack_due
ON facai.background_jobs ((payload->>'app_id'),(payload->>'region'),(payload->>'account_id'),mail_evidence_next_at,id)
WHERE queue='mail_send' AND job_type='mail.send' AND status='blocked' AND mail_evidence_next_at IS NOT NULL;

CREATE FUNCTION facai.arm_mail_lost_ack(target uuid, token uuid)
RETURNS boolean LANGUAGE sql SET search_path=pg_catalog AS $fn$
  WITH armed AS (
    UPDATE facai.background_jobs SET
      mail_evidence_next_at=statement_timestamp()+interval '15 seconds',
      mail_evidence_attempt=0
    WHERE workspace_id='00000000-0000-0000-0000-000000000001'
      AND id=target AND queue='mail_send' AND job_type='mail.send'
      AND status='running' AND lease_token=token AND lease_until>statement_timestamp()
    RETURNING 1
  )
  SELECT EXISTS(SELECT FROM armed)
$fn$;

CREATE FUNCTION facai.claim_mail_lost_ack(app_id text, region text, grant_ref text)
RETURNS TABLE (id uuid, evidence_attempt smallint, created_at timestamptz)
LANGUAGE sql SET search_path=pg_catalog AS $fn$
 WITH due AS (
   SELECT j.workspace_id,j.id
   FROM facai.background_jobs j
   WHERE j.workspace_id='00000000-0000-0000-0000-000000000001'
     AND j.queue='mail_send' AND j.job_type='mail.send' AND j.status='blocked'
     AND (j.payload->>'app_id',j.payload->>'region',j.payload->>'account_id')=(app_id,region,grant_ref)
     AND NOT (j.payload ? 'provider_message_id')
     AND j.mail_evidence_next_at<=statement_timestamp()
     AND j.mail_evidence_attempt<3
     -- The cutoff starts when the actual attempt becomes ambiguous, not
     -- when a job entered the queue (which can wait during outages).
     AND j.updated_at>=statement_timestamp()-interval '1 day'
   ORDER BY j.mail_evidence_next_at,j.id
   LIMIT 1 FOR UPDATE SKIP LOCKED
 )
 UPDATE facai.background_jobs j SET
   mail_evidence_attempt=j.mail_evidence_attempt+1,
   mail_evidence_next_at=CASE j.mail_evidence_attempt
     WHEN 0 THEN statement_timestamp()+interval '1 minute'
     WHEN 1 THEN statement_timestamp()+interval '5 minutes'
     ELSE NULL END
 FROM due d WHERE (j.workspace_id,j.id)=(d.workspace_id,d.id)
 RETURNING j.id,j.mail_evidence_attempt,j.created_at
$fn$;

CREATE FUNCTION facai.finish_mail_lost_ack(
 app_id text, region text, grant_ref text, target uuid, proof_attempt smallint,
 message_id text, thread_id text
)
RETURNS jsonb LANGUAGE sql SET search_path=pg_catalog AS $fn$
 WITH accepted AS (
   UPDATE facai.background_jobs j SET status='succeeded',
     updated_at=statement_timestamp(), mail_evidence_next_at=NULL,
     payload=(j.payload-'payload')||jsonb_build_object(
       'provider_message_id',message_id,'provider_thread_id',thread_id,
       'sent_copy_confirmed_at',statement_timestamp(),'recovered_send_receipt',true)
   WHERE j.workspace_id='00000000-0000-0000-0000-000000000001'
     AND j.id=target AND j.queue='mail_send' AND j.job_type='mail.send' AND j.status='blocked'
     AND (j.payload->>'app_id',j.payload->>'region',j.payload->>'account_id')=(app_id,region,grant_ref)
     AND NOT (j.payload ? 'provider_message_id')
     AND j.mail_evidence_attempt=proof_attempt AND proof_attempt BETWEEN 1 AND 3
     AND length(message_id) BETWEEN 1 AND 512 AND length(thread_id) BETWEEN 1 AND 512
   RETURNING j.workspace_id,j.id,j.attempts,j.payload
 ), finished AS (
   UPDATE facai.background_job_runs r SET error_code=
     CASE WHEN a.payload ? 'archive_target' THEN 'mail_sent_archive_failed' END
   FROM accepted a WHERE (r.workspace_id,r.job_id,r.attempt)=(a.workspace_id,a.id,a.attempts)
 )
 SELECT jsonb_build_object(
   'preparedDigest',payload->>'prepared_digest',
   'replyIntent',CASE WHEN payload ? 'source_thread' THEN payload->>'request_key' END
 )
 FROM accepted
$fn$;

REVOKE ALL ON FUNCTION facai.arm_mail_lost_ack(uuid,uuid),
 facai.claim_mail_lost_ack(text,text,text),
 facai.finish_mail_lost_ack(text,text,text,uuid,smallint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.arm_mail_lost_ack(uuid,uuid),
 facai.claim_mail_lost_ack(text,text,text),
 facai.finish_mail_lost_ack(text,text,text,uuid,smallint,text,text) TO getrich_mail_sync;
