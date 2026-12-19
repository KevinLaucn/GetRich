-- Translation is derived mail content. Never persist source text in job payloads.
CREATE TABLE facai.mail_translation_preferences (
  subject text PRIMARY KEY CHECK (subject ~ '^(local-preview|production-admin):[^@[:space:]]+@[^@[:space:]]+$' AND length(subject) <= 271),
  enabled boolean NOT NULL,
  mode text NOT NULL CHECK (mode IN ('manual','automatic')),
  provider text NOT NULL CHECK (provider IN ('google','ai')),
  target_language text NOT NULL CHECK (target_language ~ '^[a-zA-Z][a-zA-Z0-9_-]{0,15}$'),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  auto_since timestamptz,
  CHECK ((auto_since IS NOT NULL) = (enabled AND mode = 'automatic'))
);

-- NULL is the version for bodies already archived before this migration.
-- Re-observing the same body never invalidates an existing translation.
ALTER TABLE facai.mail_message_bodies ADD COLUMN translation_revision uuid;
CREATE FUNCTION facai.set_mail_translation_revision()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'INSERT' OR OLD.original_body IS DISTINCT FROM NEW.original_body THEN
    NEW.translation_revision := gen_random_uuid();
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER mail_translation_body_revision
  BEFORE INSERT OR UPDATE OF original_body ON facai.mail_message_bodies
  FOR EACH ROW EXECUTE FUNCTION facai.set_mail_translation_revision();

CREATE TABLE facai.mail_translations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  message_id uuid NOT NULL,
  subject text NOT NULL REFERENCES facai.mail_translation_preferences(subject) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('google','ai')),
  target_language text NOT NULL,
  source_revision uuid,
  settings_revision uuid NOT NULL,
  job_id uuid NOT NULL,
  automatic boolean NOT NULL,
  translated_text text CHECK (octet_length(translated_text) BETWEEN 1 AND 131072),
  result_job_id uuid,
  UNIQUE (workspace_id,account_id,message_id,subject,provider,target_language),
  FOREIGN KEY (workspace_id,account_id,message_id)
    REFERENCES facai.mail_message_bodies(workspace_id,account_id,message_id) ON DELETE CASCADE
);
REVOKE ALL ON facai.mail_translation_preferences, facai.mail_translations FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON facai.mail_translation_preferences TO getrich_mail_app;

CREATE FUNCTION facai.mail_translation_eligible(ws uuid, acct uuid, mid uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT NOT EXISTS (
    SELECT 1 FROM facai.mail_message_folders mf
    JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(mf.workspace_id,mf.account_id,mf.folder_id)
    WHERE (mf.workspace_id,mf.account_id,mf.message_id)=(ws,acct,mid)
      AND (upper(f.external_id) IN ('DRAFT','DRAFTS','SENT','SPAM','JUNK','TRASH')
           OR f.attributes && ARRAY[E'\\drafts',E'\\sent',E'\\junk',E'\\trash'])
  )
$fn$;

CREATE FUNCTION facai.enqueue_mail_translation(
  ws uuid, acct uuid, mid uuid, actor text, src uuid, is_auto boolean, retry boolean
)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  prefs facai.mail_translation_preferences%ROWTYPE;
  current_translation facai.mail_translations%ROWTYPE;
  current_status text;
  new_job_id uuid := gen_random_uuid();
BEGIN
  SELECT p.* INTO prefs FROM facai.mail_translation_preferences p
    WHERE p.subject=actor AND p.enabled AND (NOT is_auto OR p.mode='automatic')
    FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  -- Serialize automatic/manual enqueue for the same logical translation. Keep the previous
  -- good text on a deliberate retry, but never serve it for a changed original body.
  PERFORM pg_advisory_xact_lock(hashtextextended(ws::text || acct::text || mid::text || actor, 191));
  SELECT t.* INTO current_translation FROM facai.mail_translations t
    WHERE (t.workspace_id,t.account_id,t.message_id,t.subject,t.provider,t.target_language)
       = (ws,acct,mid,actor,prefs.provider,prefs.target_language)
    FOR UPDATE;
  IF FOUND AND current_translation.source_revision IS NOT DISTINCT FROM src THEN
    IF is_auto THEN RETURN; END IF;
    SELECT j.status INTO current_status FROM facai.background_jobs j
      WHERE (j.workspace_id,j.id)=('00000000-0000-0000-0000-000000000001',current_translation.job_id);
    IF current_translation.settings_revision = prefs.revision AND current_status IN ('pending','running') THEN
      RETURN;
    END IF;
    IF NOT retry AND (current_status IN ('failed','blocked') OR current_translation.translated_text IS NOT NULL)
      AND current_translation.settings_revision = prefs.revision THEN RETURN; END IF;
  END IF;

  INSERT INTO facai.mail_translations AS t
    (workspace_id,account_id,message_id,subject,provider,target_language,source_revision,settings_revision,job_id,automatic)
    VALUES (ws,acct,mid,actor,prefs.provider,prefs.target_language,src,prefs.revision,new_job_id,is_auto)
  ON CONFLICT (workspace_id,account_id,message_id,subject,provider,target_language) DO UPDATE SET
    translated_text = CASE WHEN t.source_revision IS NOT DISTINCT FROM excluded.source_revision
                      THEN t.translated_text END,
    result_job_id = NULL,
    source_revision=excluded.source_revision, settings_revision=excluded.settings_revision,
    job_id=excluded.job_id, automatic=excluded.automatic
  RETURNING t.* INTO current_translation;

  INSERT INTO facai.background_jobs (workspace_id,id,queue,job_type,subject_ref,dedupe_key,max_attempts)
    VALUES ('00000000-0000-0000-0000-000000000001',new_job_id,'mail_translation','translate_mail',
      current_translation.id::text,new_job_id::text,4);
  PERFORM pg_notify('getrich_job_mail_translation','');
END
$fn$;

CREATE FUNCTION facai.enqueue_automatic_mail_translation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  actor text;
BEGIN
  -- Deferred to commit so the archive's final folder labels are visible. No historical
  -- sweep can enqueue mail dated before the switch was enabled, even on first import.
  FOR actor IN
    SELECT p.subject FROM facai.mail_translation_preferences p
    JOIN facai.mail_messages m
      ON (m.workspace_id,m.account_id,m.id)=(NEW.workspace_id,NEW.account_id,NEW.message_id)
    JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(m.workspace_id,m.account_id)
    JOIN facai.workspaces w ON w.id=m.workspace_id
    WHERE p.enabled AND p.mode='automatic' AND m.message_at>=p.auto_since
      AND m.message_at<=statement_timestamp()+interval '5 minutes'
      AND m.direction='inbound' AND m.deleted_at IS NULL AND length(btrim(NEW.original_body))>0
      AND w.slug='studio' AND a.connector='nylas' AND a.provider_application_id IS NOT NULL
      AND a.visibility='workspace' AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL
      AND facai.mail_translation_eligible(NEW.workspace_id,NEW.account_id,NEW.message_id)
  LOOP
    PERFORM facai.enqueue_mail_translation(NEW.workspace_id,NEW.account_id,NEW.message_id,
      actor,NEW.translation_revision,true,false);
  END LOOP;
  RETURN NULL;
END
$fn$;
CREATE CONSTRAINT TRIGGER mail_translation_new_inbound
  AFTER INSERT ON facai.mail_message_bodies DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION facai.enqueue_automatic_mail_translation();

CREATE FUNCTION facai.request_local_mail_translation(
  app_id text, region text, grant_ref text, thread_ref text, message_ref text,
  actor text, retry boolean
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  src record;
BEGIN
  SELECT m.workspace_id, m.account_id, m.id, b.translation_revision INTO src
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    JOIN facai.mail_messages m USING (workspace_id,account_id)
    JOIN facai.mail_threads th ON (th.workspace_id,th.account_id,th.id)=(m.workspace_id,m.account_id,m.thread_id)
    JOIN facai.mail_message_bodies b ON (b.workspace_id,b.account_id,b.message_id)=(m.workspace_id,m.account_id,m.id)
    WHERE m.external_id=message_ref AND th.external_id=thread_ref AND m.deleted_at IS NULL
    FOR SHARE OF b;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM facai.enqueue_mail_translation(src.workspace_id,src.account_id,src.id,
    actor,src.translation_revision,false,retry);
  RETURN true;
END
$fn$;

CREATE FUNCTION facai.read_local_mail_translation(
  app_id text, region text, grant_ref text, thread_ref text, message_ref text, actor text
)
RETURNS TABLE(status text, translated_text text, error_code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT CASE
    WHEN t.result_job_id=t.job_id OR (t.settings_revision<>p.revision AND t.translated_text IS NOT NULL) THEN 'ready'
    WHEN t.settings_revision<>p.revision THEN 'missing'
    WHEN j.status IN ('pending','running') THEN 'pending'
    WHEN j.status IN ('failed','blocked','cancelled') THEN 'failed'
    ELSE 'missing' END,
    t.translated_text,
    CASE WHEN t.settings_revision=p.revision AND t.result_job_id IS DISTINCT FROM t.job_id
           AND j.status IN ('pending','failed','blocked','cancelled')
      THEN (SELECT r.error_code FROM facai.background_job_runs r
            WHERE (r.workspace_id,r.job_id)=(j.workspace_id,j.id)
            ORDER BY r.attempt DESC LIMIT 1) END
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  JOIN facai.mail_threads th ON (th.workspace_id,th.account_id,th.id)=(m.workspace_id,m.account_id,m.thread_id)
  JOIN facai.mail_message_bodies b ON (b.workspace_id,b.account_id,b.message_id)=(m.workspace_id,m.account_id,m.id)
  JOIN facai.mail_translations t ON (t.workspace_id,t.account_id,t.message_id)=(m.workspace_id,m.account_id,m.id)
  JOIN facai.mail_translation_preferences p ON (p.subject,p.provider,p.target_language)=(t.subject,t.provider,t.target_language)
  JOIN facai.background_jobs j ON j.workspace_id='00000000-0000-0000-0000-000000000001' AND j.id=t.job_id
  WHERE m.external_id=message_ref AND th.external_id=thread_ref AND m.deleted_at IS NULL
    AND p.subject=actor AND p.enabled AND t.source_revision IS NOT DISTINCT FROM b.translation_revision
$fn$;

CREATE FUNCTION facai.local_mail_translation_job_source(
  ref uuid, job uuid, token uuid, actor text, app_id text, region text
)
RETURNS TABLE(provider text, target_language text, body text, done boolean, too_large boolean, automatic boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT t.provider,t.target_language,
    CASE WHEN octet_length(b.original_body)<=262144 THEN b.original_body END,
    coalesce(t.result_job_id=t.job_id,false),octet_length(b.original_body)>262144,t.automatic
  FROM facai.mail_translations t
  JOIN facai.mail_translation_preferences p ON p.subject=t.subject AND p.revision=t.settings_revision
  JOIN facai.mail_message_bodies b USING (workspace_id,account_id,message_id)
  JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.id)=(t.workspace_id,t.account_id,t.message_id)
  JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(t.workspace_id,t.account_id)
  JOIN facai.workspaces w ON w.id=a.workspace_id
  JOIN facai.background_jobs j ON j.workspace_id='00000000-0000-0000-0000-000000000001' AND j.id=t.job_id
  WHERE t.id=ref AND t.job_id=job AND t.subject=actor AND j.queue='mail_translation'
    AND j.status='running' AND j.lease_token=token AND j.lease_until>statement_timestamp()
    AND p.enabled AND (NOT t.automatic OR (
      p.mode='automatic' AND m.direction='inbound' AND m.message_at>=p.auto_since
      AND facai.mail_translation_eligible(t.workspace_id,t.account_id,t.message_id)))
    AND t.source_revision IS NOT DISTINCT FROM b.translation_revision AND m.deleted_at IS NULL
    AND w.slug='studio' AND a.connector='nylas' AND a.visibility='workspace'
    AND a.owner_user_id IS NULL AND a.disconnected_at IS NULL
    AND a.provider_application_id=app_id AND a.provider_region=region
$fn$;

CREATE FUNCTION facai.finish_local_mail_translation(
  ref uuid, job uuid, token uuid, actor text, app_id text, region text, result text
)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH alive AS (
    SELECT 1 FROM facai.local_mail_translation_job_source(ref,job,token,actor,app_id,region)
    WHERE NOT done
  ), saved AS (
    UPDATE facai.mail_translations t SET translated_text=result, result_job_id=job
    WHERE t.id=ref AND t.job_id=job AND EXISTS (SELECT 1 FROM alive)
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM saved)
$fn$;

REVOKE ALL ON FUNCTION facai.set_mail_translation_revision(),
  facai.mail_translation_eligible(uuid,uuid,uuid),
  facai.enqueue_mail_translation(uuid,uuid,uuid,text,uuid,boolean,boolean),
  facai.enqueue_automatic_mail_translation(),
  facai.request_local_mail_translation(text,text,text,text,text,text,boolean),
  facai.read_local_mail_translation(text,text,text,text,text,text),
  facai.local_mail_translation_job_source(uuid,uuid,uuid,text,text,text),
  facai.finish_local_mail_translation(uuid,uuid,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  facai.request_local_mail_translation(text,text,text,text,text,text,boolean),
  facai.read_local_mail_translation(text,text,text,text,text,text),
  facai.local_mail_translation_job_source(uuid,uuid,uuid,text,text,text),
  facai.finish_local_mail_translation(uuid,uuid,uuid,text,text,text,text) TO getrich_mail_app;
