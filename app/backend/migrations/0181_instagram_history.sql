-- Same professional account may reconnect. Reply/quote authority and media
-- remain generation-specific in the existing Chat Core tables.
CREATE TABLE facai.chat_instagram_history (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  account_hash bytea NOT NULL CHECK (octet_length(account_hash) = 32),
  thread_hash bytea NOT NULL CHECK (octet_length(thread_hash) = 32),
  message_hash bytea NOT NULL CHECK (octet_length(message_hash) = 32),
  sent_ms bigint NOT NULL,
  sealed_message text,
  content_tag text,
  deleted boolean NOT NULL,
  was_backfilled boolean NOT NULL DEFAULT false,
  source_rank smallint NOT NULL CHECK (source_rank BETWEEN 0 AND 3),
  CHECK (deleted = (sealed_message IS NULL) AND deleted = (content_tag IS NULL)),
  PRIMARY KEY (workspace_id, connection_id, account_hash, thread_hash, message_hash),
  FOREIGN KEY (workspace_id, connection_id)
    REFERENCES facai.chat_connections(workspace_id, connection_id) ON DELETE CASCADE
);
-- A signed unsend may predate the transcript. Even a stale Graph response
-- after the upgrade must not put that content back into the archive.
INSERT INTO facai.chat_instagram_history
  (workspace_id,connection_id,account_hash,thread_hash,message_hash,sent_ms,deleted,source_rank)
SELECT DISTINCT s.workspace_id,s.connection_id,sha256(convert_to(c.provider_account_id,'UTF8')),
       s.thread_hash,s.message_hash,0,true,2
  FROM facai.chat_message_state s
  JOIN facai.chat_connections c USING (workspace_id,connection_id)
 WHERE c.provider='meta' AND c.channel='instagram' AND s.deleted;
CREATE INDEX chat_instagram_history_page ON facai.chat_instagram_history
  (workspace_id, connection_id, account_hash, thread_hash, sent_ms DESC, message_hash DESC)
  WHERE NOT deleted;
CREATE INDEX chat_instagram_history_epoch ON facai.chat_instagram_history
  (workspace_id, connection_id, account_hash, thread_hash)
  INCLUDE (deleted, was_backfilled) WHERE deleted OR was_backfilled;
REVOKE ALL ON facai.chat_instagram_history FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON facai.chat_instagram_history TO getrich_mail_app;
