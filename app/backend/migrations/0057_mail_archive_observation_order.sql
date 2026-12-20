-- Retain absence for an ID not yet archived (e.g. delete delivered before
-- the listing call inserts its first copy), scoped to the durable mailbox.
CREATE TABLE facai.mail_archive_absence (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  external_id text NOT NULL,
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, account_id, external_id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES facai.mail_accounts(workspace_id,id) ON DELETE CASCADE
);
REVOKE ALL ON facai.mail_archive_absence FROM PUBLIC;

-- Keep a verified absence in the same observation order as positive snapshots.
-- A scan-wide eligibility time and the webhook enqueue time are not observations.
CREATE OR REPLACE FUNCTION facai.mark_local_mail_archive_missing(
  app_id text, region text, grant_ref text, ref text, sweep timestamptz
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE ws uuid; acct uuid;
BEGIN
  SELECT a.workspace_id,a.account_id INTO ws,acct
  FROM facai.local_tracking_account(app_id,region,grant_ref) a;
  IF NOT FOUND OR sweep IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  -- A concurrent disconnect acquires a conflicting account tuple lock.
  -- Recheck the same active binding before touching archived content.
  PERFORM 1 FROM facai.mail_accounts a
  WHERE (a.workspace_id,a.id)=(ws,acct) AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL AND a.visibility='workspace' AND a.connector='nylas'
    AND (a.provider_application_id,a.provider_region,a.grant_id)=(app_id,region,grant_ref)
  FOR KEY SHARE OF a;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO facai.mail_archive_absence AS a (workspace_id,account_id,external_id,observed_at)
  SELECT ws,acct,ref,sweep
  WHERE NOT EXISTS (SELECT 1 FROM facai.mail_messages m
    WHERE (m.workspace_id,m.account_id,m.external_id)=(ws,acct,ref))
  ON CONFLICT (workspace_id,account_id,external_id) DO UPDATE
  SET observed_at=greatest(a.observed_at,excluded.observed_at);
  UPDATE facai.mail_messages m
  SET deleted_at=coalesce(m.deleted_at,sweep), provider_observed_at=sweep
  WHERE (m.workspace_id,m.account_id,m.external_id)=(ws,acct,ref)
    AND (m.provider_observed_at IS NULL OR m.provider_observed_at <= sweep)
    AND (m.deleted_at IS NULL OR m.provider_observed_at IS DISTINCT FROM sweep);
END
$fn$;

CREATE OR REPLACE FUNCTION facai.write_local_mail_archive(app_id text, region text, grant_ref text, message jsonb, observed timestamptz, sweep timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid; acct uuid; thread_ref uuid; message_ref uuid; did_write boolean; prior_observed timestamptz; prior_deleted timestamptz;
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct FROM facai.local_tracking_account(app_id, region, grant_ref) a;
  IF coalesce(length(message->>'id'), 0) NOT BETWEEN 1 AND 1024 OR coalesce(length(message->>'thread_id'), 0) NOT BETWEEN 1 AND 1024 OR observed IS NULL THEN
    RAISE EXCEPTION 'Invalid message identity';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));
  -- A concurrent disconnect acquires a conflicting account tuple lock.
  -- Recheck the same active binding before touching archived content.
  PERFORM 1 FROM facai.mail_accounts a
  WHERE (a.workspace_id,a.id)=(ws,acct) AND a.disconnected_at IS NULL
    AND a.owner_user_id IS NULL AND a.visibility='workspace' AND a.connector='nylas'
    AND (a.provider_application_id,a.provider_region,a.grant_id)=(app_id,region,grant_ref)
  FOR KEY SHARE OF a;
  IF NOT FOUND THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM facai.mail_archive_absence a
    WHERE (a.workspace_id,a.account_id,a.external_id)=(ws,acct,message->>'id')
      AND a.observed_at >= observed
  ) THEN RETURN; END IF;
  DELETE FROM facai.mail_archive_absence a
  WHERE (a.workspace_id,a.account_id,a.external_id)=(ws,acct,message->>'id');
  -- A Sent label is authoritative even when From is a provider-authorized alias.
  -- Do not infer this from the sender header alone.
  IF jsonb_typeof(message->'folders') = 'array' AND EXISTS (
    SELECT 1 FROM facai.mail_accounts n
    WHERE (n.workspace_id,n.id)=(ws,acct) AND (
      (lower(n.provider) IN ('google','gmail') AND (message->'folders') ? 'SENT')
      OR EXISTS (SELECT 1 FROM facai.mail_folders f
        WHERE (f.workspace_id,f.account_id)=(ws,acct)
          AND '\sent'=ANY(f.attributes) AND (message->'folders') ? f.external_id)
    )
  ) THEN
    message := jsonb_set(message,'{direction}','"outbound"'::jsonb,true);
  END IF;

  SELECT m.id, m.provider_observed_at, m.deleted_at INTO message_ref, prior_observed, prior_deleted
  FROM facai.mail_messages m
  WHERE (m.workspace_id, m.account_id, m.external_id) = (ws, acct, message->>'id');
  IF (prior_deleted IS NOT NULL AND observed <= greatest(prior_deleted,prior_observed)) OR observed < prior_observed THEN
    -- A newer metadata-only snapshot can win ordering before the first body
    -- arrives; do not lose a live message's first body in that case.
    IF prior_deleted IS NULL AND jsonb_typeof(message->'body') = 'string' THEN
      INSERT INTO facai.mail_message_bodies (workspace_id, account_id, message_id, original_body, archived_at)
      VALUES (ws, acct, message_ref, message->>'body', observed)
      ON CONFLICT (workspace_id,account_id,message_id) DO NOTHING;
    END IF;
    UPDATE facai.mail_messages m SET archive_seen_at = greatest(m.archive_seen_at, sweep)
    WHERE (m.workspace_id, m.account_id, m.id) = (ws, acct, message_ref)
      AND m.archive_seen_at IS DISTINCT FROM greatest(m.archive_seen_at, sweep);
    RETURN;
  END IF;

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
      WHERE b.archived_at <= excluded.archived_at AND b.original_body IS DISTINCT FROM excluded.original_body;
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
    DELETE FROM facai.mail_attachments a WHERE a.workspace_id = ws AND a.message_id = message_ref
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(message->'attachments') v
        WHERE v->>'id'=a.external_id
      );
    INSERT INTO facai.mail_attachments AS a
      (workspace_id,message_id,external_id,filename,mime_type,byte_size,is_inline,content_id,content_disposition)
      SELECT DISTINCT ON (v->>'id') ws,message_ref,v->>'id',v->>'filename',v->>'content_type',(v->>'size')::bigint,
        coalesce((v->>'is_inline')::boolean,false),v->>'content_id',v->>'content_disposition'
      FROM jsonb_array_elements(message->'attachments') v WHERE length(v->>'id') BETWEEN 1 AND 1024
      ORDER BY v->>'id'
      ON CONFLICT (workspace_id,message_id,external_id) DO UPDATE SET
        filename=excluded.filename, mime_type=excluded.mime_type, byte_size=excluded.byte_size,
        is_inline=excluded.is_inline, content_id=excluded.content_id, content_disposition=excluded.content_disposition
      WHERE (a.filename,a.mime_type,a.byte_size,a.is_inline,a.content_id,a.content_disposition)
        IS DISTINCT FROM (excluded.filename,excluded.mime_type,excluded.byte_size,excluded.is_inline,
                          excluded.content_id,excluded.content_disposition);
  END IF;

  IF jsonb_typeof(message->'folders') = 'array' THEN
    INSERT INTO facai.mail_folders (workspace_id,account_id,external_id,name)
      SELECT ws,acct,f,f FROM jsonb_array_elements_text(message->'folders') f WHERE length(f) BETWEEN 1 AND 1024
      ON CONFLICT (workspace_id,account_id,external_id) DO NOTHING;
    DELETE FROM facai.mail_message_folders l USING facai.mail_folders f
    WHERE (l.workspace_id,l.account_id,l.folder_id)=(f.workspace_id,f.account_id,f.id)
      AND (l.workspace_id,l.account_id,l.message_id)=(ws,acct,message_ref)
      AND NOT (message->'folders') ? f.external_id;
    INSERT INTO facai.mail_message_folders (workspace_id,account_id,message_id,folder_id)
      SELECT ws,acct,message_ref,f.id FROM facai.mail_folders f
      WHERE f.workspace_id = ws AND f.account_id = acct AND (message->'folders') ? f.external_id ON CONFLICT DO NOTHING;
  END IF;
END
$fn$;


-- The reader and archive normalizer both treat explicit attachment disposition
-- as authoritative, even when a provider assigns the file a Content-ID.
CREATE FUNCTION facai.is_inline_only_archived_mail_part(disposition text, inline_flag boolean, cid text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $fn$
  WITH part AS (
    SELECT lower(btrim(split_part(coalesce(disposition,''),';',1))) AS disposition_kind,
           btrim(btrim(coalesce(cid,'')),'<>') AS content_id
  )
  SELECT char_length(content_id) BETWEEN 1 AND 256
    AND content_id !~ '[^[:alnum:]_.@+-]'
    AND disposition_kind <> 'attachment'
    AND (disposition_kind='inline' OR coalesce(inline_flag,true))
  FROM part
$fn$;
REVOKE ALL ON FUNCTION facai.is_inline_only_archived_mail_part(text,boolean,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION facai.list_local_mail_threads(app_id text, region text, grant_ref text,
  tab text, before_at timestamptz, before_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id,a.account_id,n.provider
    FROM facai.local_tracking_account(app_id,region,grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)
      AND s.sync_scope='nylas-archive-v1'
    WHERE (
      (tab IN ('important','other') AND lower(n.provider) IN ('google','gmail')
        AND (s.account_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
        )))
      OR (tab IN ('inbox','unread','starred','sent','all','archive','junk','trash')
        AND (s.last_success_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
        )))
    )
  ), label AS (
    SELECT CASE WHEN tab IN ('important','other','unread') THEN 'inbox' ELSE tab END AS role
  ), folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id,account_id)
    CROSS JOIN label
    WHERE ('\'||label.role)=ANY(f.attributes)
      OR (lower(s.provider) IN ('google','gmail') AND f.external_id = CASE label.role
        WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
  ), important_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id,account_id)
    WHERE tab IN ('important','other') AND f.external_id='IMPORTANT'
  ), gmail_archive_exclusions AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id,account_id)
    WHERE tab='archive' AND lower(s.provider) IN ('google','gmail')
      AND f.external_id IN ('INBOX','SENT','DRAFT','DRAFTS','SPAM','TRASH')
  ), ready AS (
    -- An empty classified projection is valid before the first message lands.
    SELECT * FROM scope WHERE tab IN ('important','other','all','starred')
      OR (tab='archive' AND lower(provider) IN ('google','gmail'))
      OR EXISTS (SELECT 1 FROM folders)
  ), active AS MATERIALIZED (
    SELECT m.workspace_id,m.account_id,m.id,m.thread_id,m.message_at,m.sender,m.recipients,
      m.subject,m.snippet,m.unread,m.starred,
      CASE WHEN tab='archive' AND lower(r.provider) IN ('google','gmail') THEN
        -- Gmail archives by removing INBOX, not by applying an Archive label.
        NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN gmail_archive_exclusions f ON f.id=l.folder_id
          WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
        )
      ELSE tab IN ('all','starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id=l.folder_id
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
      ) END AS in_view,
      tab='archive' AND lower(r.provider) IN ('google','gmail') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN facai.mail_folders f
          ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND (f.external_id='INBOX' OR '\inbox'=ANY(f.attributes))
      ) AS gmail_inbox,
      tab IN ('important','other') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN important_folders f ON f.id=l.folder_id
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
      ) AS important
    FROM ready r JOIN facai.mail_messages m USING (workspace_id,account_id)
    WHERE m.deleted_at IS NULL
  ), grouped AS (
    SELECT thread_id, max(coalesce(message_at,'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
      count(*) AS count, bool_or(unread) FILTER (WHERE in_view) AS unread, bool_or(starred) AS starred
    FROM active GROUP BY thread_id
    HAVING bool_or(in_view) AND NOT bool_or(gmail_inbox)
      AND (tab <> 'starred' OR bool_or(starred))
      AND (tab <> 'important' OR bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'other' OR NOT bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'unread' OR bool_or(unread) FILTER (WHERE in_view))
  ), page AS MATERIALIZED (
    SELECT * FROM grouped WHERE before_id IS NULL OR (sort_at,thread_id)<(before_at,before_id)
    ORDER BY sort_at DESC, thread_id DESC LIMIT 51
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM ready) THEN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'localId',p.thread_id,'providerId',t.external_id,'sortAt',p.sort_at,
      'subject',coalesce(m.subject,t.subject),'snippet',m.snippet,'date',extract(epoch FROM m.message_at)::bigint,
      'participantLists',jsonb_build_array(m.sender,m.recipients->'to',m.recipients->'cc'),
      'count',p.count,'unread',p.unread,'starred',p.starred,
      'hasAttachments',EXISTS(
        SELECT 1 FROM active a JOIN facai.mail_attachments x
        ON (x.workspace_id,x.message_id)=(a.workspace_id,a.id)
        WHERE a.thread_id=p.thread_id AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id))
    ) ORDER BY p.sort_at DESC,p.thread_id DESC)
    FROM page p
    CROSS JOIN LATERAL (
      SELECT a.workspace_id,a.account_id,a.message_at,a.sender,a.recipients,a.subject,a.snippet
      FROM active a WHERE a.thread_id=p.thread_id AND a.in_view
      ORDER BY a.message_at DESC NULLS LAST,a.id DESC LIMIT 1
    ) m
    JOIN facai.mail_threads t ON (t.workspace_id,t.account_id,t.id)=(m.workspace_id,m.account_id,p.thread_id)
  ),'[]'::jsonb) END
$fn$;

CREATE OR REPLACE FUNCTION facai.list_local_mail_conversations(
  app_id text,
  region text,
  grant_ref text,
  tab text,
  search_text text,
  before_at timestamptz,
  before_id uuid
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id, n.provider
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
      AND s.sync_scope = 'nylas-archive-v1'
    WHERE (
      (tab IN ('important', 'other') AND lower(n.provider) IN ('google', 'gmail')
        AND (s.account_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )))
      OR (tab IN ('inbox', 'unread', 'starred', 'sent', 'all', 'archive', 'junk', 'trash')
        AND (s.last_success_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM facai.mail_messages m
          WHERE (m.workspace_id, m.account_id) = (a.workspace_id, a.account_id) AND m.deleted_at IS NULL
        )))
    )
  ),
  label AS (
    SELECT CASE WHEN tab IN ('important', 'other', 'unread') THEN 'inbox' ELSE tab END AS role
  ),
  folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    CROSS JOIN label
    WHERE ('\' || label.role) = ANY(f.attributes)
      OR (lower(s.provider) IN ('google', 'gmail') AND f.external_id = CASE label.role
        WHEN 'inbox' THEN 'INBOX' WHEN 'sent' THEN 'SENT' WHEN 'junk' THEN 'SPAM' WHEN 'trash' THEN 'TRASH' END)
  ),
  isolated_folders AS MATERIALIZED (
    SELECT f.id,
      CASE WHEN ('\junk' = ANY(f.attributes) OR (lower(s.provider) IN ('google', 'gmail') AND f.external_id = 'SPAM')) THEN 'junk' ELSE 'trash' END AS iso_kind
    FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE '\junk' = ANY(f.attributes) OR '\trash' = ANY(f.attributes)
      OR (lower(s.provider) IN ('google', 'gmail') AND f.external_id IN ('SPAM', 'TRASH'))
  ),
  important_folders AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab IN ('important', 'other') AND f.external_id = 'IMPORTANT'
  ),
  gmail_archive_exclusions AS MATERIALIZED (
    SELECT f.id FROM scope s JOIN facai.mail_folders f USING (workspace_id, account_id)
    WHERE tab = 'archive' AND lower(s.provider) IN ('google', 'gmail')
      AND f.external_id IN ('INBOX', 'SENT', 'DRAFT', 'DRAFTS', 'SPAM', 'TRASH')
  ),
  ready AS (
    SELECT * FROM scope WHERE tab IN ('important', 'other', 'all', 'starred')
      OR (tab = 'archive' AND lower(provider) IN ('google', 'gmail'))
      OR EXISTS (SELECT 1 FROM folders)
  ),
  q AS (
    SELECT nullif(btrim(coalesce(search_text, '')), '') AS term
  ),
  active AS MATERIALIZED (
    SELECT
      m.workspace_id,
      m.account_id,
      m.id,
      m.thread_id,
      coalesce(ct.conversation_id, m.thread_id) AS logical_id,
      ct.conversation_id,
      m.message_at,
      m.sender,
      m.recipients,
      m.subject,
      m.snippet,
      m.unread,
      m.starred,
      EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN isolated_folders iso ON iso.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ) AS is_isolated,
      CASE WHEN tab = 'archive' AND lower(r.provider) IN ('google', 'gmail') THEN
        NOT EXISTS (
          SELECT 1 FROM facai.mail_message_folders l JOIN gmail_archive_exclusions f ON f.id = l.folder_id
          WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
        )
      ELSE tab IN ('all', 'starred') OR EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ) END AS in_view,
      tab = 'archive' AND lower(r.provider) IN ('google', 'gmail') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN facai.mail_folders f
          ON (f.workspace_id, f.account_id, f.id) = (l.workspace_id, l.account_id, l.folder_id)
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
          AND (f.external_id = 'INBOX' OR '\inbox' = ANY(f.attributes))
      ) AS gmail_inbox,
      tab IN ('important', 'other') AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l JOIN important_folders f ON f.id = l.folder_id
        WHERE (l.workspace_id, l.account_id, l.message_id) = (m.workspace_id, m.account_id, m.id)
      ) AS important,
      (SELECT term IS NULL OR (
        coalesce(m.subject, '') ILIKE ('%' || term || '%')
        OR coalesce(m.snippet, '') ILIKE ('%' || term || '%')
        OR EXISTS (
          SELECT 1 FROM facai.mail_message_participants p
          WHERE (p.workspace_id, p.account_id, p.message_id) = (m.workspace_id, m.account_id, m.id)
            AND (p.normalized_address ILIKE ('%' || lower(term) || '%') OR coalesce(p.display_name, '') ILIKE ('%' || term || '%'))
        )
      ) FROM q) AS matches_search
    FROM ready r
    JOIN facai.mail_messages m USING (workspace_id, account_id)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (m.workspace_id, m.account_id, m.thread_id)
      AND ct.unlinked_at IS NULL
    WHERE m.deleted_at IS NULL
  ),
  scoped_active AS MATERIALIZED (
    SELECT * FROM active
    WHERE (tab IN ('junk', 'trash') AND in_view)
       OR (tab NOT IN ('junk', 'trash') AND NOT is_isolated)
  ),
  grouped AS (
    SELECT
      logical_id,
      max(conversation_id::text)::uuid AS conversation_id,
      max(coalesce(message_at, 'epoch'::timestamptz)) FILTER (WHERE in_view) AS sort_at,
      count(*) AS count,
      count(DISTINCT thread_id) AS provider_thread_count,
      bool_or(unread) FILTER (WHERE in_view) AS unread,
      bool_or(starred) AS starred
    FROM scoped_active
    GROUP BY logical_id
    HAVING bool_or(in_view)
      AND bool_or(matches_search)
      AND (tab <> 'archive' OR NOT bool_or(gmail_inbox))
      AND (tab <> 'starred' OR bool_or(starred))
      AND (tab <> 'important' OR bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'other' OR NOT bool_or(important) FILTER (WHERE in_view))
      AND (tab <> 'unread' OR bool_or(unread) FILTER (WHERE in_view))
  ),
  page AS MATERIALIZED (
    SELECT * FROM grouped
    WHERE before_id IS NULL OR (sort_at, logical_id) < (before_at, before_id)
    ORDER BY sort_at DESC, logical_id DESC
    LIMIT 51
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM ready) THEN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'localId', p.logical_id,
      'conversationId', p.conversation_id,
      'isMerged', (p.conversation_id IS NOT NULL AND p.provider_thread_count > 1),
      'providerThreadCount', p.provider_thread_count,
      'customSubject', conv.custom_subject,
      'providerId', t.external_id,
      'sortAt', p.sort_at,
      'subject', coalesce(conv.custom_subject, m.subject, t.subject),
      'snippet', m.snippet,
      'date', extract(epoch FROM m.message_at)::bigint,
      'participantLists', jsonb_build_array(m.sender, m.recipients->'to', m.recipients->'cc'),
      'count', p.count,
      'unread', coalesce(p.unread, false),
      'starred', coalesce(p.starred, false),
      'hasAttachments', EXISTS (
        SELECT 1 FROM scoped_active a JOIN facai.mail_attachments x
          ON (x.workspace_id, x.message_id) = (a.workspace_id, a.id)
        WHERE a.logical_id = p.logical_id AND NOT facai.is_inline_only_archived_mail_part(x.content_disposition,x.is_inline,x.content_id)
      )
    ) ORDER BY p.sort_at DESC, p.logical_id DESC)
    FROM page p
    CROSS JOIN LATERAL (
      SELECT a.workspace_id, a.account_id, a.thread_id, a.message_at, a.sender, a.recipients, a.subject, a.snippet
      FROM scoped_active a
      WHERE a.logical_id = p.logical_id AND a.in_view
      ORDER BY a.message_at DESC NULLS LAST, a.id DESC
      LIMIT 1
    ) m
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id, conv.account_id, conv.id) = (m.workspace_id, m.account_id, p.conversation_id)
  ), '[]'::jsonb) END
$fn$;

-- Explicit retry starts a rejected pagination cursor from its folder start.
CREATE OR REPLACE FUNCTION facai.retry_local_mail_archive(app_id text, region text, grant_ref text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  UPDATE facai.mail_sync_state s SET checkpoint=(checkpoint - 'nextAt' - 'error' -
    CASE WHEN checkpoint->>'error'='mail_cursor_expired'
      THEN ARRAY['cursor','cursorHistory','folderPages','cursorResets','finishedAt']::text[]
      ELSE ARRAY[]::text[] END) ||
    '{"state":"retrying","attempts":0}'::jsonb
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  WHERE s.workspace_id=a.workspace_id AND s.account_id=a.account_id AND s.sync_scope='nylas-archive-v1'
    AND s.checkpoint->>'state' IN ('retrying','failed')
    AND (s.checkpoint->>'leaseUntil' IS NULL OR (s.checkpoint->>'leaseUntil')::timestamptz <= now())
$fn$;


-- Sidebar count follows visible conversation rows, not raw provider threads.
CREATE FUNCTION facai.local_mail_inbox_conversation_total(app_id text, region text, grant_ref text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT (
    SELECT count(DISTINCT coalesce(c.conversation_id,m.thread_id)) FROM facai.mail_messages m
    LEFT JOIN facai.mail_conversation_threads c
      ON (c.workspace_id,c.account_id,c.thread_id)=(m.workspace_id,m.account_id,m.thread_id)
      AND c.unlinked_at IS NULL
    WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id)
      AND m.deleted_at IS NULL
      AND EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
      )
      AND NOT EXISTS (
        SELECT 1 FROM facai.mail_message_folders l
        JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id)=(m.workspace_id,m.account_id,m.id)
          AND (f.attributes && ARRAY[E'\\junk',E'\\trash']
            OR (lower(n.provider) IN ('google','gmail') AND f.external_id IN ('SPAM','TRASH')))
      )
  )
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_accounts n ON (n.workspace_id,n.id)=(a.workspace_id,a.account_id)
  LEFT JOIN facai.mail_sync_state s ON (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)
    AND s.sync_scope='nylas-archive-v1'
  WHERE (s.last_success_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM facai.mail_messages m
      WHERE (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id) AND m.deleted_at IS NULL
    ))
    AND EXISTS (
      SELECT 1 FROM facai.mail_folders f WHERE (f.workspace_id,f.account_id)=(a.workspace_id,a.account_id)
        AND ('\inbox'=ANY(f.attributes) OR (lower(n.provider) IN ('google','gmail') AND f.external_id='INBOX'))
    )
$fn$;

REVOKE ALL ON FUNCTION facai.local_mail_inbox_conversation_total(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.local_mail_inbox_conversation_total(text, text, text) TO getrich_mail_app;
