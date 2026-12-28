-- Staged uploads and remote media references share the native attachment
-- registry. Only native messages reference chat_messages. Legacy rows stay valid.
ALTER TABLE facai.chat_attachments
  ALTER COLUMN message_id DROP NOT NULL,
  ADD COLUMN connection_id uuid,
  ADD COLUMN auth_generation uuid,
  ADD COLUMN thread_key text,
  ADD COLUMN visitor_hash text,
  ADD COLUMN remote_mid_hash bytea,
  ADD COLUMN send_request uuid,
  ADD COLUMN part integer NOT NULL DEFAULT 0,
  ADD COLUMN media_type text,
  ADD COLUMN content_sha text,
  ADD COLUMN width integer,
  ADD COLUMN height integer,
  ADD COLUMN sealed_source text,
  ADD COLUMN expires_at timestamptz,
  ADD COLUMN retiring boolean NOT NULL DEFAULT false,
  ADD FOREIGN KEY (workspace_id,connection_id)
    REFERENCES facai.chat_connections(workspace_id,connection_id) ON DELETE RESTRICT,
  ADD CHECK ((connection_id IS NULL AND message_id IS NOT NULL) OR
    (connection_id IS NOT NULL AND auth_generation IS NOT NULL AND media_type IS NOT NULL
      AND (thread_key IS NOT NULL OR visitor_hash IS NOT NULL)
      AND (message_id IS NOT NULL OR expires_at IS NOT NULL)
      AND (message_id IS NULL OR remote_mid_hash IS NULL)));
CREATE UNIQUE INDEX chat_attachment_remote ON facai.chat_attachments
  (workspace_id,connection_id,auth_generation,thread_key,remote_mid_hash,part)
  WHERE remote_mid_hash IS NOT NULL;
CREATE INDEX chat_attachment_native ON facai.chat_attachments(workspace_id,message_id);
CREATE INDEX chat_attachment_expiry ON facai.chat_attachments(expires_at) WHERE expires_at IS NOT NULL;
