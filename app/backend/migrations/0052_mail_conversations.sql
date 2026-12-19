-- Logical Mail Conversation layer: independent, persistent, reversible thread merging.
-- Raw mail_threads and mail_messages remain untouched as the source of truth.

CREATE TABLE facai.mail_conversations (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  custom_subject text CHECK (custom_subject IS NULL OR length(custom_subject) <= 1024),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, account_id, id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES facai.mail_accounts(workspace_id, id) ON DELETE RESTRICT
);

CREATE INDEX mail_conversations_account_updated
  ON facai.mail_conversations (workspace_id, account_id, updated_at DESC, id);

CREATE TABLE facai.mail_conversation_threads (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  link_source text NOT NULL CHECK (link_source IN ('automatic_reply', 'manual', 'message_reference')),
  linked_by_user_id uuid,
  linked_at timestamptz NOT NULL DEFAULT now(),
  unlinked_at timestamptz,
  unlinked_by_user_id uuid,
  PRIMARY KEY (workspace_id, account_id, conversation_id, thread_id),
  FOREIGN KEY (workspace_id, account_id, conversation_id)
    REFERENCES facai.mail_conversations(workspace_id, account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, account_id, thread_id)
    REFERENCES facai.mail_threads(workspace_id, account_id, id) ON DELETE RESTRICT
);

-- At most one active logical conversation per raw provider thread.
CREATE UNIQUE INDEX mail_conversation_threads_active_thread
  ON facai.mail_conversation_threads (workspace_id, account_id, thread_id)
  WHERE unlinked_at IS NULL;

CREATE INDEX mail_conversation_threads_by_conv
  ON facai.mail_conversation_threads (workspace_id, account_id, conversation_id)
  WHERE unlinked_at IS NULL;

-- Records explicit user unlinks so historical syncs or stale send receipts never re-link them.
CREATE TABLE facai.mail_conversation_unlinks (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  unlinked_by_user_id uuid,
  unlinked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, account_id, conversation_id, thread_id),
  FOREIGN KEY (workspace_id, account_id, thread_id)
    REFERENCES facai.mail_threads(workspace_id, account_id, id) ON DELETE CASCADE
);

-- Durable send-intent tracking for automatic reply merging & delayed sync reconciliation.
CREATE TABLE facai.mail_conversation_pending_links (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 256),
  source_thread_id uuid NOT NULL,
  source_message_id uuid,
  sent_provider_message_id text,
  sent_provider_thread_id text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'linked', 'same_thread', 'cancelled', 'suppressed', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, account_id, request_key),
  FOREIGN KEY (workspace_id, account_id, source_thread_id)
    REFERENCES facai.mail_threads(workspace_id, account_id, id) ON DELETE CASCADE
);

CREATE INDEX mail_conversation_pending_links_open
  ON facai.mail_conversation_pending_links (workspace_id, account_id, sent_provider_message_id)
  WHERE status = 'pending';

-- Internal helper: resolve a target reference (conversation UUID, thread UUID, or provider external_id)
CREATE FUNCTION facai.resolve_local_mail_conversation_target(
  app_id text,
  region text,
  grant_ref text,
  target_ref text
)
RETURNS TABLE (
  workspace_id uuid,
  account_id uuid,
  conversation_id uuid,
  thread_id uuid,
  provider_thread_id text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS (
    SELECT a.workspace_id, a.account_id
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
  ),
  parsed_uuid AS (
    SELECT CASE
      WHEN target_ref ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN target_ref::uuid
      ELSE NULL
    END AS uid
  ),
  by_conv AS (
    SELECT s.workspace_id, s.account_id, c.id AS conversation_id, NULL::uuid AS thread_id, NULL::text AS provider_thread_id
    FROM scope s
    CROSS JOIN parsed_uuid p
    JOIN facai.mail_conversations c
      ON (c.workspace_id, c.account_id, c.id) = (s.workspace_id, s.account_id, p.uid)
    WHERE p.uid IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM facai.mail_conversation_threads ct
        WHERE (ct.workspace_id, ct.account_id, ct.conversation_id) = (c.workspace_id, c.account_id, c.id)
          AND ct.unlinked_at IS NULL
      )
  ),
  by_thread AS (
    SELECT s.workspace_id, s.account_id, ct.conversation_id, t.id AS thread_id, t.external_id AS provider_thread_id
    FROM scope s
    CROSS JOIN parsed_uuid p
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id) = (s.workspace_id, s.account_id)
      AND (t.id = p.uid OR t.external_id = target_ref)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (t.workspace_id, t.account_id, t.id)
      AND ct.unlinked_at IS NULL
    WHERE NOT EXISTS (SELECT 1 FROM by_conv)
    LIMIT 1
  )
  SELECT * FROM by_conv
  UNION ALL
  SELECT * FROM by_thread
$fn$;

-- Internal helper: link two raw threads into a logical conversation atomically.
CREATE FUNCTION facai.link_local_mail_threads_internal(
  ws uuid,
  acct uuid,
  source_thread uuid,
  target_thread uuid,
  link_src text,
  actor_user uuid DEFAULT NULL,
  preferred_conv uuid DEFAULT NULL,
  respect_unlinks boolean DEFAULT false
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  src_conv uuid;
  tgt_conv uuid;
  chosen_conv uuid;
  now_ts timestamptz := now();
BEGIN
  IF source_thread IS NULL OR target_thread IS NULL OR source_thread = target_thread THEN
    SELECT ct.conversation_id INTO src_conv
    FROM facai.mail_conversation_threads ct
    WHERE (ct.workspace_id, ct.account_id, ct.thread_id) = (ws, acct, source_thread)
      AND ct.unlinked_at IS NULL;
    RETURN src_conv;
  END IF;

  SELECT ct.conversation_id INTO src_conv
  FROM facai.mail_conversation_threads ct
  WHERE (ct.workspace_id, ct.account_id, ct.thread_id) = (ws, acct, source_thread)
    AND ct.unlinked_at IS NULL;

  SELECT ct.conversation_id INTO tgt_conv
  FROM facai.mail_conversation_threads ct
  WHERE (ct.workspace_id, ct.account_id, ct.thread_id) = (ws, acct, target_thread)
    AND ct.unlinked_at IS NULL;

  IF src_conv IS NOT NULL AND src_conv = tgt_conv THEN
    RETURN src_conv;
  END IF;

  IF respect_unlinks THEN
    IF src_conv IS NOT NULL AND EXISTS (
      SELECT 1 FROM facai.mail_conversation_unlinks u
      WHERE (u.workspace_id, u.account_id, u.conversation_id, u.thread_id) = (ws, acct, src_conv, target_thread)
    ) THEN
      RETURN NULL;
    END IF;
    IF tgt_conv IS NOT NULL AND EXISTS (
      SELECT 1 FROM facai.mail_conversation_unlinks u
      WHERE (u.workspace_id, u.account_id, u.conversation_id, u.thread_id) = (ws, acct, tgt_conv, source_thread)
    ) THEN
      RETURN NULL;
    END IF;
  END IF;

  IF preferred_conv IS NOT NULL AND (preferred_conv = src_conv OR preferred_conv = tgt_conv) THEN
    chosen_conv := preferred_conv;
  ELSIF src_conv IS NOT NULL THEN
    chosen_conv := src_conv;
  ELSIF tgt_conv IS NOT NULL THEN
    chosen_conv := tgt_conv;
  ELSE
    INSERT INTO facai.mail_conversations (workspace_id, account_id, created_at, updated_at)
    VALUES (ws, acct, now_ts, now_ts)
    RETURNING id INTO chosen_conv;
  END IF;

  -- Migrate threads from the other conversation if merging two existing conversations
  IF src_conv IS NOT NULL AND src_conv <> chosen_conv THEN
    INSERT INTO facai.mail_conversation_threads
      (workspace_id, account_id, conversation_id, thread_id, link_source, linked_by_user_id, linked_at, unlinked_at, unlinked_by_user_id)
    SELECT ws, acct, chosen_conv, ct.thread_id, ct.link_source, coalesce(actor_user, ct.linked_by_user_id), ct.linked_at, NULL, NULL
    FROM facai.mail_conversation_threads ct
    WHERE (ct.workspace_id, ct.account_id, ct.conversation_id) = (ws, acct, src_conv)
      AND ct.unlinked_at IS NULL
    ON CONFLICT (workspace_id, account_id, conversation_id, thread_id) DO UPDATE SET
      unlinked_at = NULL,
      unlinked_by_user_id = NULL,
      linked_at = now_ts,
      linked_by_user_id = coalesce(actor_user, facai.mail_conversation_threads.linked_by_user_id);

    UPDATE facai.mail_conversation_threads
    SET unlinked_at = now_ts, unlinked_by_user_id = actor_user
    WHERE (workspace_id, account_id, conversation_id) = (ws, acct, src_conv)
      AND unlinked_at IS NULL;
  END IF;

  IF tgt_conv IS NOT NULL AND tgt_conv <> chosen_conv THEN
    INSERT INTO facai.mail_conversation_threads
      (workspace_id, account_id, conversation_id, thread_id, link_source, linked_by_user_id, linked_at, unlinked_at, unlinked_by_user_id)
    SELECT ws, acct, chosen_conv, ct.thread_id, ct.link_source, coalesce(actor_user, ct.linked_by_user_id), ct.linked_at, NULL, NULL
    FROM facai.mail_conversation_threads ct
    WHERE (ct.workspace_id, ct.account_id, ct.conversation_id) = (ws, acct, tgt_conv)
      AND ct.unlinked_at IS NULL
    ON CONFLICT (workspace_id, account_id, conversation_id, thread_id) DO UPDATE SET
      unlinked_at = NULL,
      unlinked_by_user_id = NULL,
      linked_at = now_ts,
      linked_by_user_id = coalesce(actor_user, facai.mail_conversation_threads.linked_by_user_id);

    UPDATE facai.mail_conversation_threads
    SET unlinked_at = now_ts, unlinked_by_user_id = actor_user
    WHERE (workspace_id, account_id, conversation_id) = (ws, acct, tgt_conv)
      AND unlinked_at IS NULL;
  END IF;

  -- Ensure both source_thread and target_thread are active in chosen_conv
  INSERT INTO facai.mail_conversation_threads
    (workspace_id, account_id, conversation_id, thread_id, link_source, linked_by_user_id, linked_at, unlinked_at, unlinked_by_user_id)
  VALUES
    (ws, acct, chosen_conv, source_thread, link_src, actor_user, now_ts, NULL, NULL),
    (ws, acct, chosen_conv, target_thread, link_src, actor_user, now_ts, NULL, NULL)
  ON CONFLICT (workspace_id, account_id, conversation_id, thread_id) DO UPDATE SET
    unlinked_at = NULL,
    unlinked_by_user_id = NULL,
    link_source = CASE
      WHEN facai.mail_conversation_threads.unlinked_at IS NOT NULL THEN excluded.link_source
      ELSE facai.mail_conversation_threads.link_source
    END,
    linked_by_user_id = coalesce(actor_user, facai.mail_conversation_threads.linked_by_user_id),
    linked_at = CASE
      WHEN facai.mail_conversation_threads.unlinked_at IS NOT NULL THEN now_ts
      ELSE facai.mail_conversation_threads.linked_at
    END;

  IF NOT respect_unlinks THEN
    DELETE FROM facai.mail_conversation_unlinks
    WHERE (workspace_id, account_id, conversation_id) = (ws, acct, chosen_conv)
      AND thread_id IN (source_thread, target_thread);
  END IF;

  UPDATE facai.mail_conversations
  SET updated_at = now_ts
  WHERE (workspace_id, account_id, id) = (ws, acct, chosen_conv);

  RETURN chosen_conv;
END
$fn$;

-- Record reply send intent before or when queuing send job.
CREATE FUNCTION facai.record_mail_send_intent(
  app_id text,
  region text,
  grant_ref text,
  req_key text,
  source_thread_ref text,
  source_message_ref text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  src_thread uuid;
  src_msg uuid;
  intent_id uuid;
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  INSERT INTO facai.mail_threads (workspace_id, account_id, external_id)
  VALUES (ws, acct, source_thread_ref)
  ON CONFLICT (workspace_id, account_id, external_id) DO NOTHING;

  SELECT id INTO STRICT src_thread
  FROM facai.mail_threads
  WHERE (workspace_id, account_id, external_id) = (ws, acct, source_thread_ref);

  IF source_message_ref IS NOT NULL AND length(source_message_ref) > 0 THEN
    SELECT id INTO src_msg
    FROM facai.mail_messages
    WHERE (workspace_id, account_id, external_id) = (ws, acct, source_message_ref);
  END IF;

  INSERT INTO facai.mail_conversation_pending_links
    (workspace_id, account_id, request_key, source_thread_id, source_message_id, status)
  VALUES (ws, acct, req_key, src_thread, src_msg, 'pending')
  ON CONFLICT (workspace_id, account_id, request_key) DO UPDATE SET
    updated_at = now()
  RETURNING id INTO intent_id;

  RETURN intent_id;
END
$fn$;

-- Cancel pending send intent when scheduled/delayed email is cancelled.
CREATE FUNCTION facai.cancel_mail_send_intent(
  app_id text,
  region text,
  grant_ref text,
  req_key text
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  UPDATE facai.mail_conversation_pending_links p
  SET status = 'cancelled', updated_at = now()
  FROM facai.local_tracking_account(app_id, region, grant_ref) a
  WHERE (p.workspace_id, p.account_id) = (a.workspace_id, a.account_id)
    AND p.request_key = req_key
    AND p.status = 'pending'
$fn$;

-- Complete automatic reply link after provider confirms send.
-- Never fails the send itself; returns conversation_id if linked, NULL otherwise.
CREATE FUNCTION facai.complete_mail_send_link(
  app_id text,
  region text,
  grant_ref text,
  req_key text,
  sent_msg_ext text,
  sent_thread_ext text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  pending_row facai.mail_conversation_pending_links%ROWTYPE;
  src_ext text;
  tgt_thread uuid;
  conv_id uuid;
  resolved_thread_ext text := nullif(btrim(coalesce(sent_thread_ext, '')), '');
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  SELECT * INTO pending_row
  FROM facai.mail_conversation_pending_links p
  WHERE (p.workspace_id, p.account_id, p.request_key) = (ws, acct, req_key);

  IF NOT FOUND OR pending_row.status IN ('cancelled', 'same_thread', 'linked', 'suppressed') THEN
    RETURN NULL;
  END IF;

  SELECT external_id INTO src_ext
  FROM facai.mail_threads
  WHERE (workspace_id, account_id, id) = (ws, acct, pending_row.source_thread_id);

  IF resolved_thread_ext IS NULL THEN
    -- Provider did not return thread_id immediately; check if message already synced locally.
    SELECT m.thread_id, t.external_id INTO tgt_thread, resolved_thread_ext
    FROM facai.mail_messages m
    JOIN facai.mail_threads t ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    WHERE (m.workspace_id, m.account_id, m.external_id) = (ws, acct, sent_msg_ext);
  END IF;

  IF resolved_thread_ext IS NULL THEN
    UPDATE facai.mail_conversation_pending_links
    SET sent_provider_message_id = sent_msg_ext,
        updated_at = now()
    WHERE (workspace_id, account_id, id) = (ws, acct, pending_row.id);
    RETURN NULL;
  END IF;

  IF resolved_thread_ext = src_ext THEN
    UPDATE facai.mail_conversation_pending_links
    SET sent_provider_message_id = sent_msg_ext,
        sent_provider_thread_id = resolved_thread_ext,
        status = 'same_thread',
        updated_at = now()
    WHERE (workspace_id, account_id, id) = (ws, acct, pending_row.id);
    RETURN NULL;
  END IF;

  -- Ensure target thread row exists locally so logical conversation link is durable immediately.
  INSERT INTO facai.mail_threads (workspace_id, account_id, external_id)
  VALUES (ws, acct, resolved_thread_ext)
  ON CONFLICT (workspace_id, account_id, external_id) DO NOTHING;

  SELECT id INTO STRICT tgt_thread
  FROM facai.mail_threads
  WHERE (workspace_id, account_id, external_id) = (ws, acct, resolved_thread_ext);

  conv_id := facai.link_local_mail_threads_internal(
    ws, acct, pending_row.source_thread_id, tgt_thread, 'automatic_reply', NULL, NULL, true
  );

  UPDATE facai.mail_conversation_pending_links
  SET sent_provider_message_id = sent_msg_ext,
      sent_provider_thread_id = resolved_thread_ext,
      status = CASE WHEN conv_id IS NOT NULL THEN 'linked' ELSE 'suppressed' END,
      updated_at = now()
  WHERE (workspace_id, account_id, id) = (ws, acct, pending_row.id);

  RETURN conv_id;
END
$fn$;

-- Reconcile any pending links when new messages arrive via sync or webhook.
CREATE FUNCTION facai.reconcile_pending_mail_links(
  app_id text,
  region text,
  grant_ref text
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  rec record;
  src_ext text;
  conv_id uuid;
  processed integer := 0;
BEGIN
  SELECT a.workspace_id, a.account_id INTO ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;
  IF NOT FOUND THEN RETURN 0; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  FOR rec IN
    SELECT p.id, p.source_thread_id, m.thread_id AS target_thread_id, t.external_id AS target_ext
    FROM facai.mail_conversation_pending_links p
    JOIN facai.mail_messages m
      ON (m.workspace_id, m.account_id, m.external_id) = (p.workspace_id, p.account_id, p.sent_provider_message_id)
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (m.workspace_id, m.account_id, m.thread_id)
    WHERE (p.workspace_id, p.account_id) = (ws, acct)
      AND p.status = 'pending'
      AND p.sent_provider_message_id IS NOT NULL
      AND m.deleted_at IS NULL
  LOOP
    SELECT external_id INTO src_ext
    FROM facai.mail_threads
    WHERE (workspace_id, account_id, id) = (ws, acct, rec.source_thread_id);

    IF rec.target_ext = src_ext THEN
      UPDATE facai.mail_conversation_pending_links
      SET sent_provider_thread_id = rec.target_ext, status = 'same_thread', updated_at = now()
      WHERE (workspace_id, account_id, id) = (ws, acct, rec.id);
    ELSE
      conv_id := facai.link_local_mail_threads_internal(
        ws, acct, rec.source_thread_id, rec.target_thread_id, 'automatic_reply', NULL, NULL, true
      );
      UPDATE facai.mail_conversation_pending_links
      SET sent_provider_thread_id = rec.target_ext,
          status = CASE WHEN conv_id IS NOT NULL THEN 'linked' ELSE 'suppressed' END,
          updated_at = now()
      WHERE (workspace_id, account_id, id) = (ws, acct, rec.id);
    END IF;
    processed := processed + 1;
  END LOOP;

  RETURN processed;
END
$fn$;

-- List logical conversations (aggregates merged threads BEFORE pagination & sorting).
-- Spam and Trash remain strictly isolated from normal folders.
CREATE FUNCTION facai.list_local_mail_conversations(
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
        WHERE a.logical_id = p.logical_id AND NOT x.is_inline AND x.content_id IS NULL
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

-- Read a page of messages for a logical conversation (or a single raw thread when scope_mode='original_thread').
CREATE FUNCTION facai.read_local_mail_conversation_page(
  app_id text,
  region text,
  grant_ref text,
  target_ref text,
  before_at timestamptz,
  before_id uuid,
  scope_mode text DEFAULT 'conversation'
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH resolved AS (
    SELECT r.workspace_id, r.account_id, r.conversation_id, r.thread_id, s.checkpoint->>'lastSyncedAt' AS synced_at
    FROM facai.resolve_local_mail_conversation_target(app_id, region, grant_ref, target_ref) r
    LEFT JOIN facai.mail_sync_state s
      ON (s.workspace_id, s.account_id) = (r.workspace_id, r.account_id)
      AND s.sync_scope = 'nylas-archive-v1'
    LIMIT 1
  ),
  member_threads AS MATERIALIZED (
    SELECT res.workspace_id, res.account_id, res.conversation_id, t.id AS thread_id, t.external_id AS provider_thread_id
    FROM resolved res
    JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.conversation_id) = (res.workspace_id, res.account_id, res.conversation_id)
      AND ct.unlinked_at IS NULL
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (ct.workspace_id, ct.account_id, ct.thread_id)
    WHERE scope_mode <> 'original_thread' AND res.conversation_id IS NOT NULL
    UNION
    SELECT res.workspace_id, res.account_id, res.conversation_id, t.id AS thread_id, t.external_id AS provider_thread_id
    FROM resolved res
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (res.workspace_id, res.account_id, res.thread_id)
    WHERE (scope_mode = 'original_thread' OR res.conversation_id IS NULL) AND res.thread_id IS NOT NULL
  ),
  page AS MATERIALIZED (
    SELECT
      m.workspace_id,
      m.account_id,
      m.id,
      m.external_id,
      mt.thread_id AS original_thread_id,
      mt.provider_thread_id AS original_provider_thread_id,
      mt.conversation_id,
      m.message_at,
      m.subject,
      m.snippet,
      m.sender,
      m.recipients,
      m.unread,
      m.starred,
      coalesce(m.message_at, 'epoch'::timestamptz) AS sort_at
    FROM member_threads mt
    JOIN facai.mail_messages m
      ON (m.workspace_id, m.account_id, m.thread_id) = (mt.workspace_id, mt.account_id, mt.thread_id)
    WHERE m.deleted_at IS NULL
      AND (before_id IS NULL OR (coalesce(m.message_at, 'epoch'::timestamptz), m.id) < (before_at, before_id))
    ORDER BY sort_at DESC, m.id DESC
    LIMIT 16
  )
  SELECT jsonb_build_object(
    'syncedAt', r.synced_at,
    'conversationId', r.conversation_id,
    'messages', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'localId', m.id,
        'sortAt', m.sort_at,
        'id', m.external_id,
        'thread_id', m.original_provider_thread_id,
        'originalThreadId', m.original_thread_id,
        'conversationId', m.conversation_id,
        'date', extract(epoch FROM m.message_at)::bigint,
        'subject', m.subject,
        'snippet', m.snippet,
        'from', m.sender,
        'to', m.recipients->'to',
        'cc', m.recipients->'cc',
        'bcc', m.recipients->'bcc',
        'reply_to', m.recipients->'reply_to',
        'unread', m.unread,
        'starred', m.starred,
        'attachments', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', a.external_id,
            'filename', a.filename,
            'content_type', a.mime_type,
            'size', a.byte_size,
            'is_inline', a.is_inline,
            'content_id', a.content_id,
            'content_disposition', a.content_disposition
          ))
          FROM (
            SELECT * FROM facai.mail_attachments x
            WHERE (x.workspace_id, x.message_id) = (m.workspace_id, m.id)
            ORDER BY x.external_id
            LIMIT 50
          ) a
        ), '[]'::jsonb)
      ) ORDER BY m.sort_at DESC, m.id DESC)
      FROM page m
    ), '[]'::jsonb)
  )
  FROM resolved r
$fn$;

-- Metadata for a logical conversation or raw thread.
CREATE FUNCTION facai.get_local_mail_conversation_meta(
  app_id text,
  region text,
  grant_ref text,
  target_ref text
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH resolved AS (
    SELECT * FROM facai.resolve_local_mail_conversation_target(app_id, region, grant_ref, target_ref)
    LIMIT 1
  ),
  threads AS (
    SELECT
      t.id AS thread_id,
      t.external_id AS provider_thread_id,
      coalesce(
        (SELECT m.subject FROM facai.mail_messages m
         WHERE (m.workspace_id, m.account_id, m.thread_id) = (t.workspace_id, t.account_id, t.id)
           AND m.deleted_at IS NULL
         ORDER BY m.message_at DESC NULLS LAST, m.id DESC LIMIT 1),
        t.subject
      ) AS subject,
      (SELECT count(*)::int FROM facai.mail_messages m
       WHERE (m.workspace_id, m.account_id, m.thread_id) = (t.workspace_id, t.account_id, t.id)
         AND m.deleted_at IS NULL) AS message_count,
      coalesce(
        (SELECT max(m.message_at) FROM facai.mail_messages m
         WHERE (m.workspace_id, m.account_id, m.thread_id) = (t.workspace_id, t.account_id, t.id)
           AND m.deleted_at IS NULL),
        t.last_activity_at
      ) AS last_activity_at,
      ct.link_source,
      ct.linked_at
    FROM resolved r
    JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.conversation_id) = (r.workspace_id, r.account_id, r.conversation_id)
      AND ct.unlinked_at IS NULL
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (ct.workspace_id, ct.account_id, ct.thread_id)
    WHERE r.conversation_id IS NOT NULL
    UNION ALL
    SELECT
      t.id AS thread_id,
      t.external_id AS provider_thread_id,
      coalesce(
        (SELECT m.subject FROM facai.mail_messages m
         WHERE (m.workspace_id, m.account_id, m.thread_id) = (t.workspace_id, t.account_id, t.id)
           AND m.deleted_at IS NULL
         ORDER BY m.message_at DESC NULLS LAST, m.id DESC LIMIT 1),
        t.subject
      ) AS subject,
      (SELECT count(*)::int FROM facai.mail_messages m
       WHERE (m.workspace_id, m.account_id, m.thread_id) = (t.workspace_id, t.account_id, t.id)
         AND m.deleted_at IS NULL) AS message_count,
      coalesce(
        (SELECT max(m.message_at) FROM facai.mail_messages m
         WHERE (m.workspace_id, m.account_id, m.thread_id) = (t.workspace_id, t.account_id, t.id)
           AND m.deleted_at IS NULL),
        t.last_activity_at
      ) AS last_activity_at,
      NULL::text AS link_source,
      NULL::timestamptz AS linked_at
    FROM resolved r
    JOIN facai.mail_threads t
      ON (t.workspace_id, t.account_id, t.id) = (r.workspace_id, r.account_id, r.thread_id)
    WHERE r.conversation_id IS NULL AND r.thread_id IS NOT NULL
  ),
  pending AS (
    SELECT count(*)::int AS cnt
    FROM resolved r
    JOIN facai.mail_conversation_pending_links p
      ON (p.workspace_id, p.account_id) = (r.workspace_id, r.account_id)
      AND p.status = 'pending'
      AND (
        p.source_thread_id = r.thread_id
        OR (r.conversation_id IS NOT NULL AND p.source_thread_id IN (SELECT thread_id FROM threads))
      )
  )
  SELECT jsonb_build_object(
    'conversationId', r.conversation_id,
    'customSubject', c.custom_subject,
    'isMerged', (r.conversation_id IS NOT NULL AND (SELECT count(*) FROM threads) > 1),
    'providerThreadCount', (SELECT count(*)::int FROM threads),
    'messageCount', coalesce((SELECT sum(message_count)::int FROM threads), 0),
    'pendingLinkCount', coalesce((SELECT cnt FROM pending), 0),
    'threads', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'threadId', th.thread_id,
        'providerThreadId', th.provider_thread_id,
        'subject', th.subject,
        'messageCount', th.message_count,
        'lastActivityAt', extract(epoch FROM th.last_activity_at)::bigint,
        'linkSource', th.link_source,
        'linkedAt', CASE WHEN th.linked_at IS NOT NULL THEN to_char(th.linked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
      ) ORDER BY th.last_activity_at DESC NULLS LAST, th.thread_id ASC)
      FROM threads th
    ), '[]'::jsonb)
  )
  FROM resolved r
  LEFT JOIN facai.mail_conversations c
    ON (c.workspace_id, c.account_id, c.id) = (r.workspace_id, r.account_id, r.conversation_id)
$fn$;

-- Manual merge of two or more threads/conversations within the same mailbox account.
CREATE FUNCTION facai.merge_local_mail_conversations(
  app_id text,
  region text,
  grant_ref text,
  target_refs text[],
  actor_user_id uuid DEFAULT NULL,
  preferred_conversation_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  resolved_threads uuid[] := ARRAY[]::uuid[];
  ref_item text;
  r_conv uuid;
  r_thread uuid;
  base_thread uuid;
  other_thread uuid;
  chosen_conv uuid;
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;

  IF coalesce(cardinality(target_refs), 0) < 2 THEN
    RAISE EXCEPTION 'At least two targets are required for merge';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  FOREACH ref_item IN ARRAY target_refs LOOP
    SELECT conversation_id, thread_id INTO r_conv, r_thread
    FROM facai.resolve_local_mail_conversation_target(app_id, region, grant_ref, ref_item)
    LIMIT 1;
    IF r_conv IS NOT NULL THEN
      SELECT array_agg(ct.thread_id) INTO resolved_threads
      FROM (
        SELECT unnest(resolved_threads) AS thread_id
        UNION
        SELECT ct2.thread_id FROM facai.mail_conversation_threads ct2
        WHERE (ct2.workspace_id, ct2.account_id, ct2.conversation_id) = (ws, acct, r_conv)
          AND ct2.unlinked_at IS NULL
      ) ct;
    ELSIF r_thread IS NOT NULL THEN
      resolved_threads := array_append(resolved_threads, r_thread);
    ELSE
      RAISE EXCEPTION 'Target thread or conversation not found';
    END IF;
  END LOOP;

  SELECT array_agg(DISTINCT x) INTO resolved_threads FROM unnest(resolved_threads) AS x;
  IF coalesce(cardinality(resolved_threads), 0) < 2 THEN
    RAISE EXCEPTION 'At least two distinct threads are required for merge';
  END IF;

  base_thread := resolved_threads[1];
  FOREACH other_thread IN ARRAY resolved_threads[2:array_length(resolved_threads, 1)] LOOP
    chosen_conv := facai.link_local_mail_threads_internal(
      ws, acct, base_thread, other_thread, 'manual', actor_user_id, preferred_conversation_id, false
    );
  END LOOP;

  RETURN facai.get_local_mail_conversation_meta(app_id, region, grant_ref, chosen_conv::text);
END
$fn$;

-- Unlink a single raw thread from a logical conversation. Dissolves conversation if <= 1 thread remains.
CREATE FUNCTION facai.unlink_local_mail_thread(
  app_id text,
  region text,
  grant_ref text,
  conversation_ref uuid,
  thread_ref uuid,
  actor_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  remaining_count integer;
  now_ts timestamptz := now();
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  UPDATE facai.mail_conversation_threads
  SET unlinked_at = now_ts, unlinked_by_user_id = actor_user_id
  WHERE (workspace_id, account_id, conversation_id, thread_id) = (ws, acct, conversation_ref, thread_ref)
    AND unlinked_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Thread link not found';
  END IF;

  INSERT INTO facai.mail_conversation_unlinks
    (workspace_id, account_id, conversation_id, thread_id, unlinked_by_user_id, unlinked_at)
  VALUES (ws, acct, conversation_ref, thread_ref, actor_user_id, now_ts)
  ON CONFLICT (workspace_id, account_id, conversation_id, thread_id) DO UPDATE SET
    unlinked_by_user_id = excluded.unlinked_by_user_id,
    unlinked_at = now_ts;

  SELECT count(*)::int INTO remaining_count
  FROM facai.mail_conversation_threads
  WHERE (workspace_id, account_id, conversation_id) = (ws, acct, conversation_ref)
    AND unlinked_at IS NULL;

  IF remaining_count <= 1 THEN
    INSERT INTO facai.mail_conversation_unlinks
      (workspace_id, account_id, conversation_id, thread_id, unlinked_by_user_id, unlinked_at)
    SELECT ws, acct, conversation_ref, ct.thread_id, actor_user_id, now_ts
    FROM facai.mail_conversation_threads ct
    WHERE (ct.workspace_id, ct.account_id, ct.conversation_id) = (ws, acct, conversation_ref)
      AND ct.unlinked_at IS NULL
    ON CONFLICT (workspace_id, account_id, conversation_id, thread_id) DO UPDATE SET
      unlinked_by_user_id = excluded.unlinked_by_user_id,
      unlinked_at = now_ts;

    UPDATE facai.mail_conversation_threads
    SET unlinked_at = now_ts, unlinked_by_user_id = actor_user_id
    WHERE (workspace_id, account_id, conversation_id) = (ws, acct, conversation_ref)
      AND unlinked_at IS NULL;
  END IF;

  UPDATE facai.mail_conversations
  SET updated_at = now_ts
  WHERE (workspace_id, account_id, id) = (ws, acct, conversation_ref);

  RETURN jsonb_build_object(
    'conversationId', conversation_ref,
    'dissolved', (remaining_count <= 1),
    'remainingThreadCount', CASE WHEN remaining_count <= 1 THEN 0 ELSE remaining_count END
  );
END
$fn$;

-- Split an entire logical conversation back into its individual raw threads.
CREATE FUNCTION facai.split_local_mail_conversation(
  app_id text,
  region text,
  grant_ref text,
  conversation_ref uuid,
  actor_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  ws uuid;
  acct uuid;
  now_ts timestamptz := now();
BEGIN
  SELECT a.workspace_id, a.account_id INTO STRICT ws, acct
  FROM facai.local_tracking_account(app_id, region, grant_ref) a;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text, 114));

  INSERT INTO facai.mail_conversation_unlinks
    (workspace_id, account_id, conversation_id, thread_id, unlinked_by_user_id, unlinked_at)
  SELECT ws, acct, conversation_ref, ct.thread_id, actor_user_id, now_ts
  FROM facai.mail_conversation_threads ct
  WHERE (ct.workspace_id, ct.account_id, ct.conversation_id) = (ws, acct, conversation_ref)
    AND ct.unlinked_at IS NULL
  ON CONFLICT (workspace_id, account_id, conversation_id, thread_id) DO UPDATE SET
    unlinked_by_user_id = excluded.unlinked_by_user_id,
    unlinked_at = now_ts;

  UPDATE facai.mail_conversation_threads
  SET unlinked_at = now_ts, unlinked_by_user_id = actor_user_id
  WHERE (workspace_id, account_id, conversation_id) = (ws, acct, conversation_ref)
    AND unlinked_at IS NULL;

  UPDATE facai.mail_conversations
  SET updated_at = now_ts
  WHERE (workspace_id, account_id, id) = (ws, acct, conversation_ref);

  RETURN jsonb_build_object('conversationId', conversation_ref, 'dissolved', true);
END
$fn$;

-- Rename internal logical conversation subject without mutating any raw message subject.
CREATE FUNCTION facai.rename_local_mail_conversation(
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

  UPDATE facai.mail_conversations
  SET custom_subject = cleaned, updated_at = now()
  WHERE (workspace_id, account_id, id) = (ws, acct, conversation_ref);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conversation not found';
  END IF;

  RETURN facai.get_local_mail_conversation_meta(app_id, region, grant_ref, conversation_ref::text);
END
$fn$;

-- Search threads/conversations within the same mailbox account for manual merge.
CREATE FUNCTION facai.search_local_mail_threads_for_merge(
  app_id text,
  region text,
  grant_ref text,
  query_text text,
  exclude_ref text DEFAULT NULL,
  limit_count integer DEFAULT 20
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scope AS MATERIALIZED (
    SELECT a.workspace_id, a.account_id
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
  ),
  excluded AS (
    SELECT r.conversation_id, r.thread_id
    FROM facai.resolve_local_mail_conversation_target(app_id, region, grant_ref, coalesce(exclude_ref, '')) r
    LIMIT 1
  ),
  q AS (
    SELECT nullif(btrim(coalesce(query_text, '')), '') AS term
  ),
  lim AS (
    SELECT least(greatest(coalesce(limit_count, 20), 1), 50) AS n
  ),
  candidates AS (
    SELECT
      coalesce(ct.conversation_id, t.id) AS target_id,
      ct.conversation_id,
      t.id AS thread_id,
      t.external_id AS provider_thread_id,
      coalesce(conv.custom_subject, latest.subject, t.subject) AS subject,
      latest.snippet,
      coalesce(latest.message_at, t.last_activity_at) AS last_activity_at,
      latest.sender,
      latest.recipients,
      (SELECT count(*)::int FROM facai.mail_messages m2
       WHERE (m2.workspace_id, m2.account_id, m2.thread_id) = (t.workspace_id, t.account_id, t.id)
         AND m2.deleted_at IS NULL) AS message_count,
      (ct.conversation_id IS NOT NULL) AS is_merged
    FROM scope s
    JOIN facai.mail_threads t USING (workspace_id, account_id)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id, ct.account_id, ct.thread_id) = (t.workspace_id, t.account_id, t.id)
      AND ct.unlinked_at IS NULL
    LEFT JOIN facai.mail_conversations conv
      ON (conv.workspace_id, conv.account_id, conv.id) = (t.workspace_id, t.account_id, ct.conversation_id)
    CROSS JOIN LATERAL (
      SELECT m.subject, m.snippet, m.message_at, m.sender, m.recipients
      FROM facai.mail_messages m
      WHERE (m.workspace_id, m.account_id, m.thread_id) = (t.workspace_id, t.account_id, t.id)
        AND m.deleted_at IS NULL
      ORDER BY m.message_at DESC NULLS LAST, m.id DESC
      LIMIT 1
    ) latest
    WHERE NOT EXISTS (
      SELECT 1 FROM excluded ex
      WHERE (ex.conversation_id IS NOT NULL AND ct.conversation_id = ex.conversation_id)
         OR (ex.thread_id IS NOT NULL AND t.id = ex.thread_id)
    )
    AND (
      (SELECT term FROM q) IS NULL
      OR coalesce(conv.custom_subject, latest.subject, t.subject, '') ILIKE ('%' || (SELECT term FROM q) || '%')
      OR coalesce(latest.snippet, '') ILIKE ('%' || (SELECT term FROM q) || '%')
      OR EXISTS (
        SELECT 1 FROM facai.mail_messages m3
        JOIN facai.mail_message_participants p
          ON (p.workspace_id, p.account_id, p.message_id) = (m3.workspace_id, m3.account_id, m3.id)
        WHERE (m3.workspace_id, m3.account_id, m3.thread_id) = (t.workspace_id, t.account_id, t.id)
          AND m3.deleted_at IS NULL
          AND (p.normalized_address ILIKE ('%' || lower((SELECT term FROM q)) || '%')
               OR coalesce(p.display_name, '') ILIKE ('%' || (SELECT term FROM q) || '%'))
      )
    )
    ORDER BY coalesce(latest.message_at, t.last_activity_at) DESC NULLS LAST, t.id DESC
    LIMIT (SELECT n FROM lim)
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'targetId', c.target_id,
    'conversationId', c.conversation_id,
    'threadId', c.thread_id,
    'providerThreadId', c.provider_thread_id,
    'subject', c.subject,
    'snippet', c.snippet,
    'lastActivityAt', extract(epoch FROM c.last_activity_at)::bigint,
    'messageCount', c.message_count,
    'isMerged', c.is_merged,
    'participantLists', jsonb_build_array(c.sender, c.recipients->'to', c.recipients->'cc')
  )), '[]'::jsonb)
  FROM candidates c
$fn$;

-- Grants: least privilege isolation
REVOKE ALL ON TABLE
  facai.mail_conversations,
  facai.mail_conversation_threads,
  facai.mail_conversation_unlinks,
  facai.mail_conversation_pending_links FROM PUBLIC;

REVOKE ALL ON FUNCTION
  facai.resolve_local_mail_conversation_target(text, text, text, text),
  facai.link_local_mail_threads_internal(uuid, uuid, uuid, uuid, text, uuid, uuid, boolean),
  facai.record_mail_send_intent(text, text, text, text, text, text),
  facai.cancel_mail_send_intent(text, text, text, text),
  facai.complete_mail_send_link(text, text, text, text, text, text),
  facai.reconcile_pending_mail_links(text, text, text),
  facai.list_local_mail_conversations(text, text, text, text, text, timestamptz, uuid),
  facai.read_local_mail_conversation_page(text, text, text, text, timestamptz, uuid, text),
  facai.get_local_mail_conversation_meta(text, text, text, text),
  facai.merge_local_mail_conversations(text, text, text, text[], uuid, uuid),
  facai.unlink_local_mail_thread(text, text, text, uuid, uuid, uuid),
  facai.split_local_mail_conversation(text, text, text, uuid, uuid),
  facai.rename_local_mail_conversation(text, text, text, uuid, text),
  facai.search_local_mail_threads_for_merge(text, text, text, text, text, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  facai.resolve_local_mail_conversation_target(text, text, text, text),
  facai.record_mail_send_intent(text, text, text, text, text, text),
  facai.cancel_mail_send_intent(text, text, text, text),
  facai.complete_mail_send_link(text, text, text, text, text, text),
  facai.reconcile_pending_mail_links(text, text, text),
  facai.list_local_mail_conversations(text, text, text, text, text, timestamptz, uuid),
  facai.read_local_mail_conversation_page(text, text, text, text, timestamptz, uuid, text),
  facai.get_local_mail_conversation_meta(text, text, text, text),
  facai.merge_local_mail_conversations(text, text, text, text[], uuid, uuid),
  facai.unlink_local_mail_thread(text, text, text, uuid, uuid, uuid),
  facai.split_local_mail_conversation(text, text, text, uuid, uuid),
  facai.rename_local_mail_conversation(text, text, text, uuid, text),
  facai.search_local_mail_threads_for_merge(text, text, text, text, text, integer) TO getrich_mail_app;

GRANT EXECUTE ON FUNCTION
  facai.complete_mail_send_link(text, text, text, text, text, text),
  facai.reconcile_pending_mail_links(text, text, text) TO getrich_mail_sync;

-- Extend desktop mail sync batch to carry logical conversation identity and detect merge/split/rename updates.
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
           (s.last_success_at IS NOT NULL) AS archive_ready
    FROM facai.local_tracking_account(app_id, region, grant_ref) a
    JOIN facai.mail_accounts n ON (n.workspace_id, n.id) = (a.workspace_id, a.account_id)
    LEFT JOIN facai.mail_sync_state s ON (s.workspace_id, s.account_id) = (a.workspace_id, a.account_id)
      AND s.sync_scope = 'nylas-archive-v1'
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
      coalesce(m.message_at, 'epoch'::timestamptz) AS msg_sort_ts,
      greatest(
        coalesce(m.provider_observed_at, 'epoch'::timestamptz),
        coalesce(m.deleted_at, 'epoch'::timestamptz),
        coalesce(b.archived_at, 'epoch'::timestamptz),
        coalesce(ct.linked_at, 'epoch'::timestamptz),
        coalesce(ct.unlinked_at, 'epoch'::timestamptz),
        coalesce(conv.updated_at, 'epoch'::timestamptz)
      ) AS change_ts,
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
    WHERE (since_at IS NULL OR m.message_at IS NULL OR m.message_at >= since_at)
      AND (
        (updated_after IS NULL AND m.deleted_at IS NULL
          AND (cursor_id IS NULL OR (coalesce(m.message_at, 'epoch'::timestamptz), m.id) < (cursor_ts, cursor_id)))
        OR
        (updated_after IS NOT NULL
          AND greatest(
            coalesce(m.provider_observed_at, 'epoch'::timestamptz),
            coalesce(m.deleted_at, 'epoch'::timestamptz),
            coalesce(b.archived_at, 'epoch'::timestamptz),
            coalesce(ct.linked_at, 'epoch'::timestamptz),
            coalesce(ct.unlinked_at, 'epoch'::timestamptz),
            coalesce(conv.updated_at, 'epoch'::timestamptz)
          ) >= updated_after
          AND (cursor_id IS NULL OR (
            greatest(
              coalesce(m.provider_observed_at, 'epoch'::timestamptz),
              coalesce(m.deleted_at, 'epoch'::timestamptz),
              coalesce(b.archived_at, 'epoch'::timestamptz),
              coalesce(ct.linked_at, 'epoch'::timestamptz),
              coalesce(ct.unlinked_at, 'epoch'::timestamptz),
              coalesce(conv.updated_at, 'epoch'::timestamptz)
            ), m.id) > (cursor_ts, cursor_id)))
      )
    ORDER BY
      CASE WHEN updated_after IS NULL THEN coalesce(m.message_at, 'epoch'::timestamptz) END DESC NULLS LAST,
      CASE WHEN updated_after IS NULL THEN m.id END DESC,
      CASE WHEN updated_after IS NOT NULL THEN greatest(
        coalesce(m.provider_observed_at, 'epoch'::timestamptz),
        coalesce(m.deleted_at, 'epoch'::timestamptz),
        coalesce(b.archived_at, 'epoch'::timestamptz),
        coalesce(ct.linked_at, 'epoch'::timestamptz),
        coalesce(ct.unlinked_at, 'epoch'::timestamptz),
        coalesce(conv.updated_at, 'epoch'::timestamptz)
      ) END ASC NULLS LAST,
      CASE WHEN updated_after IS NOT NULL THEN m.id END ASC
    LIMIT (SELECT n + 1 FROM lim)
  ),
  page AS MATERIALIZED (
    SELECT * FROM candidates LIMIT (SELECT n FROM lim)
  ),
  meta AS (
    SELECT
      coalesce((SELECT bool_or(archive_ready) FROM scope), false) AS archive_ready,
      (SELECT count(*) > (SELECT n FROM lim) FROM candidates) AS has_more,
      now() AS server_time
  ),
  last_row AS (
    SELECT
      CASE WHEN updated_after IS NULL THEN msg_sort_ts ELSE change_ts END AS next_ts,
      message_id AS next_id
    FROM page
    ORDER BY
      CASE WHEN updated_after IS NULL THEN msg_sort_ts END ASC,
      CASE WHEN updated_after IS NULL THEN message_id END ASC,
      CASE WHEN updated_after IS NOT NULL THEN change_ts END DESC,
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
        CASE WHEN updated_after IS NULL THEN p.msg_sort_ts END DESC NULLS LAST,
        CASE WHEN updated_after IS NULL THEN p.message_id END DESC,
        CASE WHEN updated_after IS NOT NULL THEN p.change_ts END ASC NULLS LAST,
        CASE WHEN updated_after IS NOT NULL THEN p.message_id END ASC
      )
      FROM page p
    ), '[]'::jsonb)
  ) END
$fn$;
