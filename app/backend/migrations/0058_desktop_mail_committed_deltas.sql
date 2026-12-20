-- All service writers take the existing mailbox ingestion lock (114)
-- before touching projection rows or the semantic clock. In particular the
-- folder discovery and custom-subject paths must use the same order.
CREATE OR REPLACE FUNCTION facai.save_local_mail_folder_roles(app_id text, region text, grant_ref text, folders jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE ws uuid; acct uuid;
BEGIN
  SELECT a.workspace_id,a.account_id INTO ws,acct
  FROM facai.local_tracking_account(app_id,region,grant_ref) a;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text,114));
  INSERT INTO facai.mail_folders AS f (workspace_id,account_id,external_id,name,attributes)
  SELECT ws,acct,x.id,x.id,x.attributes
  FROM jsonb_to_recordset(folders) AS x(id text,attributes text[])
  WHERE length(x.id) BETWEEN 1 AND 1024 AND cardinality(x.attributes)>0
  ON CONFLICT (workspace_id,account_id,external_id) DO UPDATE SET attributes=excluded.attributes
  WHERE f.attributes IS DISTINCT FROM excluded.attributes;
END
$fn$;

CREATE OR REPLACE FUNCTION facai.rename_local_mail_conversation(
  app_id text,
  region text,
  grant_ref text,
  conversation_ref uuid,
  next_subject text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  cleaned text := nullif(btrim(coalesce(next_subject, '')), '');
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;

  IF cleaned IS NOT NULL AND length(cleaned) > 1024 THEN
    RAISE EXCEPTION 'Invalid custom subject';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  UPDATE facai.mail_conversations
  SET custom_subject = cleaned, updated_at = now()
  WHERE (workspace_id, account_id, id) = (ws, acct, conversation_ref);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conversation not found';
  END IF;

  RETURN facai.get_local_mail_conversation_meta(app_id, region, grant_ref, conversation_ref::text);
END
$fn$;

-- Provider observed_at and last-seen timestamps are ingestion ordering and
-- must not be used as client change cursors. Each mailbox has an MVCC-visible
-- clock. A writer advances it in the same transaction as its projection, so
-- concurrent readers observe both or neither, never an uncommitted revision.
CREATE TABLE facai.desktop_mail_clock (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  changed_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id,account_id),
  FOREIGN KEY (workspace_id,account_id) REFERENCES facai.mail_accounts(workspace_id,id) ON DELETE CASCADE
);
REVOKE ALL ON facai.desktop_mail_clock FROM PUBLIC;
ALTER TABLE facai.mail_messages ADD COLUMN desktop_changed_at timestamptz;

-- Replay historical rows once so installed clients cross the transport's
-- old wall-clock watermark and discover semantic state already persisted.
INSERT INTO facai.desktop_mail_clock
SELECT DISTINCT workspace_id, account_id, statement_timestamp() FROM facai.mail_messages;
UPDATE facai.mail_messages m SET desktop_changed_at=c.changed_at
FROM facai.desktop_mail_clock c WHERE (c.workspace_id,c.account_id)=(m.workspace_id,m.account_id);
CREATE INDEX mail_messages_desktop_delta
  ON facai.mail_messages(workspace_id,account_id,desktop_changed_at,id);

CREATE FUNCTION facai.next_desktop_mail_change(ws uuid, acct uuid)
RETURNS timestamptz LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  INSERT INTO facai.desktop_mail_clock AS c VALUES (ws,acct,clock_timestamp())
  ON CONFLICT (workspace_id,account_id) DO UPDATE
  SET changed_at=greatest(clock_timestamp(),c.changed_at+interval '1 microsecond')
  RETURNING changed_at
$fn$;

CREATE FUNCTION facai.touch_mail_message_delta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  IF (
       NEW.external_id,NEW.thread_id,NEW.message_at,NEW.subject,NEW.snippet,NEW.sender,
       NEW.recipients,NEW.unread,NEW.starred,NEW.deleted_at
     ) IS DISTINCT FROM (
       OLD.external_id,OLD.thread_id,OLD.message_at,OLD.subject,OLD.snippet,OLD.sender,
       OLD.recipients,OLD.unread,OLD.starred,OLD.deleted_at
     ) THEN
    NEW.desktop_changed_at:=facai.next_desktop_mail_change(NEW.workspace_id,NEW.account_id);
  END IF;
  RETURN NEW;
END
$fn$;

CREATE FUNCTION facai.touch_desktop_mail_related_delta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE
  ws uuid; acct uuid; ref uuid; stamp timestamptz;
BEGIN
  -- These fields exist on every trigger table. Read specific IDs instead
  -- of materializing arbitrary-size message bodies in a generic JSON row.
  ws:=CASE WHEN TG_OP='DELETE' THEN OLD.workspace_id ELSE NEW.workspace_id END;
  IF TG_TABLE_NAME='mail_attachments' THEN
    -- Cascading deletes can run after their parent vanishes.
    ref:=CASE WHEN TG_OP='DELETE' THEN OLD.message_id ELSE NEW.message_id END;
    SELECT m.account_id INTO acct FROM facai.mail_messages m
    WHERE (m.workspace_id,m.id)=(ws,ref);
  ELSE
    acct:=CASE WHEN TG_OP='DELETE' THEN OLD.account_id ELSE NEW.account_id END;
  END IF;
  IF acct IS NULL THEN RETURN NULL; END IF;

  IF TG_TABLE_NAME IN ('mail_messages','mail_message_bodies','mail_message_folders','mail_attachments') THEN
    IF TG_TABLE_NAME='mail_messages' THEN
      ref:=NEW.id;
    ELSE
      ref:=CASE WHEN TG_OP='DELETE' THEN OLD.message_id ELSE NEW.message_id END;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id,m.id)=(ws,acct,ref)) THEN RETURN NULL; END IF;
    stamp:=facai.next_desktop_mail_change(ws,acct);
    UPDATE facai.mail_messages m SET desktop_changed_at=stamp
    WHERE (m.workspace_id,m.account_id,m.id)=(ws,acct,ref);
  ELSIF TG_TABLE_NAME IN ('mail_threads','mail_conversation_threads') THEN
    IF TG_TABLE_NAME='mail_threads' THEN
      ref:=NEW.id;
    ELSE
      ref:=CASE WHEN TG_OP='DELETE' THEN OLD.thread_id ELSE NEW.thread_id END;
    END IF;
    stamp:=facai.next_desktop_mail_change(ws,acct);
    UPDATE facai.mail_messages m SET desktop_changed_at=stamp
    WHERE (m.workspace_id,m.account_id,m.thread_id)=(ws,acct,ref);
  ELSIF TG_TABLE_NAME='mail_conversations' THEN
    ref:=NEW.id;
    stamp:=facai.next_desktop_mail_change(ws,acct);
    UPDATE facai.mail_messages m SET desktop_changed_at=stamp
    FROM facai.mail_conversation_threads c
    WHERE (m.workspace_id,m.account_id,m.thread_id)=(c.workspace_id,c.account_id,c.thread_id)
      AND (c.workspace_id,c.account_id,c.conversation_id)=(ws,acct,ref) AND c.unlinked_at IS NULL;
  ELSIF TG_TABLE_NAME='mail_folders' THEN
    ref:=NEW.id;
    stamp:=facai.next_desktop_mail_change(ws,acct);
    UPDATE facai.mail_messages m SET desktop_changed_at=stamp
    FROM facai.mail_message_folders l
    WHERE (m.workspace_id,m.account_id,m.id)=(l.workspace_id,l.account_id,l.message_id)
      AND (l.workspace_id,l.account_id,l.folder_id)=(ws,acct,ref);
  END IF;
  RETURN NULL;
END
$fn$;

-- The normal archive writer uses an INSERT ... ON CONFLICT. An INSERT's
-- BEFORE trigger runs before conflict detection, so allocating there would
-- advance every no-op poll. Allocate for inserts only after insertion.
CREATE TRIGGER mail_message_desktop_update BEFORE UPDATE ON facai.mail_messages
FOR EACH ROW EXECUTE FUNCTION facai.touch_mail_message_delta();
CREATE TRIGGER mail_message_desktop_insert AFTER INSERT ON facai.mail_messages
FOR EACH ROW EXECUTE FUNCTION facai.touch_desktop_mail_related_delta();

CREATE TRIGGER mail_body_desktop_delta AFTER INSERT OR UPDATE OF original_body OR DELETE ON facai.mail_message_bodies
FOR EACH ROW EXECUTE FUNCTION facai.touch_desktop_mail_related_delta();
CREATE TRIGGER mail_folder_link_desktop_delta AFTER INSERT OR DELETE ON facai.mail_message_folders
FOR EACH ROW EXECUTE FUNCTION facai.touch_desktop_mail_related_delta();
CREATE TRIGGER mail_attachment_desktop_delta AFTER INSERT OR UPDATE OR DELETE ON facai.mail_attachments
FOR EACH ROW EXECUTE FUNCTION facai.touch_desktop_mail_related_delta();
CREATE TRIGGER mail_thread_desktop_delta AFTER UPDATE OF subject,last_activity_at ON facai.mail_threads
FOR EACH ROW WHEN ((NEW.subject,NEW.last_activity_at) IS DISTINCT FROM (OLD.subject,OLD.last_activity_at))
EXECUTE FUNCTION facai.touch_desktop_mail_related_delta();
CREATE TRIGGER mail_conversation_link_desktop_delta AFTER INSERT OR UPDATE OF conversation_id,unlinked_at OR DELETE ON facai.mail_conversation_threads
FOR EACH ROW EXECUTE FUNCTION facai.touch_desktop_mail_related_delta();
CREATE TRIGGER mail_conversation_subject_desktop_delta AFTER UPDATE OF custom_subject ON facai.mail_conversations
FOR EACH ROW WHEN (NEW.custom_subject IS DISTINCT FROM OLD.custom_subject)
EXECUTE FUNCTION facai.touch_desktop_mail_related_delta();
CREATE TRIGGER mail_folder_desktop_delta AFTER UPDATE OF attributes ON facai.mail_folders
FOR EACH ROW WHEN (NEW.attributes IS DISTINCT FROM OLD.attributes)
EXECUTE FUNCTION facai.touch_desktop_mail_related_delta();

REVOKE ALL ON FUNCTION facai.next_desktop_mail_change(uuid,uuid),
  facai.touch_mail_message_delta(),facai.touch_desktop_mail_related_delta() FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.list_desktop_mail_sync_batch(
  app_id text,
  region text,
  grant_ref text,
  since_at timestamptz,
  updated_after timestamptz,
  cursor_ts timestamptz,
  cursor_id uuid,
  batch_limit integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, n.provider,
           coalesce(c.changed_at + interval '1 microsecond', 'epoch'::timestamptz) AS next_change,
           (s.last_success_at IS NOT NULL) AS archive_ready
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
      AND s.sync_scope = 'nylas-archive-v1'
    LEFT JOIN facai.desktop_mail_clock c ON (c.workspace_id,c.account_id)=(a.workspace_id,a.account_id)
  ),
  lim AS (
    SELECT least(greatest(coalesce(batch_limit, 25), 1), 50) AS n
  ),
  candidates AS MATERIALIZED (
    SELECT
      m.workspace_id,
      m.account_id,
      m.id AS message_id,
      m.external_id AS provider_message_id,
      m.thread_id,
      t.external_id AS provider_thread_id,
      t.subject AS thread_subject,
      t.last_activity_at AS thread_last_activity_at,
      ct.conversation_id,
      conv.custom_subject,
      m.message_at,
      changes.scan_ts,
      m.subject,
      m.snippet,
      m.sender,
      m.recipients,
      coalesce(m.unread, false) AS unread,
      coalesce(m.starred, false) AS starred,
      m.deleted_at,
      b.original_body,
      s.provider
    FROM scope s
    JOIN facai.mail_messages m USING (workspace_id, account_id)
    JOIN facai.mail_threads t ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
      AND ct.unlinked_at IS NULL
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id, conv.account_id, conv.id) = (m.workspace_id, m.account_id, ct.conversation_id)
    LEFT JOIN facai.mail_message_bodies b ON (b.workspace_id, b.account_id, b.message_id) = (m.workspace_id, m.account_id, m.id)
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN updated_after IS NULL THEN coalesce(m.message_at, 'epoch'::timestamptz)
        ELSE m.desktop_changed_at
      END AS scan_ts
    ) changes
    WHERE (since_at IS NULL OR m.message_at IS NULL OR m.message_at >= since_at)
      AND (
        (updated_after IS NULL AND m.deleted_at IS NULL
          AND (cursor_id IS NULL OR (changes.scan_ts, m.id) < (cursor_ts, cursor_id)))
        OR
        (updated_after IS NOT NULL
          AND changes.scan_ts >= updated_after
          AND (cursor_id IS NULL OR (changes.scan_ts, m.id) > (cursor_ts, cursor_id)))
      )
    ORDER BY
      CASE WHEN updated_after IS NULL THEN changes.scan_ts END DESC NULLS LAST,
      CASE WHEN updated_after IS NULL THEN m.id END DESC,
      CASE WHEN updated_after IS NOT NULL THEN changes.scan_ts END ASC NULLS LAST,
      CASE WHEN updated_after IS NOT NULL THEN m.id END ASC
    LIMIT (SELECT n + 1 FROM lim)
  ),
  page AS MATERIALIZED (
    SELECT * FROM candidates
    ORDER BY
      CASE WHEN updated_after IS NULL THEN scan_ts END DESC NULLS LAST,
      CASE WHEN updated_after IS NULL THEN message_id END DESC,
      CASE WHEN updated_after IS NOT NULL THEN scan_ts END ASC NULLS LAST,
      CASE WHEN updated_after IS NOT NULL THEN message_id END ASC
    LIMIT (SELECT n FROM lim)
  ),
  meta AS (
    SELECT
      coalesce((SELECT bool_or(archive_ready) FROM scope), false) AS archive_ready,
      (SELECT count(*) > (SELECT n FROM lim) FROM candidates) AS has_more,
      (SELECT max(next_change) FROM scope) AS server_time
  ),
  last_row AS (
    SELECT
      scan_ts AS next_ts,
      message_id AS next_id
    FROM page
    ORDER BY
      CASE WHEN updated_after IS NULL THEN scan_ts END ASC,
      CASE WHEN updated_after IS NULL THEN message_id END ASC,
      CASE WHEN updated_after IS NOT NULL THEN scan_ts END DESC,
      CASE WHEN updated_after IS NOT NULL THEN message_id END DESC
    LIMIT 1
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM scope) THEN jsonb_build_object(
    'archiveReady', (SELECT archive_ready FROM meta),
    'serverTime', (SELECT server_time FROM meta),
    'hasMore', (SELECT has_more FROM meta),
    'nextCursorTs', CASE WHEN (SELECT has_more FROM meta) THEN (SELECT next_ts FROM last_row) END,
    'nextCursorId', CASE WHEN (SELECT has_more FROM meta) THEN (SELECT next_id FROM last_row) END,
    'items', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'messageId', p.message_id,
        'providerMessageId', p.provider_message_id,
        'threadId', p.thread_id,
        'providerThreadId', p.provider_thread_id,
        'conversationId', p.conversation_id,
        'customSubject', p.custom_subject,
        'threadSubject', p.thread_subject,
        'threadLastActivityAt', extract(epoch FROM p.thread_last_activity_at)::bigint,
        'timestamp', extract(epoch FROM p.message_at)::bigint,
        'subject', p.subject,
        'snippet', p.snippet,
        'from', coalesce(p.sender, '[]'::jsonb),
        'to', coalesce(p.recipients->'to', '[]'::jsonb),
        'cc', coalesce(p.recipients->'cc', '[]'::jsonb),
        'bcc', coalesce(p.recipients->'bcc', '[]'::jsonb),
        'replyTo', coalesce(p.recipients->'reply_to', '[]'::jsonb),
        'unread', p.unread,
        'starred', p.starred,
        'deletedAt', CASE WHEN p.deleted_at IS NOT NULL THEN to_char(p.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
        'body', p.original_body,
        'folders', coalesce((
          SELECT jsonb_agg(DISTINCT role_name)
          FROM (
            SELECT CASE
              WHEN '\inbox' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'INBOX') THEN 'inbox'
              WHEN '\sent' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'SENT') THEN 'sent'
              WHEN '\archive' = ANY(f.attributes) THEN 'archive'
              WHEN '\junk' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'SPAM') THEN 'junk'
              WHEN '\trash' = ANY(f.attributes) OR (lower(p.provider) IN ('google','gmail') AND f.external_id = 'TRASH') THEN 'trash'
            END AS role_name
            FROM facai.mail_message_folders l
            JOIN facai.mail_folders f ON (f.workspace_id, f.account_id, f.id) = (l.workspace_id, l.account_id, l.folder_id)
            WHERE (l.workspace_id, l.account_id, l.message_id) = (p.workspace_id, p.account_id, p.message_id)
          ) roles
          WHERE role_name IS NOT NULL
        ), '[]'::jsonb),
        'attachments', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', a.external_id,
            'filename', coalesce(a.filename, ''),
            'contentType', coalesce(a.mime_type, 'application/octet-stream'),
            'byteSize', a.byte_size,
            'isInline', a.is_inline,
            'contentId', a.content_id
          ) ORDER BY a.external_id)
          FROM facai.mail_attachments a
          WHERE a.workspace_id = p.workspace_id AND a.message_id = p.message_id
        ), '[]'::jsonb)
      ) ORDER BY
        CASE WHEN updated_after IS NULL THEN p.scan_ts END DESC NULLS LAST,
        CASE WHEN updated_after IS NULL THEN p.message_id END DESC,
        CASE WHEN updated_after IS NOT NULL THEN p.scan_ts END ASC NULLS LAST,
        CASE WHEN updated_after IS NOT NULL THEN p.message_id END ASC
      )
      FROM page p
    ), '[]'::jsonb)
  ) END
$fn$;
