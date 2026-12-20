-- Cache only each exact provider-confirmed message. A sibling received after
-- the provider listing is not covered by the operation, even in the same thread.
CREATE FUNCTION facai.patch_verified_mail_archive_members(
  app_id text, region text, grant_ref text, provider_thread text,
  source_folder text, destination_folder text, proofs jsonb
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE ws uuid; acct uuid; row_ref uuid; dest uuid; gmail boolean;
BEGIN
  SELECT a.workspace_id,a.account_id INTO ws,acct
  FROM facai.local_tracking_account(app_id,region,grant_ref) a;
  IF NOT FOUND OR jsonb_typeof(proofs) IS DISTINCT FROM 'array'
    OR jsonb_array_length(proofs) NOT BETWEEN 1 AND 1050
    OR length(coalesce(source_folder,'')) NOT BETWEEN 1 AND 1024
    OR destination_folder=source_folder THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text,114));
  SELECT lower(a.provider) IN ('gmail','google') INTO gmail
  FROM facai.mail_accounts a WHERE (a.workspace_id,a.id)=(ws,acct)
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility='workspace'
    AND (a.connector,a.provider_application_id,a.provider_region,a.grant_id)=('nylas',app_id,region,grant_ref)
  FOR KEY SHARE OF a;
  IF NOT FOUND OR (destination_folder IS NULL AND gmail IS DISTINCT FROM true) THEN RETURN; END IF;

  IF destination_folder IS NOT NULL THEN
    INSERT INTO facai.mail_folders AS f (workspace_id,account_id,external_id,name,attributes)
    VALUES (ws,acct,destination_folder,destination_folder,ARRAY[E'\\archive'])
    ON CONFLICT (workspace_id,account_id,external_id) DO UPDATE
    SET attributes=array_append(f.attributes,E'\\archive')
    WHERE NOT E'\\archive'=ANY(f.attributes);
    SELECT id INTO STRICT dest FROM facai.mail_folders f
    WHERE (f.workspace_id,f.account_id,f.external_id)=(ws,acct,destination_folder);
  END IF;

  FOR row_ref IN
    UPDATE facai.mail_messages m SET provider_observed_at=p.observed_at
    FROM facai.mail_threads t, (
      SELECT id,max(observed_at) AS observed_at
      FROM jsonb_to_recordset(proofs) AS x(id text, observed_at timestamptz)
      WHERE length(id) BETWEEN 1 AND 1024 AND observed_at IS NOT NULL
      GROUP BY id
    ) p
    WHERE (m.workspace_id,m.account_id,m.thread_id)=(t.workspace_id,t.account_id,t.id)
      AND (m.workspace_id,m.account_id,m.external_id)=(ws,acct,p.id)
      AND t.external_id=provider_thread AND m.deleted_at IS NULL
      AND (m.provider_observed_at IS NULL OR m.provider_observed_at<=p.observed_at)
    RETURNING m.id
  LOOP
    DELETE FROM facai.mail_message_folders l USING facai.mail_folders f
    WHERE (l.workspace_id,l.account_id,l.folder_id)=(f.workspace_id,f.account_id,f.id)
      AND (l.workspace_id,l.account_id,l.message_id)=(ws,acct,row_ref)
      AND (f.external_id=source_folder OR (gmail AND f.external_id='INBOX'));
    IF dest IS NOT NULL THEN
      INSERT INTO facai.mail_message_folders (workspace_id,account_id,message_id,folder_id)
      VALUES (ws,acct,row_ref,dest) ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
END
$fn$;

-- An unreadable suspect must not block inspection of other missing IDs.
-- Explicitly retain it and retry a full scan; never infer deletion from that error.
CREATE FUNCTION facai.page_local_mail_archive_missing(
  app_id text, region text, grant_ref text, sweep timestamptz, after_ref text
)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT m.external_id FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  WHERE m.deleted_at IS NULL AND m.provider_observed_at < sweep
    AND (m.archive_seen_at IS NULL OR m.archive_seen_at < sweep)
    AND (after_ref IS NULL OR m.external_id>after_ref)
  ORDER BY m.external_id LIMIT 10
$fn$;

REVOKE ALL ON FUNCTION facai.patch_verified_mail_archive_members(text,text,text,text,text,text,jsonb),
  facai.page_local_mail_archive_missing(text,text,text,timestamptz,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.patch_verified_mail_archive_members(text,text,text,text,text,text,jsonb)
  TO getrich_mail_app,getrich_mail_sync;
GRANT EXECUTE ON FUNCTION facai.page_local_mail_archive_missing(text,text,text,timestamptz,text)
  TO getrich_mail_sync;
