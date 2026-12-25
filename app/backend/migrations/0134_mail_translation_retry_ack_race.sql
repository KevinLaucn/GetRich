-- Preserve retry intent when a translated result is visible before queue acknowledgment.
CREATE OR REPLACE FUNCTION facai.enqueue_mail_translation(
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
    -- The result commits before the worker acknowledges its queue lease.
    -- A deliberate retry must not be swallowed in that interval. A replacement
    -- job with no committed result still deduplicates repeated requests.
    IF current_translation.settings_revision = prefs.revision
      AND current_status IN ('pending','running')
      AND (NOT retry OR current_translation.result_job_id IS DISTINCT FROM current_translation.job_id) THEN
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
