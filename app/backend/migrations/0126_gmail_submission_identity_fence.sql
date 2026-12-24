-- A send is authorized at the same transaction boundary as the irreversible
-- submission fence, not at a potentially stale preflight before quota waits.
CREATE FUNCTION facai.gmail_begin_send_submission(
  job_ws uuid, job uuid, lease uuid, mailbox_ws uuid, mailbox uuid,
  expected_generation integer, grant_ref text, client_id text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  PERFORM 1 FROM facai.mail_accounts a
  JOIN facai.workspaces w ON w.id=a.workspace_id
  WHERE a.workspace_id=mailbox_ws AND a.id=mailbox AND w.slug='studio'
    AND a.connector='gmail' AND a.visibility='workspace' AND a.owner_user_id IS NULL
    AND a.disconnected_at IS NULL AND a.auth_status='active'
    AND a.auth_generation=expected_generation AND a.grant_id=grant_ref
    AND a.provider_application_id=client_id AND a.provider_region='google'
  FOR SHARE OF a;
  IF NOT FOUND THEN RETURN 'identity_changed'; END IF;

  UPDATE facai.background_jobs j SET mail_submission_started=true,mail_evidence_attempt=0,
    mail_evidence_next_at=clock_timestamp()+interval '15 seconds',
    payload=jsonb_set(j.payload,'{submissionPhase}',to_jsonb('submitting'::text)),
    updated_at=clock_timestamp()
  WHERE j.workspace_id=job_ws AND j.queue='mail_send' AND j.job_type='mail.send'
    AND j.id=job AND j.lease_token=lease AND j.status='running'
    AND j.lease_until>clock_timestamp() AND j.mail_submission_started IS FALSE
    AND j.payload->>'provider'='gmail' AND j.payload->>'accountGrant'=grant_ref
    AND coalesce(j.payload->>'accountUuid',mailbox::text)=mailbox::text
    AND coalesce(j.payload->>'authGeneration',expected_generation::text)=expected_generation::text
    AND coalesce(nullif(j.payload->>'app_id',''),client_id)=client_id;
  IF FOUND THEN RETURN 'started'; END IF;
  RETURN 'not_acquired';
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_begin_send_submission(uuid,uuid,uuid,uuid,uuid,integer,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_begin_send_submission(uuid,uuid,uuid,uuid,uuid,integer,text,text) TO getrich_mail_app,getrich_mail_sync;
