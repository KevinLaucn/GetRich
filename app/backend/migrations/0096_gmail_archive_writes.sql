-- Security-definer archive writers for native Gmail messages, label deltas,
-- and verified deletions, respecting least-privilege role isolation.

CREATE FUNCTION facai.gmail_upsert_message(
  ws uuid,
  acct uuid,
  msg jsonb,
  observed timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
DECLARE
  thread_ref uuid;
  message_ref uuid;
  ext_id text;
  ext_thread_id text;
  msg_date timestamptz;
  label_arr text[];
BEGIN
  ext_id := msg->>'id';
  ext_thread_id := msg->>'thread_id';
  IF coalesce(length(ext_id), 0) NOT BETWEEN 1 AND 1024
    OR coalesce(length(ext_thread_id), 0) NOT BETWEEN 1 AND 1024
    OR observed IS NULL
  THEN
    RAISE EXCEPTION 'Invalid Gmail message identity';
  END IF;

  msg_date := to_timestamp((msg->>'date')::double precision);
  SELECT coalesce(array_agg(x), '{}'::text[])
    INTO label_arr
    FROM jsonb_array_elements_text(coalesce(msg->'label_ids', '[]'::jsonb)) x;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  INSERT INTO facai.mail_threads AS t (workspace_id, account_id, external_id, subject, last_activity_at)
  VALUES (ws, acct, ext_thread_id, msg->>'subject', msg_date)
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    subject = CASE
      WHEN t.last_activity_at IS NULL OR excluded.last_activity_at >= t.last_activity_at
        THEN coalesce(excluded.subject, t.subject)
      ELSE t.subject
    END,
    last_activity_at = greatest(t.last_activity_at, excluded.last_activity_at)
  RETURNING id INTO thread_ref;

  INSERT INTO facai.mail_messages AS m (
    workspace_id, account_id, thread_id, external_id,
    sender, recipients, message_at, subject, snippet,
    body_text, body_html, direction, unread, starred,
    provider_observed_at, archive_seen_at,
    rfc_message_id, in_reply_to, references_header,
    gmail_history_id, gmail_internal_date_ms, gmail_label_ids, deleted_at
  )
  VALUES (
    ws, acct, thread_ref, ext_id,
    msg->'from',
    jsonb_strip_nulls(jsonb_build_object(
      'to', msg->'to',
      'cc', msg->'cc',
      'bcc', msg->'bcc',
      'reply_to', msg->'reply_to'
    )),
    msg_date,
    msg->>'subject',
    msg->>'snippet',
    msg->>'body_text',
    msg->>'body_html',
    msg->>'direction',
    coalesce((msg->>'unread')::boolean, false),
    coalesce((msg->>'starred')::boolean, false),
    observed,
    observed,
    msg->>'rfc_message_id',
    msg->>'in_reply_to',
    msg->>'references_header',
    (msg->>'gmail_history_id')::numeric(20, 0),
    (msg->>'gmail_internal_date_ms')::bigint,
    label_arr,
    NULL
  )
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    thread_id = excluded.thread_id,
    sender = coalesce(excluded.sender, m.sender),
    recipients = m.recipients || excluded.recipients,
    message_at = coalesce(excluded.message_at, m.message_at),
    subject = coalesce(excluded.subject, m.subject),
    snippet = coalesce(excluded.snippet, m.snippet),
    body_text = coalesce(excluded.body_text, m.body_text),
    body_html = coalesce(excluded.body_html, m.body_html),
    direction = coalesce(excluded.direction, m.direction),
    unread = excluded.unread,
    starred = excluded.starred,
    provider_observed_at = observed,
    archive_seen_at = greatest(m.archive_seen_at, observed),
    rfc_message_id = coalesce(excluded.rfc_message_id, m.rfc_message_id),
    in_reply_to = coalesce(excluded.in_reply_to, m.in_reply_to),
    references_header = coalesce(excluded.references_header, m.references_header),
    gmail_history_id = greatest(m.gmail_history_id, excluded.gmail_history_id),
    gmail_internal_date_ms = coalesce(excluded.gmail_internal_date_ms, m.gmail_internal_date_ms),
    gmail_label_ids = excluded.gmail_label_ids,
    deleted_at = NULL
  RETURNING id INTO message_ref;

  IF jsonb_typeof(msg->'body_html') = 'string' OR jsonb_typeof(msg->'body_text') = 'string' THEN
    INSERT INTO facai.mail_message_bodies AS b (workspace_id, account_id, message_id, original_body, archived_at)
    VALUES (ws, acct, message_ref, coalesce(msg->>'body_html', msg->>'body_text', ''), observed)
    ON CONFLICT (workspace_id, account_id, message_id) DO UPDATE SET
      original_body = excluded.original_body,
      archived_at = excluded.archived_at
    WHERE b.archived_at <= excluded.archived_at;
  END IF;

  DELETE FROM facai.mail_message_participants p
  WHERE p.workspace_id = ws AND p.account_id = acct AND p.message_id = message_ref;

  INSERT INTO facai.mail_message_participants (workspace_id, account_id, message_id, address_type, address, display_name)
  SELECT ws, acct, message_ref, k, v->>'email', v->>'name'
  FROM unnest(ARRAY['from','to','cc','bcc','reply_to']) AS k
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(msg->k) = 'array' THEN msg->k ELSE '[]'::jsonb END
  ) v
  WHERE length(v->>'email') BETWEEN 1 AND 320
  ON CONFLICT DO NOTHING;

  IF jsonb_typeof(msg->'attachments') = 'array' THEN
    DELETE FROM facai.mail_attachments a
    WHERE a.workspace_id = ws AND a.message_id = message_ref;
    INSERT INTO facai.mail_attachments
      (workspace_id, message_id, external_id, filename, mime_type, byte_size, is_inline, content_id, content_disposition)
    SELECT ws, message_ref, v->>'id', v->>'filename', v->>'content_type', (v->>'size')::bigint,
      coalesce((v->>'is_inline')::boolean, false), v->>'content_id', v->>'content_disposition'
    FROM jsonb_array_elements(msg->'attachments') v
    WHERE length(v->>'id') BETWEEN 1 AND 1024
    ON CONFLICT DO NOTHING;
  END IF;

  INSERT INTO facai.mail_folders (workspace_id, account_id, external_id, name, attributes)
  SELECT ws, acct, f, f,
    CASE f
      WHEN 'INBOX' THEN ARRAY['\Inbox']
      WHEN 'SENT' THEN ARRAY['\Sent']
      WHEN 'TRASH' THEN ARRAY['\Trash']
      WHEN 'SPAM' THEN ARRAY['\Junk']
      WHEN 'DRAFT' THEN ARRAY['\Drafts']
      WHEN 'STARRED' THEN ARRAY['\Flagged']
      WHEN 'IMPORTANT' THEN ARRAY['\Important']
      ELSE '{}'::text[]
    END
  FROM unnest(label_arr) f
  WHERE length(f) BETWEEN 1 AND 1024
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    attributes = CASE
      WHEN facai.mail_folders.attributes = '{}'::text[] THEN excluded.attributes
      ELSE facai.mail_folders.attributes
    END;

  DELETE FROM facai.mail_message_folders f
  WHERE f.workspace_id = ws AND f.account_id = acct AND f.message_id = message_ref;

  INSERT INTO facai.mail_message_folders (workspace_id, account_id, message_id, folder_id)
  SELECT ws, acct, message_ref, f.id
  FROM facai.mail_folders f
  WHERE f.workspace_id = ws AND f.account_id = acct AND f.external_id = ANY(label_arr)
  ON CONFLICT DO NOTHING;

  RETURN message_ref;
END
$fn$;

CREATE FUNCTION facai.gmail_mark_message_deleted(
  ws uuid,
  acct uuid,
  ext_id text,
  observed timestamptz
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_messages
  SET deleted_at = observed,
      provider_observed_at = greatest(provider_observed_at, observed)
  WHERE workspace_id = ws AND account_id = acct AND external_id = ext_id
$fn$;

REVOKE ALL ON FUNCTION
  facai.gmail_upsert_message(uuid, uuid, jsonb, timestamptz),
  facai.gmail_mark_message_deleted(uuid, uuid, text, timestamptz)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  facai.gmail_upsert_message(uuid, uuid, jsonb, timestamptz),
  facai.gmail_mark_message_deleted(uuid, uuid, text, timestamptz)
TO getrich_mail_app, getrich_mail_sync;
