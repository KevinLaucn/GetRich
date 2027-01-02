ALTER TABLE facai.routines ADD COLUMN activated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE facai.routine_runs
    DROP CONSTRAINT routine_runs_source_check,
    ADD COLUMN source_target jsonb,
    ADD CHECK (source IN ('manual','schedule','webhook','mail','chat')),
    ADD CHECK ((source IN ('mail','chat')) = (source_target IS NOT NULL));

-- Store only matches. The inbox pins the published version at ingestion; the
-- worker consumes the row and enqueues its first step in one transaction.
CREATE TABLE facai.routine_inbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    rule_id uuid NOT NULL,
    revision integer NOT NULL,
    source text NOT NULL CHECK (source IN ('mail','chat')),
    event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 256),
    input jsonb NOT NULL,
    target jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(rule_id, source, event_key),
    FOREIGN KEY (rule_id, revision) REFERENCES facai.routine_versions
);
CREATE INDEX routine_inbox_pending ON facai.routine_inbox(created_at, id);
REVOKE ALL ON facai.routine_inbox FROM PUBLIC;
-- FOR UPDATE SKIP LOCKED requires UPDATE on at least one column.
GRANT SELECT, DELETE, UPDATE(id) ON facai.routine_inbox TO getrich_mail_app;

CREATE FUNCTION facai.routine_mail_generation(ws uuid, acct uuid, msg uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT a.auth_generation FROM facai.mail_accounts a
  JOIN facai.mail_messages m ON m.workspace_id=a.workspace_id AND m.account_id=a.id
  WHERE a.workspace_id=ws AND a.id=acct AND a.connector='gmail'
    AND a.disconnected_at IS NULL AND a.auth_status='active'
    AND a.owner_user_id IS NULL AND a.visibility='workspace'
    AND m.id=msg AND m.deleted_at IS NULL AND m.direction='inbound'
$$;
REVOKE ALL ON FUNCTION facai.routine_mail_generation(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.routine_mail_generation(uuid,uuid,uuid) TO getrich_mail_app;

CREATE FUNCTION facai.stage_routine_message(
    ws uuid, owner_email text, kind text, event_id text, received timestamptz, payload jsonb, anchor jsonb
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  INSERT INTO facai.routine_inbox(rule_id,revision,source,event_key,input,target)
  SELECT r.id,v.revision,kind,event_id,payload,anchor
  FROM facai.routines r JOIN facai.routine_versions v
    ON v.rule_id=r.id AND v.revision=r.published_revision
  WHERE r.enabled AND r.workspace_id=ws AND r.account_subject=owner_email
    AND received >= r.activated_at
    AND v.definition #>> '{trigger,kind}' = kind
    AND (v.definition #>> '{trigger,sourceAccountId}' IS NULL
      OR v.definition #>> '{trigger,sourceAccountId}' = payload->>'sourceAccountId')
    AND (v.definition #>> '{trigger,channel}' IS NULL
      OR v.definition #>> '{trigger,channel}' = payload->>'channel')
  ON CONFLICT (rule_id,source,event_key) DO NOTHING
$$;
REVOKE ALL ON FUNCTION facai.stage_routine_message(uuid,text,text,text,timestamptz,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.stage_routine_message(uuid,text,text,text,timestamptz,jsonb,jsonb) TO getrich_mail_app;

-- The sync role has no read access to rules, scripts, tasks or other inbox entries.
CREATE FUNCTION facai.stage_routine_mail(
    ws uuid, owner_email text, event_id text, received timestamptz, payload jsonb,
    acct uuid, msg uuid, thread_ref uuid
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE generation integer;
BEGIN
  generation := facai.routine_mail_generation(ws,acct,msg);
  IF generation IS NOT NULL THEN
    PERFORM facai.stage_routine_message(ws,owner_email,'mail',event_id,received,payload,
      jsonb_build_object('accountId',acct,'messageId',msg,'threadId',thread_ref,
        'authGeneration',generation,'sourceAccountId',payload->>'sourceAccountId'));
  END IF;
END
$$;
REVOKE ALL ON FUNCTION facai.stage_routine_mail(uuid,text,text,timestamptz,jsonb,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.stage_routine_mail(uuid,text,text,timestamptz,jsonb,uuid,uuid,uuid)
  TO getrich_mail_sync, getrich_mail_app;
