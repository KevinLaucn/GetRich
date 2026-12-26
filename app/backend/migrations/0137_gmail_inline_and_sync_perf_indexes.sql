-- Repair historical non-image inline metadata and index unresolved Gmail messages.
-- No historical body refetch: targeted opt-in repair requires separate validation.

CREATE OR REPLACE FUNCTION facai.is_inline_only_archived_mail_part(
  disposition text, inline_flag boolean, cid text
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $fn$
  WITH part AS (
    SELECT lower(btrim(split_part(coalesce(disposition,''),';',1))) AS disposition_kind,
           btrim(btrim(coalesce(cid,'')),'<>') AS content_id
  )
  SELECT char_length(content_id) BETWEEN 1 AND 256
    AND content_id !~ '[^[:alnum:]_.@+-]'
    AND disposition_kind <> 'attachment'
    AND (inline_flag IS TRUE OR (inline_flag IS NULL AND disposition_kind = 'inline'))
  FROM part
$fn$;
REVOKE ALL ON FUNCTION facai.is_inline_only_archived_mail_part(text,boolean,text) FROM PUBLIC;

-- Historic rows normalized by older parsers may label a PDF or another
-- non-image/unknown file as inline. Correct metadata, never mail bodies.
UPDATE facai.mail_attachments
SET is_inline = false
WHERE is_inline IS DISTINCT FROM false
  AND lower(btrim(coalesce(mime_type, ''))) NOT LIKE 'image/%';

CREATE INDEX IF NOT EXISTS gmail_bad_messages_unresolved_idx
  ON facai.gmail_bad_messages (workspace_id, account_id, notify_on_repair DESC, last_failed_at ASC)
  WHERE resolved_at IS NULL;
