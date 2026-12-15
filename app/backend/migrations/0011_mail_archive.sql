-- Archive content separately from list projections; no attachment bytes.
CREATE TABLE facai.mail_message_bodies (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  message_id uuid NOT NULL,
  original_body text NOT NULL,
  archived_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, account_id, message_id),
  FOREIGN KEY (workspace_id, account_id, message_id) REFERENCES facai.mail_messages(workspace_id, account_id, id) ON DELETE CASCADE
);
CREATE TABLE facai.mail_message_participants (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  message_id uuid NOT NULL,
  address_type text NOT NULL CHECK (address_type IN ('from','to','cc','bcc','reply_to')),
  address text NOT NULL,
  normalized_address text GENERATED ALWAYS AS (lower(btrim(address))) STORED,
  display_name text,
  PRIMARY KEY (workspace_id, account_id, message_id, address_type, address),
  FOREIGN KEY (workspace_id, account_id, message_id) REFERENCES facai.mail_messages(workspace_id, account_id, id) ON DELETE CASCADE
);
CREATE INDEX mail_participants_by_address ON facai.mail_message_participants (workspace_id, account_id, normalized_address, message_id);
CREATE INDEX mail_messages_subject_search ON facai.mail_messages USING GIN (to_tsvector('simple', coalesce(subject, '')));
ALTER TABLE facai.mail_messages ADD COLUMN provider_observed_at timestamptz, ADD COLUMN archive_seen_at timestamptz;
ALTER TABLE facai.mail_attachments ADD COLUMN content_disposition text;

CREATE FUNCTION facai.write_local_mail_archive(app_id text, region text, grant_ref text, message jsonb, observed timestamptz, sweep timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid; acct uuid; thread_ref uuid; message_ref uuid; did_write boolean;
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct FROM facai.local_tracking_account(app_id, region, grant_ref) a;
  IF coalesce(length(message->>'id'), 0) NOT BETWEEN 1 AND 1024 OR coalesce(length(message->>'thread_id'), 0) NOT BETWEEN 1 AND 1024 OR observed IS NULL THEN
    RAISE EXCEPTION 'Invalid message identity';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  INSERT INTO facai.mail_threads AS t (workspace_id, account_id, external_id, subject, last_activity_at)
    VALUES (ws, acct, message->>'thread_id', message->>'subject', to_timestamp((message->>'date')::double precision))
    ON CONFLICT (workspace_id,account_id,external_id) DO UPDATE SET
      subject = CASE WHEN t.last_activity_at IS NULL OR excluded.last_activity_at >= t.last_activity_at
        THEN coalesce(excluded.subject,t.subject) ELSE t.subject END,
      last_activity_at = greatest(t.last_activity_at, excluded.last_activity_at)
    RETURNING id INTO thread_ref;
  INSERT INTO facai.mail_messages AS m (workspace_id,account_id,thread_id,external_id,sender,recipients,
      message_at,subject,snippet,direction,unread,starred,provider_observed_at,archive_seen_at)
    VALUES (ws, acct, thread_ref, message->>'id', message->'from',
      jsonb_strip_nulls(jsonb_build_object('to',message->'to','cc',message->'cc','bcc',message->'bcc','reply_to',message->'reply_to')),
      to_timestamp((message->>'date')::double precision), message->>'subject', message->>'snippet', message->>'direction',
      (message->>'unread')::boolean,(message->>'starred')::boolean,observed,sweep)
    ON CONFLICT (workspace_id,account_id,external_id) DO UPDATE SET
      thread_id = excluded.thread_id,
      sender = coalesce(excluded.sender, m.sender), recipients = m.recipients || excluded.recipients,
      message_at = coalesce(excluded.message_at, m.message_at), subject = coalesce(excluded.subject, m.subject),
      snippet = coalesce(excluded.snippet, m.snippet), direction = coalesce(excluded.direction, m.direction),
      unread = coalesce(excluded.unread, m.unread), starred = coalesce(excluded.starred, m.starred),
      provider_observed_at = observed, archive_seen_at = greatest(m.archive_seen_at,sweep), deleted_at = NULL
    WHERE m.provider_observed_at IS NULL OR m.provider_observed_at <= observed
    RETURNING id INTO message_ref;
  did_write := FOUND;
  IF NOT did_write THEN
    UPDATE facai.mail_messages m SET archive_seen_at = greatest(m.archive_seen_at,sweep)
      WHERE m.workspace_id = ws AND m.account_id = acct AND m.external_id = message->>'id'
      RETURNING id INTO STRICT message_ref;
  END IF;

  IF jsonb_typeof(message->'body') = 'string' THEN
    INSERT INTO facai.mail_message_bodies AS b VALUES (ws, acct, message_ref, message->>'body', observed)
      ON CONFLICT (workspace_id,account_id,message_id) DO UPDATE SET
        original_body = excluded.original_body, archived_at = excluded.archived_at
      WHERE b.archived_at <= excluded.archived_at;
  END IF;
  IF NOT did_write THEN RETURN; END IF;

  DELETE FROM facai.mail_message_participants p WHERE p.workspace_id = ws AND p.account_id = acct
    AND p.message_id = message_ref AND jsonb_typeof(message->p.address_type) = 'array';
  INSERT INTO facai.mail_message_participants (workspace_id,account_id,message_id,address_type,address,display_name)
    SELECT ws,acct,message_ref,k,v->>'email',v->>'name'
    FROM unnest(ARRAY['from','to','cc','bcc','reply_to']) AS k
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(message->k)='array' THEN message->k ELSE '[]'::jsonb END) v
    WHERE length(v->>'email') BETWEEN 1 AND 320 ON CONFLICT DO NOTHING;

  IF jsonb_typeof(message->'attachments') = 'array' THEN
    DELETE FROM facai.mail_attachments a WHERE a.workspace_id = ws AND a.message_id = message_ref;
    INSERT INTO facai.mail_attachments
      (workspace_id,message_id,external_id,filename,mime_type,byte_size,is_inline,content_id,content_disposition)
      SELECT ws,message_ref,v->>'id',v->>'filename',v->>'content_type',(v->>'size')::bigint,
        coalesce((v->>'is_inline')::boolean,false),v->>'content_id',v->>'content_disposition'
      FROM jsonb_array_elements(message->'attachments') v WHERE length(v->>'id') BETWEEN 1 AND 1024
      ON CONFLICT DO NOTHING;
  END IF;

  IF jsonb_typeof(message->'folders') = 'array' THEN
    INSERT INTO facai.mail_folders (workspace_id,account_id,external_id,name)
      SELECT ws,acct,f,f FROM jsonb_array_elements_text(message->'folders') f WHERE length(f) BETWEEN 1 AND 1024
      ON CONFLICT (workspace_id,account_id,external_id) DO NOTHING;
    DELETE FROM facai.mail_message_folders f WHERE f.workspace_id = ws AND f.account_id = acct AND f.message_id = message_ref;
    INSERT INTO facai.mail_message_folders (workspace_id,account_id,message_id,folder_id)
      SELECT ws,acct,message_ref,f.id FROM facai.mail_folders f
      WHERE f.workspace_id = ws AND f.account_id = acct AND (message->'folders') ? f.external_id ON CONFLICT DO NOTHING;
  END IF;
END
$fn$;

CREATE FUNCTION facai.read_local_mail_archive(app_id text, region text, grant_ref text, thread_ref text, message_ref text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT jsonb_build_object('id',m.external_id,'thread_id',t.external_id,'body',b.original_body,
    'date',extract(epoch from m.message_at)::bigint,'subject',m.subject,'snippet',m.snippet,
    'from',m.sender,'to',m.recipients->'to','cc',m.recipients->'cc','bcc',m.recipients->'bcc',
    'reply_to',m.recipients->'reply_to','unread',m.unread,'starred',m.starred,'attachments',
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.external_id,'filename',a.filename,
        'content_type',a.mime_type,'size',a.byte_size,'is_inline',a.is_inline,'content_id',a.content_id,
        'content_disposition',a.content_disposition))
        FROM facai.mail_attachments a WHERE a.workspace_id=m.workspace_id AND a.message_id=m.id),'[]'::jsonb))
  FROM facai.local_tracking_account(app_id,region,grant_ref) n
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  JOIN facai.mail_threads t ON t.workspace_id=m.workspace_id AND t.account_id=m.account_id AND t.id=m.thread_id
  JOIN facai.mail_message_bodies b ON b.workspace_id=m.workspace_id AND b.account_id=m.account_id AND b.message_id=m.id
  WHERE m.external_id = message_ref AND t.external_id = thread_ref AND m.deleted_at IS NULL
$fn$;

CREATE FUNCTION facai.local_mail_archive_message_refs(app_id text, region text, grant_ref text, refs text[])
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT m.external_id FROM facai.local_tracking_account(app_id,region,grant_ref) n
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  JOIN facai.mail_message_bodies b ON b.workspace_id=m.workspace_id AND b.account_id=m.account_id AND b.message_id=m.id
  WHERE m.external_id = ANY(refs)
$fn$;

-- Claim for one page. The token fences checkpoint updates after a crashed or expired worker.
CREATE FUNCTION facai.claim_local_mail_archive(app_id text, region text, grant_ref text, lease text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE ws uuid; acct uuid; cp jsonb; current_time_at timestamptz := clock_timestamp();
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct FROM facai.local_tracking_account(app_id,region,grant_ref) a;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 115));
  INSERT INTO facai.mail_sync_state (workspace_id,account_id,sync_scope) VALUES (ws,acct,'nylas-archive-v1') ON CONFLICT DO NOTHING;
  SELECT s.checkpoint INTO STRICT cp FROM facai.mail_sync_state s WHERE s.workspace_id=ws AND s.account_id=acct AND s.sync_scope='nylas-archive-v1';
  IF (cp->>'leaseUntil')::timestamptz > current_time_at OR (cp->>'nextAt')::timestamptz > current_time_at
    OR cp->>'state' = 'failed' THEN RETURN NULL; END IF;
  cp := (cp - 'error') || jsonb_build_object('lease',lease,'leaseUntil',current_time_at+interval '5 minutes','state','running');
  UPDATE facai.mail_sync_state s SET checkpoint=cp WHERE s.workspace_id=ws AND s.account_id=acct AND s.sync_scope='nylas-archive-v1';
  RETURN cp;
END
$fn$;

CREATE FUNCTION facai.commit_local_mail_archive(app_id text, region text, grant_ref text, lease text, next_state jsonb)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH affected AS (
    UPDATE facai.mail_sync_state s SET checkpoint=next_state,
      last_success_at=coalesce((next_state->>'lastCompletedAt')::timestamptz,s.last_success_at)
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    WHERE s.workspace_id=a.workspace_id AND s.account_id=a.account_id AND s.sync_scope='nylas-archive-v1'
      AND s.checkpoint->>'lease'=lease RETURNING 1
  ) SELECT EXISTS(SELECT 1 FROM affected)
$fn$;

CREATE FUNCTION facai.retry_local_mail_archive(app_id text, region text, grant_ref text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  UPDATE facai.mail_sync_state s SET checkpoint=(checkpoint - 'nextAt' - 'error') ||
    '{"state":"retrying","attempts":0}'::jsonb
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  WHERE s.workspace_id=a.workspace_id AND s.account_id=a.account_id AND s.sync_scope='nylas-archive-v1'
    AND s.checkpoint->>'state' IN ('retrying','failed')
    AND (s.checkpoint->>'leaseUntil' IS NULL OR (s.checkpoint->>'leaseUntil')::timestamptz <= now())
$fn$;

CREATE FUNCTION facai.status_local_mail_archive(app_id text, region text, grant_ref text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT coalesce(s.checkpoint,'{}'::jsonb) || jsonb_build_object('syncedCount',
    (SELECT count(*) FROM facai.mail_message_bodies b
      JOIN facai.mail_messages m ON m.workspace_id=b.workspace_id AND m.account_id=b.account_id AND m.id=b.message_id
      WHERE b.workspace_id=a.workspace_id AND b.account_id=a.account_id AND m.deleted_at IS NULL))
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  LEFT JOIN facai.mail_sync_state s ON s.workspace_id=a.workspace_id AND s.account_id=a.account_id AND s.sync_scope='nylas-archive-v1'
$fn$;

CREATE FUNCTION facai.missing_local_mail_archive(app_id text, region text, grant_ref text, sweep timestamptz)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT m.external_id FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  WHERE m.deleted_at IS NULL AND m.provider_observed_at < sweep
    AND (m.archive_seen_at IS NULL OR m.archive_seen_at < sweep)
  ORDER BY m.external_id LIMIT 10
$fn$;

CREATE FUNCTION facai.mark_local_mail_archive_missing(app_id text, region text, grant_ref text, ref text, sweep timestamptz)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  UPDATE facai.mail_messages m SET deleted_at=now()
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  WHERE m.workspace_id=a.workspace_id AND m.account_id=a.account_id AND m.external_id=ref AND m.provider_observed_at < sweep
    AND (m.archive_seen_at IS NULL OR m.archive_seen_at < sweep)
$fn$;

REVOKE ALL ON FUNCTION facai.write_local_mail_archive(text,text,text,jsonb,timestamptz,timestamptz), facai.read_local_mail_archive(text,text,text,text,text), facai.local_mail_archive_message_refs(text,text,text,text[]), facai.claim_local_mail_archive(text,text,text,text), facai.commit_local_mail_archive(text,text,text,text,jsonb), facai.retry_local_mail_archive(text,text,text), facai.status_local_mail_archive(text,text,text), facai.missing_local_mail_archive(text,text,text,timestamptz), facai.mark_local_mail_archive_missing(text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.write_local_mail_archive(text,text,text,jsonb,timestamptz,timestamptz), facai.read_local_mail_archive(text,text,text,text,text), facai.local_mail_archive_message_refs(text,text,text,text[]), facai.claim_local_mail_archive(text,text,text,text), facai.commit_local_mail_archive(text,text,text,text,jsonb), facai.retry_local_mail_archive(text,text,text), facai.status_local_mail_archive(text,text,text), facai.missing_local_mail_archive(text,text,text,timestamptz), facai.mark_local_mail_archive_missing(text,text,text,text,timestamptz) TO getrich_mail_app;
