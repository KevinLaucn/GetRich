-- Keep the bounded read-back budget separate from successfully observed
-- inconclusive evidence. Existing reads are conservatively counted; already
-- exhausted legacy work is not silently armed again.
ALTER TABLE facai.background_jobs
  ADD COLUMN mail_evidence_inconclusive smallint NOT NULL DEFAULT 0,
  ADD COLUMN mail_evidence_open boolean NOT NULL DEFAULT false;

UPDATE facai.background_jobs
 SET mail_evidence_inconclusive=LEAST(mail_evidence_attempt,3)
 WHERE job_type='mail.send' AND mail_evidence_attempt>0;

CREATE OR REPLACE FUNCTION facai.claim_mail_lost_ack(app_id text, region text, grant_ref text)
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
     AND j.mail_evidence_attempt<9 AND j.mail_evidence_inconclusive<3
     -- The cutoff starts when the actual attempt becomes ambiguous, not
     -- when a job entered the queue (which can wait during outages).
     AND j.updated_at>=statement_timestamp()-interval '1 day'
   ORDER BY j.mail_evidence_next_at,j.id
   LIMIT 1 FOR UPDATE SKIP LOCKED
 )
 UPDATE facai.background_jobs j SET
   mail_evidence_attempt=j.mail_evidence_attempt+1,
   mail_evidence_open=true,
   -- Conservative crash-only fallback; the HTTP timeout is eight seconds.
   mail_evidence_next_at=CASE WHEN j.mail_evidence_attempt<8
      THEN statement_timestamp()+interval '3 minutes' END
 FROM due d WHERE (j.workspace_id,j.id)=(d.workspace_id,d.id)
 RETURNING j.id,j.mail_evidence_attempt,j.created_at
$fn$;

CREATE OR REPLACE FUNCTION facai.finish_mail_lost_ack(
 app_id text, region text, grant_ref text, target uuid, proof_attempt smallint,
 message_id text, thread_id text
)
RETURNS jsonb LANGUAGE sql SET search_path=pg_catalog AS $fn$
 WITH accepted AS (
   UPDATE facai.background_jobs j SET status='succeeded',
     updated_at=statement_timestamp(), mail_evidence_next_at=NULL, mail_evidence_open=false,
     payload=(j.payload-'payload')||jsonb_build_object(
       'provider_message_id',message_id,'provider_thread_id',thread_id,
       'sent_copy_confirmed_at',statement_timestamp(),'recovered_send_receipt',true)
   WHERE j.workspace_id='00000000-0000-0000-0000-000000000001'
     AND j.id=target AND j.queue='mail_send' AND j.job_type='mail.send' AND j.status='blocked'
     AND (j.payload->>'app_id',j.payload->>'region',j.payload->>'account_id')=(app_id,region,grant_ref)
     AND NOT (j.payload ? 'provider_message_id')
     AND j.mail_evidence_open AND j.mail_evidence_attempt=proof_attempt AND proof_attempt BETWEEN 1 AND 9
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

-- A successful nonproof, an unavailable read, and a permanent failure are
-- distinct outcomes. None authorizes replaying the original provider POST.
CREATE FUNCTION facai.record_mail_lost_ack_read(
 app_id text, region text, grant_ref text, target uuid, proof_attempt smallint,
 inconclusive boolean, retry_at timestamptz
)
RETURNS boolean LANGUAGE sql SET search_path=pg_catalog AS $fn$
 WITH changed AS (
   UPDATE facai.background_jobs j SET
     mail_evidence_open=false,
     mail_evidence_inconclusive=j.mail_evidence_inconclusive+inconclusive::integer,
     mail_evidence_next_at=CASE
       WHEN j.mail_evidence_attempt>=9
         OR j.mail_evidence_inconclusive+inconclusive::integer>=3 THEN NULL
       WHEN inconclusive THEN
         CASE j.mail_evidence_inconclusive
           WHEN 0 THEN statement_timestamp()+interval '1 minute'
           ELSE statement_timestamp()+interval '5 minutes'
         END
       WHEN retry_at>=statement_timestamp() AND retry_at<=j.updated_at+interval '1 day'
         THEN retry_at
       ELSE NULL END
   WHERE j.workspace_id='00000000-0000-0000-0000-000000000001'
     AND j.id=target AND j.queue='mail_send' AND j.job_type='mail.send' AND j.status='blocked'
     AND (j.payload->>'app_id',j.payload->>'region',j.payload->>'account_id')=(app_id,region,grant_ref)
     AND NOT (j.payload ? 'provider_message_id')
     AND j.mail_evidence_open AND j.mail_evidence_attempt=proof_attempt
   RETURNING 1
 )
 SELECT EXISTS(SELECT FROM changed)
$fn$;

REVOKE ALL ON FUNCTION facai.record_mail_lost_ack_read(text,text,text,uuid,smallint,boolean,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.record_mail_lost_ack_read(text,text,text,uuid,smallint,boolean,timestamptz) TO getrich_mail_sync;
