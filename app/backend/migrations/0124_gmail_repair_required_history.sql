-- A History event's required message version must survive deferred repair.
ALTER TABLE facai.gmail_bad_messages
  ADD COLUMN required_history_id numeric(20,0)
  CHECK (required_history_id IS NULL OR required_history_id BETWEEN 1 AND 18446744073709551615::numeric);

CREATE FUNCTION facai.gmail_record_bad_message_with_requirement_guarded(
  ws uuid, acct uuid, lease uuid, ext_id text, code text, detail text,
  request_started timestamptz, required_history numeric
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  IF required_history IS NOT NULL AND (
      required_history <= 0 OR required_history > 18446744073709551615::numeric
      OR required_history <> trunc(required_history)
  ) THEN RETURN false; END IF;
  IF NOT facai.gmail_record_bad_message_guarded(ws,acct,lease,ext_id,code,detail,request_started) THEN
    RETURN false;
  END IF;
  IF required_history IS NOT NULL THEN
    UPDATE facai.gmail_bad_messages b
    SET required_history_id=greatest(b.required_history_id,required_history)
    WHERE (b.workspace_id,b.account_id,b.external_message_id)=(ws,acct,ext_id)
      AND b.resolved_at IS NULL;
    IF NOT FOUND THEN
      -- A late failure cannot reopen a genuinely newer successful repair.
      -- If coverage cannot be proved, refuse checkpoint advancement.
      RETURN EXISTS (
        SELECT 1 FROM facai.mail_messages m
        WHERE (m.workspace_id,m.account_id,m.external_id)=(ws,acct,ext_id)
          AND m.gmail_history_id>=required_history
      );
    END IF;
  END IF;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_record_bad_message_with_requirement_guarded(uuid,uuid,uuid,text,text,text,timestamptz,numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_record_bad_message_with_requirement_guarded(uuid,uuid,uuid,text,text,text,timestamptz,numeric) TO getrich_mail_app,getrich_mail_sync;

CREATE OR REPLACE FUNCTION facai.gmail_upsert_message(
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
  new_history_id numeric(20, 0);
  expected_lease uuid;
  existing_msg record;
  repair_before timestamptz;
BEGIN
  ext_id := msg->>'id';
  ext_thread_id := msg->>'thread_id';
  IF coalesce(length(ext_id), 0) NOT BETWEEN 1 AND 1024
    OR coalesce(length(ext_thread_id), 0) NOT BETWEEN 1 AND 1024
    OR observed IS NULL
  THEN
    RAISE EXCEPTION 'Invalid Gmail message identity';
  END IF;

  IF nullif(msg->>'expected_lease_token', '') IS NOT NULL THEN
    expected_lease := (msg->>'expected_lease_token')::uuid;
    -- Hold the lease row until the complete message/parts/repair write commits.
    -- Otherwise a replacement lease or OAuth rebind could win after an EXISTS check.
    PERFORM 1 FROM facai.gmail_mailbox_sync s
    WHERE s.workspace_id = ws
      AND s.account_id = acct
      AND s.sync_lease_token = expected_lease
      AND s.sync_lease_until > clock_timestamp()
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'stale_sync_lease';
    END IF;
    repair_before := nullif(msg->>'repair_observed_before', '')::timestamptz;
  END IF;

  new_history_id := nullif(msg->>'gmail_history_id', '')::numeric(20, 0);

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  SELECT m.id, m.gmail_history_id, m.deleted_at, m.provider_observed_at
  INTO existing_msg
  FROM facai.mail_messages m
  WHERE m.workspace_id = ws
    AND m.account_id = acct
    AND m.external_id = ext_id
  FOR UPDATE;

  IF FOUND THEN
    IF existing_msg.gmail_history_id IS NOT NULL
      AND (new_history_id IS NULL OR new_history_id < existing_msg.gmail_history_id)
    THEN
      RETURN existing_msg.id;
    END IF;

    -- A fetch begun before a local provider-confirmed modification cannot
    -- replace its labels using a same/unknown history ID; force a new fetch
    -- before checkpoint advancement. A newer provider history ID also cannot
    -- prove it includes a local action whose history ID has not been recorded.
    IF repair_before IS NOT NULL AND existing_msg.provider_observed_at > repair_before
      AND existing_msg.deleted_at IS NULL THEN
      RAISE EXCEPTION 'stale_gmail_observation' USING ERRCODE = '40001';
    END IF;

    IF existing_msg.deleted_at IS NOT NULL
      AND (
        new_history_id IS NULL
        OR existing_msg.gmail_history_id IS NULL
        OR new_history_id <= existing_msg.gmail_history_id
      )
    THEN
      RETURN existing_msg.id;
    END IF;
  END IF;

  msg_date := to_timestamp((msg->>'date')::double precision);
  SELECT coalesce(array_agg(DISTINCT x ORDER BY x), '{}'::text[])
    INTO label_arr
    FROM jsonb_array_elements_text(coalesce(msg->'label_ids', '[]'::jsonb)) x
    WHERE length(x) BETWEEN 1 AND 1024;

  INSERT INTO facai.mail_threads AS t (workspace_id, account_id, external_id, subject, last_activity_at)
  VALUES (ws, acct, ext_thread_id, msg->>'subject', msg_date)
  ON CONFLICT (workspace_id, account_id, external_id) DO UPDATE SET
    subject = CASE
      WHEN t.last_activity_at IS NULL OR excluded.last_activity_at >= t.last_activity_at
        THEN coalesce(excluded.subject, t.subject)
      ELSE t.subject
    END,
    last_activity_at = greatest(t.last_activity_at, excluded.last_activity_at)
  WHERE (t.subject,t.last_activity_at) IS DISTINCT FROM (
    CASE WHEN t.last_activity_at IS NULL OR excluded.last_activity_at >= t.last_activity_at
      THEN coalesce(excluded.subject,t.subject) ELSE t.subject END,
    greatest(t.last_activity_at,excluded.last_activity_at))
  RETURNING id INTO thread_ref;
  IF thread_ref IS NULL THEN
    SELECT t.id INTO STRICT thread_ref FROM facai.mail_threads t
    WHERE (t.workspace_id,t.account_id,t.external_id)=(ws,acct,ext_thread_id);
  END IF;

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
    new_history_id,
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
    provider_observed_at = greatest(m.provider_observed_at, observed),
    archive_seen_at = greatest(m.archive_seen_at, observed),
    rfc_message_id = coalesce(excluded.rfc_message_id, m.rfc_message_id),
    in_reply_to = coalesce(excluded.in_reply_to, m.in_reply_to),
    references_header = coalesce(excluded.references_header, m.references_header),
    gmail_history_id = greatest(m.gmail_history_id, excluded.gmail_history_id),
    gmail_internal_date_ms = coalesce(excluded.gmail_internal_date_ms, m.gmail_internal_date_ms),
    gmail_label_ids = excluded.gmail_label_ids,
    deleted_at = NULL
  WHERE (m.thread_id,m.sender,m.recipients,m.message_at,m.subject,m.snippet,
         m.body_text,m.body_html,m.direction,m.unread,m.starred,
         m.rfc_message_id,m.in_reply_to,m.references_header,m.gmail_internal_date_ms,
         m.gmail_label_ids,m.deleted_at) IS DISTINCT FROM
        (excluded.thread_id,coalesce(excluded.sender,m.sender),m.recipients || excluded.recipients,
         coalesce(excluded.message_at,m.message_at),coalesce(excluded.subject,m.subject),
         coalesce(excluded.snippet,m.snippet),coalesce(excluded.body_text,m.body_text),
         coalesce(excluded.body_html,m.body_html),coalesce(excluded.direction,m.direction),
         excluded.unread,excluded.starred,coalesce(excluded.rfc_message_id,m.rfc_message_id),
         coalesce(excluded.in_reply_to,m.in_reply_to),coalesce(excluded.references_header,m.references_header),
         coalesce(excluded.gmail_internal_date_ms,m.gmail_internal_date_ms),excluded.gmail_label_ids,NULL::timestamptz)
  RETURNING id INTO message_ref;

  -- Ingestion timestamps and history still advance for accepted replays;
  -- do not rewrite large body fields or touch the semantic desktop clock.
  IF message_ref IS NULL THEN
    message_ref := existing_msg.id;
    UPDATE facai.mail_messages m
    SET provider_observed_at=greatest(m.provider_observed_at,observed),
        archive_seen_at=greatest(m.archive_seen_at,observed),
        gmail_history_id=greatest(m.gmail_history_id,new_history_id)
    WHERE (m.workspace_id,m.account_id,m.id)=(ws,acct,message_ref)
      AND (m.provider_observed_at,m.archive_seen_at,m.gmail_history_id) IS DISTINCT FROM
          (greatest(m.provider_observed_at,observed),greatest(m.archive_seen_at,observed),
           greatest(m.gmail_history_id,new_history_id));
  END IF;

  IF jsonb_typeof(msg->'body_html') = 'string' OR jsonb_typeof(msg->'body_text') = 'string' THEN
    INSERT INTO facai.mail_message_bodies AS b (workspace_id, account_id, message_id, original_body, archived_at)
    VALUES (ws, acct, message_ref, coalesce(msg->>'body_html', msg->>'body_text', ''), observed)
    ON CONFLICT (workspace_id, account_id, message_id) DO UPDATE SET
      original_body = excluded.original_body,
      archived_at = excluded.archived_at
    WHERE b.original_body IS DISTINCT FROM excluded.original_body;
  END IF;

  DELETE FROM facai.mail_message_participants p
  WHERE p.workspace_id = ws AND p.account_id = acct AND p.message_id = message_ref
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(msg->p.address_type)='array' THEN msg->p.address_type ELSE '[]'::jsonb END
    ) v WHERE v->>'email'=p.address);
  INSERT INTO facai.mail_message_participants AS p
    (workspace_id,account_id,message_id,address_type,address,display_name)
  SELECT DISTINCT ON (k,v.value->>'email') ws,acct,message_ref,k,v.value->>'email',v.value->>'name'
  FROM unnest(ARRAY['from','to','cc','bcc','reply_to']) AS k
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(msg->k)='array' THEN msg->k ELSE '[]'::jsonb END
  ) WITH ORDINALITY v(value, ord)
  WHERE length(v.value->>'email') BETWEEN 1 AND 320
  ORDER BY k,v.value->>'email',ord
  ON CONFLICT (workspace_id,account_id,message_id,address_type,address) DO UPDATE
    SET display_name=excluded.display_name
    WHERE p.display_name IS DISTINCT FROM excluded.display_name;

  IF jsonb_typeof(msg->'attachments') = 'array' THEN
    DELETE FROM facai.mail_attachments a
    WHERE a.workspace_id=ws AND a.message_id=message_ref
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(msg->'attachments') v WHERE v->>'id'=a.external_id);
    INSERT INTO facai.mail_attachments AS a
      (workspace_id,message_id,external_id,filename,mime_type,byte_size,is_inline,content_id,content_disposition)
    SELECT DISTINCT ON (v.value->>'id')
      ws,message_ref,v.value->>'id',v.value->>'filename',v.value->>'content_type',(v.value->>'size')::bigint,
      coalesce((v.value->>'is_inline')::boolean,false),v.value->>'content_id',v.value->>'content_disposition'
    FROM jsonb_array_elements(msg->'attachments') WITH ORDINALITY v(value,ord)
    WHERE length(v.value->>'id') BETWEEN 1 AND 1024
    ORDER BY v.value->>'id',ord
    ON CONFLICT (workspace_id,message_id,external_id) DO UPDATE SET
      filename=excluded.filename,mime_type=excluded.mime_type,byte_size=excluded.byte_size,
      is_inline=excluded.is_inline,content_id=excluded.content_id,content_disposition=excluded.content_disposition
    WHERE (a.filename,a.mime_type,a.byte_size,a.is_inline,a.content_id,a.content_disposition) IS DISTINCT FROM
          (excluded.filename,excluded.mime_type,excluded.byte_size,excluded.is_inline,excluded.content_id,excluded.content_disposition);
  END IF;

  INSERT INTO facai.mail_folders AS existing_folder (workspace_id, account_id, external_id, name, attributes)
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
      WHEN existing_folder.attributes = '{}'::text[] THEN excluded.attributes
      ELSE existing_folder.attributes
    END
  WHERE existing_folder.attributes='{}'::text[] AND excluded.attributes<>'{}'::text[];

  DELETE FROM facai.mail_message_folders l USING facai.mail_folders f
  WHERE (l.workspace_id,l.account_id,l.message_id)=(ws,acct,message_ref)
    AND (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
    AND NOT (f.external_id=ANY(label_arr));

  INSERT INTO facai.mail_message_folders (workspace_id, account_id, message_id, folder_id)
  SELECT ws, acct, message_ref, f.id
  FROM facai.mail_folders f
  WHERE f.workspace_id = ws AND f.account_id = acct AND f.external_id = ANY(label_arr)
  ON CONFLICT DO NOTHING;

  -- Only an actual accepted authoritative fetch can resolve repair, in the
  -- same transaction. An earlier fetch cannot erase a later failure.
  IF expected_lease IS NOT NULL AND repair_before IS NOT NULL AND new_history_id IS NOT NULL THEN
    UPDATE facai.gmail_bad_messages b
    SET resolved_at = greatest(observed, clock_timestamp())
    WHERE b.workspace_id = ws AND b.account_id = acct AND b.external_message_id = ext_id
      AND b.resolved_at IS NULL AND b.last_failed_at <= repair_before
      AND (b.required_history_id IS NULL OR new_history_id>=b.required_history_id);
  END IF;

  RETURN message_ref;
END
$fn$;

CREATE OR REPLACE FUNCTION facai.gmail_mark_message_deleted_with_lease(
  ws uuid,
  acct uuid,
  ext_id text,
  observed timestamptz,
  expected_lease uuid DEFAULT NULL,
  resolve_bad boolean DEFAULT false,
  delete_history_id numeric DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE current_history_id numeric(20, 0); tombstone_at timestamptz;
BEGIN
  IF expected_lease IS NOT NULL THEN
    PERFORM 1 FROM facai.gmail_mailbox_sync s
    WHERE s.workspace_id = ws AND s.account_id = acct
      AND s.sync_lease_token = expected_lease
      AND s.sync_lease_until > clock_timestamp()
    FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'stale_sync_lease'; END IF;
    IF delete_history_id IS NULL THEN RAISE EXCEPTION 'missing_gmail_delete_history_id'; END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  SELECT m.gmail_history_id INTO current_history_id
  FROM facai.mail_messages m
  WHERE m.workspace_id = ws AND m.account_id = acct AND m.external_id = ext_id
  FOR UPDATE;
  IF FOUND AND current_history_id IS NOT NULL
      AND (delete_history_id IS NULL OR current_history_id > delete_history_id) THEN
    -- A newer confirmed live/deleted state wins over an older replay.
    RETURN;
  END IF;

  tombstone_at := clock_timestamp();
  UPDATE facai.mail_messages
  SET deleted_at = coalesce(deleted_at, tombstone_at),
      provider_observed_at = greatest(provider_observed_at, tombstone_at),
      gmail_history_id = greatest(gmail_history_id, delete_history_id)
  WHERE workspace_id = ws AND account_id = acct AND external_id = ext_id;

  IF expected_lease IS NOT NULL AND resolve_bad AND delete_history_id IS NOT NULL THEN
    UPDATE facai.gmail_bad_messages
    SET resolved_at = tombstone_at
    WHERE workspace_id = ws AND account_id = acct AND external_message_id = ext_id
      AND resolved_at IS NULL AND last_failed_at <= observed
      AND (required_history_id IS NULL OR delete_history_id>=required_history_id);
  END IF;
END
$fn$;

CREATE OR REPLACE FUNCTION facai.gmail_confirm_scan_absence(
  ws uuid, acct uuid, lease uuid, scan_gen bigint, ext_id text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE cutoff timestamptz; baseline numeric(20, 0); observed timestamptz;
BEGIN
  SELECT s.scan_started_at, s.baseline_history_id INTO cutoff, baseline
  FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id = ws AND s.account_id = acct
    AND s.sync_lease_token = lease AND s.sync_lease_until > clock_timestamp()
    AND s.scan_generation = scan_gen AND s.bootstrap_list_complete
  FOR UPDATE;
  IF NOT FOUND OR cutoff IS NULL OR baseline IS NULL THEN RETURN false; END IF;

  -- Only an ID absent from the completed listing and confirmed 404 may be
  -- tombstoned, and never overwrite newer local/upstream observations.
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  observed := clock_timestamp();
  UPDATE facai.mail_messages m
  SET deleted_at = observed, provider_observed_at = greatest(m.provider_observed_at, observed)
  WHERE m.workspace_id = ws AND m.account_id = acct AND m.external_id = ext_id
    AND m.deleted_at IS NULL AND m.provider_observed_at < cutoff
    AND (m.gmail_history_id IS NULL OR m.gmail_history_id <= baseline)
    AND NOT EXISTS (
      SELECT 1 FROM facai.gmail_bad_messages b
      WHERE (b.workspace_id,b.account_id,b.external_message_id)=(ws,acct,ext_id)
        AND b.resolved_at IS NULL AND b.required_history_id>baseline
    )
    AND NOT EXISTS (
      SELECT 1 FROM facai.gmail_scan_seen_ids s
      WHERE s.workspace_id = ws AND s.account_id = acct AND s.scan_generation = scan_gen
        AND s.external_message_id = ext_id
    );
  IF FOUND THEN
    UPDATE facai.gmail_bad_messages b
    SET resolved_at = observed
    WHERE b.workspace_id = ws AND b.account_id = acct
      AND b.external_message_id = ext_id AND b.resolved_at IS NULL
      AND (b.required_history_id IS NULL OR b.required_history_id<=baseline);
  END IF;
  RETURN true;
END
$fn$;
