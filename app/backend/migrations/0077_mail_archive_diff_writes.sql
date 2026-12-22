-- 消除重复同步与重复 Webhook 导致的 mail_threads / mail_messages / mail_message_participants 无效重写。
CREATE OR REPLACE FUNCTION facai.write_local_mail_archive(
  app_id text,
  region text,
  grant_ref text,
  message jsonb,
  observed timestamptz,
  sweep timestamptz DEFAULT NULL
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  thread_ref uuid;
  message_ref uuid;
  did_write boolean;
  prior_observed timestamptz;
  prior_deleted timestamptz;
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;

  IF coalesce(length(message->>'id'), 0) NOT BETWEEN 1 AND 1024
     OR coalesce(length(message->>'thread_id'), 0) NOT BETWEEN 1 AND 1024
     OR observed IS NULL THEN
    RAISE EXCEPTION 'Invalid message identity';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  PERFORM 1 FROM facai.mail_accounts a
  WHERE (a.workspace_id, a.id) = (ws, acct)
    AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL
    AND a.visibility = 'workspace'
    AND a.connector = 'nylas'
    AND (a.provider_application_id, a.provider_region, a.grant_id) = (app_id, region, grant_ref)
  FOR KEY SHARE OF a;
  IF NOT FOUND THEN RETURN; END IF;

  IF EXISTS (
    SELECT 1 FROM facai.mail_archive_absence a
    WHERE (a.workspace_id, a.account_id, a.external_id) = (ws, acct, message->>'id')
      AND a.observed_at >= observed
  ) THEN RETURN; END IF;

  DELETE FROM facai.mail_archive_absence a
  WHERE (a.workspace_id, a.account_id, a.external_id) = (ws, acct, message->>'id');

  IF jsonb_typeof(message->'folders') = 'array' AND EXISTS (
    SELECT 1 FROM facai.mail_accounts n
    WHERE (n.workspace_id, n.id) = (ws, acct) AND (
      (lower(n.provider) IN ('google', 'gmail') AND (message->'folders') ? 'SENT')
      OR EXISTS (
        SELECT 1 FROM facai.mail_folders f
        WHERE (f.workspace_id, f.account_id) = (ws, acct)
          AND '\sent' = ANY(f.attributes)
          AND (message->'folders') ? f.external_id
      )
    )
  ) THEN
    message := jsonb_set(message, '{direction}', '"outbound"'::jsonb, true);
  END IF;

  SELECT m.id, m.provider_observed_at, m.deleted_at
  INTO message_ref, prior_observed, prior_deleted
  FROM facai.mail_messages m
  WHERE (m.workspace_id, m.account_id, m.external_id) = (ws, acct, message->>'id');

  IF (prior_deleted IS NOT NULL AND observed <= greatest(prior_deleted, prior_observed))
     OR observed < prior_observed THEN
    IF prior_deleted IS NULL AND jsonb_typeof(message->'body') = 'string' THEN
      INSERT INTO facai.mail_message_bodies (workspace_id, account_id, message_id, original_body, archived_at)
      VALUES (ws, acct, message_ref, message->>'body', observed)
      ON CONFLICT (workspace_id, account_id, message_id) DO NOTHING;
    END IF;
    UPDATE facai.mail_messages m
    SET archive_seen_at = greatest(m.archive_seen_at, sweep)
    WHERE (m.workspace_id, m.account_id, m.id) = (ws, acct, message_ref)
      AND m.archive_seen_at IS DISTINCT FROM greatest(m.archive_seen_at, sweep);
    RETURN;
  END IF;

  INSERT INTO facai.mail_threads AS t (workspace_id, account_id, external_id, subject, last_activity_at)
  VALUES (ws, acct, message->>'thread_id', message->>'subject', to_timestamp((message->>'date')::double precision))
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    subject = CASE
      WHEN t.last_activity_at IS NULL OR excluded.last_activity_at >= t.last_activity_at
      THEN coalesce(excluded.subject, t.subject)
      ELSE t.subject
    END,
    last_activity_at = greatest(t.last_activity_at, excluded.last_activity_at)
  WHERE (t.subject, t.last_activity_at) IS DISTINCT FROM (
    CASE
      WHEN t.last_activity_at IS NULL OR excluded.last_activity_at >= t.last_activity_at
      THEN coalesce(excluded.subject, t.subject)
      ELSE t.subject
    END,
    greatest(t.last_activity_at, excluded.last_activity_at)
  )
  RETURNING id INTO thread_ref;

  IF thread_ref IS NULL THEN
    SELECT t.id INTO STRICT thread_ref
    FROM facai.mail_threads t
    WHERE (t.workspace_id, t.account_id, t.external_id) = (ws, acct, message->>'thread_id');
  END IF;

  INSERT INTO facai.mail_messages AS m (
    workspace_id, account_id, thread_id, external_id, sender, recipients,
    message_at, subject, snippet, direction, unread, starred, provider_observed_at, archive_seen_at
  )
  VALUES (
    ws, acct, thread_ref, message->>'id', message->'from',
    jsonb_strip_nulls(jsonb_build_object(
      'to', message->'to', 'cc', message->'cc', 'bcc', message->'bcc', 'reply_to', message->'reply_to'
    )),
    to_timestamp((message->>'date')::double precision), message->>'subject', message->>'snippet',
    message->>'direction', (message->>'unread')::boolean, (message->>'starred')::boolean,
    observed, sweep
  )
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    thread_id = excluded.thread_id,
    sender = coalesce(excluded.sender, m.sender),
    recipients = m.recipients || excluded.recipients,
    message_at = coalesce(excluded.message_at, m.message_at),
    subject = coalesce(excluded.subject, m.subject),
    snippet = coalesce(excluded.snippet, m.snippet),
    direction = coalesce(excluded.direction, m.direction),
    unread = coalesce(excluded.unread, m.unread),
    starred = coalesce(excluded.starred, m.starred),
    provider_observed_at = observed,
    archive_seen_at = greatest(m.archive_seen_at, sweep),
    deleted_at = NULL
  WHERE (m.provider_observed_at IS NULL OR m.provider_observed_at <= observed)
    AND (
      m.deleted_at IS NOT NULL
      OR (
        m.thread_id,
        m.sender,
        m.recipients,
        m.message_at,
        m.subject,
        m.snippet,
        m.direction,
        m.unread,
        m.starred
      ) IS DISTINCT FROM (
        excluded.thread_id,
        coalesce(excluded.sender, m.sender),
        m.recipients || excluded.recipients,
        coalesce(excluded.message_at, m.message_at),
        coalesce(excluded.subject, m.subject),
        coalesce(excluded.snippet, m.snippet),
        coalesce(excluded.direction, m.direction),
        coalesce(excluded.unread, m.unread),
        coalesce(excluded.starred, m.starred)
      )
    )
  RETURNING id INTO message_ref;

  did_write := FOUND;
  IF NOT did_write THEN
    UPDATE facai.mail_messages m
    SET archive_seen_at = greatest(m.archive_seen_at, sweep)
    WHERE m.workspace_id = ws
      AND m.account_id = acct
      AND m.external_id = message->>'id'
      AND m.archive_seen_at IS DISTINCT FROM greatest(m.archive_seen_at, sweep)
    RETURNING id INTO message_ref;
    IF message_ref IS NULL THEN
      SELECT m.id INTO STRICT message_ref
      FROM facai.mail_messages m
      WHERE m.workspace_id = ws AND m.account_id = acct AND m.external_id = message->>'id';
    END IF;
  END IF;

  IF jsonb_typeof(message->'body') = 'string' THEN
    INSERT INTO facai.mail_message_bodies AS b VALUES (ws, acct, message_ref, message->>'body', observed)
    ON CONFLICT (workspace_id, account_id, message_id) DO UPDATE SET
      original_body = excluded.original_body,
      archived_at = excluded.archived_at
    WHERE b.archived_at <= excluded.archived_at
      AND b.original_body IS DISTINCT FROM excluded.original_body;
  END IF;

  IF did_write THEN
    -- 差量更新参与者：仅删除已不在新列表中的记录，避免无变化时全删全插。
    WITH desired_participants AS (
      SELECT k AS address_type, v->>'email' AS address, v->>'name' AS display_name
      FROM unnest(ARRAY['from', 'to', 'cc', 'bcc', 'reply_to']) AS k
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(message->k) = 'array' THEN message->k ELSE '[]'::jsonb END
      ) v
      WHERE length(v->>'email') BETWEEN 1 AND 320
    )
    DELETE FROM facai.mail_message_participants p
    WHERE p.workspace_id = ws
      AND p.account_id = acct
      AND p.message_id = message_ref
      AND jsonb_typeof(message->p.address_type) = 'array'
      AND NOT EXISTS (
        SELECT 1 FROM desired_participants d
        WHERE d.address_type = p.address_type
          AND d.address = p.address
          AND d.display_name IS NOT DISTINCT FROM p.display_name
      );

    INSERT INTO facai.mail_message_participants (
      workspace_id, account_id, message_id, address_type, address, display_name
    )
    SELECT ws, acct, message_ref, k, v->>'email', v->>'name'
    FROM unnest(ARRAY['from', 'to', 'cc', 'bcc', 'reply_to']) AS k
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(message->k) = 'array' THEN message->k ELSE '[]'::jsonb END
    ) v
    WHERE length(v->>'email') BETWEEN 1 AND 320
    ON CONFLICT DO NOTHING;
  END IF;

  IF jsonb_typeof(message->'attachments') = 'array' THEN
    DELETE FROM facai.mail_attachments a
    WHERE a.workspace_id = ws
      AND a.message_id = message_ref
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(message->'attachments') v
        WHERE v->>'id' = a.external_id
      );
    INSERT INTO facai.mail_attachments AS a (
      workspace_id, message_id, external_id, filename, mime_type, byte_size,
      is_inline, content_id, content_disposition
    )
    SELECT DISTINCT ON (v->>'id')
      ws, message_ref, v->>'id', v->>'filename', v->>'content_type',
      (v->>'size')::bigint, coalesce((v->>'is_inline')::boolean, false),
      v->>'content_id', v->>'content_disposition'
    FROM jsonb_array_elements(message->'attachments') v
    WHERE length(v->>'id') BETWEEN 1 AND 1024
    ORDER BY v->>'id'
    ON CONFLICT (workspace_id, message_id, external_id) DO UPDATE SET
      filename = excluded.filename,
      mime_type = excluded.mime_type,
      byte_size = excluded.byte_size,
      is_inline = excluded.is_inline,
      content_id = excluded.content_id,
      content_disposition = excluded.content_disposition
    WHERE (a.filename, a.mime_type, a.byte_size, a.is_inline, a.content_id, a.content_disposition)
      IS DISTINCT FROM (
        excluded.filename, excluded.mime_type, excluded.byte_size,
        excluded.is_inline, excluded.content_id, excluded.content_disposition
      );
  END IF;

  IF jsonb_typeof(message->'folders') = 'array' THEN
    INSERT INTO facai.mail_folders (workspace_id, account_id, external_id, name)
    SELECT ws, acct, f, f
    FROM jsonb_array_elements_text(message->'folders') f
    WHERE length(f) BETWEEN 1 AND 1024
    ON CONFLICT (workspace_id, account_id, external_id) DO NOTHING;

    DELETE FROM facai.mail_message_folders l
    USING facai.mail_folders f
    WHERE (l.workspace_id, l.account_id, l.folder_id) = (f.workspace_id, f.account_id, f.id)
      AND (l.workspace_id, l.account_id, l.message_id) = (ws, acct, message_ref)
      AND NOT (message->'folders') ? f.external_id;

    INSERT INTO facai.mail_message_folders (workspace_id, account_id, message_id, folder_id)
    SELECT ws, acct, message_ref, f.id
    FROM facai.mail_folders f
    WHERE f.workspace_id = ws
      AND f.account_id = acct
      AND (message->'folders') ? f.external_id
    ON CONFLICT DO NOTHING;
  END IF;
END
$fn$;
