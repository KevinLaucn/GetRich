-- A saved file belongs to the bound account. Rotating credentials or pausing
-- the same binding must not make it a temporary upload. Zernio credential
-- replacement also resets the scope explicitly in the settings transaction.
ALTER TABLE facai.chat_connections ADD COLUMN media_scope uuid NOT NULL DEFAULT gen_random_uuid();
CREATE FUNCTION facai.chat_media_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.workspace_id,OLD.provider,OLD.provider_integration_ref,OLD.channel,OLD.provider_account_id,
      OLD.native_account_ref,OLD.account_subject) IS DISTINCT FROM
     (NEW.workspace_id,NEW.provider,NEW.provider_integration_ref,NEW.channel,NEW.provider_account_id,
      NEW.native_account_ref,NEW.account_subject) THEN
    NEW.media_scope := gen_random_uuid();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_media_binding BEFORE UPDATE ON facai.chat_connections
  FOR EACH ROW EXECUTE FUNCTION facai.chat_media_binding();
REVOKE ALL ON FUNCTION facai.chat_media_binding() FROM PUBLIC;

-- An encrypted source is also the durable work item. A crashed worker's
-- lease becomes eligible again without keeping a database transaction open.
ALTER TABLE facai.chat_attachments
  ADD COLUMN archive_scope uuid,
  ADD COLUMN fetch_lease uuid,
  ADD COLUMN next_fetch_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN fetch_failures smallint NOT NULL DEFAULT 0;
-- Retired objects only need their storage key and lease for DELETE retries.
-- Release the message slot without replacing the 0169 ON CONFLICT index used
-- by servers still draining requests during the upgrade.
CREATE FUNCTION facai.chat_retire_media() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.remote_mid_hash := NULL;
  NEW.archive_scope := NULL;
  NEW.sealed_source := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_retire_media BEFORE INSERT OR UPDATE OF retiring ON facai.chat_attachments
  FOR EACH ROW WHEN (NEW.retiring AND NEW.remote_mid_hash IS NOT NULL)
  EXECUTE FUNCTION facai.chat_retire_media();
REVOKE ALL ON FUNCTION facai.chat_retire_media() FROM PUBLIC;
UPDATE facai.chat_attachments SET retiring=true, sealed_source=NULL
  WHERE remote_mid_hash IS NOT NULL AND (retiring OR object_key LIKE 'chat/v1/%');
ALTER TABLE facai.chat_attachments ADD CHECK (archive_scope IS NULL OR
  (remote_mid_hash IS NOT NULL AND content_sha IS NOT NULL AND sealed_source IS NULL
    AND message_id IS NULL AND visitor_hash IS NULL));
CREATE UNIQUE INDEX chat_media_archived ON facai.chat_attachments
  (workspace_id,connection_id,archive_scope,thread_key,remote_mid_hash,part)
  WHERE archive_scope IS NOT NULL AND NOT retiring;
ALTER TABLE facai.chat_message_state ADD COLUMN deleted_media_scope uuid;
CREATE INDEX chat_media_deleted ON facai.chat_message_state
  (workspace_id,connection_id,deleted_media_scope,thread_hash,message_hash) WHERE deleted;
CREATE INDEX chat_media_pending ON facai.chat_attachments(next_fetch_at, id)
  WHERE sealed_source IS NOT NULL AND content_sha IS NULL AND NOT retiring;

CREATE TABLE facai.chat_avatars (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  auth_generation uuid NOT NULL,
  id uuid NOT NULL,
  subject_hash bytea NOT NULL CHECK (octet_length(subject_hash)=32),
  object_key text NOT NULL,
  content_sha text,
  expires_at timestamptz NOT NULL,
  retiring boolean NOT NULL DEFAULT false,
  PRIMARY KEY(workspace_id,id),
  FOREIGN KEY(workspace_id,connection_id)
    REFERENCES facai.chat_connections(workspace_id,connection_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX chat_avatar_active ON facai.chat_avatars
  (workspace_id,connection_id,auth_generation,subject_hash) WHERE NOT retiring;
CREATE INDEX chat_avatar_expiry ON facai.chat_avatars(expires_at);
REVOKE ALL ON facai.chat_avatars FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.chat_avatars TO getrich_mail_app;
