-- Stars are workspace inbox metadata. A new authorization cannot inherit them.
CREATE TABLE facai.chat_thread_stars (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  auth_generation uuid NOT NULL,
  thread_hash bytea NOT NULL CHECK (octet_length(thread_hash) = 32),
  PRIMARY KEY (workspace_id, connection_id, auth_generation, thread_hash),
  FOREIGN KEY (workspace_id, connection_id)
    REFERENCES facai.chat_connections(workspace_id, connection_id) ON DELETE CASCADE
);
REVOKE ALL ON facai.chat_thread_stars FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON facai.chat_thread_stars TO getrich_mail_app;
