-- A revision invalidates a connection snapshot. A new credential cannot see the
-- previous generation's delivery evidence. No message bodies or raw events.
CREATE TABLE facai.chat_connection_changes (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (workspace_id, connection_id),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES facai.chat_connections(workspace_id, connection_id) ON DELETE CASCADE
);

CREATE TABLE facai.chat_message_state (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  auth_generation uuid NOT NULL,
  thread_hash bytea NOT NULL,
  message_hash bytea NOT NULL,
  delivery smallint NOT NULL DEFAULT 0 CHECK (delivery BETWEEN 0 AND 7),
  deleted boolean NOT NULL DEFAULT false,
  received boolean NOT NULL DEFAULT false,
  PRIMARY KEY (workspace_id, connection_id, auth_generation, thread_hash, message_hash),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES facai.chat_connections(workspace_id, connection_id) ON DELETE CASCADE
);

CREATE TABLE facai.chat_delivery_watermarks (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  auth_generation uuid NOT NULL,
  thread_hash bytea NOT NULL,
  delivered_ms bigint NOT NULL DEFAULT 0,
  read_ms bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, connection_id, auth_generation, thread_hash),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES facai.chat_connections(workspace_id, connection_id) ON DELETE CASCADE
);

REVOKE ALL ON facai.chat_connection_changes, facai.chat_message_state,
  facai.chat_delivery_watermarks FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON facai.chat_connection_changes, facai.chat_message_state,
  facai.chat_delivery_watermarks TO getrich_mail_app;
