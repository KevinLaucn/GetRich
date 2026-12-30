-- Smoke regression for Logical Mail Conversations (0052_mail_conversations.sql)
-- Verifies schema, least-privilege grants, auto-merge, reconciliation isolation, and unlink safety.

DO $$
DECLARE
  app_id text := 'smoke-conv-app';
  reg text := 'us';
  grant_a text := 'smoke-grant-a';
  grant_b text := 'smoke-grant-b';
  now_ts timestamptz := now();
  visible_before bigint;
  visible_after bigint;
  conv_id uuid;
  list_res jsonb;
  meta_res jsonb;
  page_res jsonb;
  unlink_res jsonb;
  split_res jsonb;
  intent_id uuid;
  desktop_page jsonb;
  next_ts timestamptz;
  next_id uuid;
  watermark timestamptz;
  prior_cursor timestamptz;
  prior_id uuid;
  seen_ids uuid[];
  desktop_item jsonb;
  thread_c uuid;
BEGIN
  PERFORM facai.upsert_local_nylas_binding(app_id, reg, grant_a, 'alice@example.test', 'google');
  PERFORM facai.upsert_local_nylas_binding(app_id, reg, grant_b, 'bob@example.test', 'google');

  PERFORM facai.save_local_mail_folder_roles(app_id, reg, grant_a, '[
    {"id":"INBOX","attributes":["\\inbox"]},
    {"id":"SENT","attributes":["\\sent"]},
    {"id":"SPAM","attributes":["\\junk"]},
    {"id":"TRASH","attributes":["\\trash"]}
  ]'::jsonb);

  -- Thread A (2 messages in INBOX)
  PERFORM facai.write_local_mail_archive(app_id, reg, grant_a, jsonb_build_object(
    'id', 'msg-a1', 'thread_id', 'thread-a', 'date', extract(epoch from now_ts - interval '2 hours')::bigint,
    'subject', 'Order #1001', 'snippet', 'First order msg', 'unread', false, 'starred', false,
    'from', jsonb_build_array(jsonb_build_object('email', 'customer@example.test', 'name', 'Customer')),
    'to', jsonb_build_array(jsonb_build_object('email', 'alice@example.test', 'name', 'Alice')),
    'body', '<p>Order #1001</p>', 'folders', jsonb_build_array('INBOX')
  ), now_ts - interval '1 minute', NULL);

  PERFORM facai.write_local_mail_archive(app_id, reg, grant_a, jsonb_build_object(
    'id', 'msg-a2', 'thread_id', 'thread-a', 'date', extract(epoch from now_ts - interval '1 hour')::bigint,
    'subject', 'Re: Order #1001', 'snippet', 'Followup', 'unread', false, 'starred', false,
    'from', jsonb_build_array(jsonb_build_object('email', 'customer@example.test', 'name', 'Customer')),
    'to', jsonb_build_array(jsonb_build_object('email', 'alice@example.test', 'name', 'Alice')),
    'body', '<p>Followup</p>', 'folders', jsonb_build_array('INBOX')
  ), now_ts - interval '1 minute', NULL);

  -- Thread B (1 message in INBOX)
  PERFORM facai.write_local_mail_archive(app_id, reg, grant_a, jsonb_build_object(
    'id', 'msg-b1', 'thread_id', 'thread-b', 'date', extract(epoch from now_ts - interval '30 minutes')::bigint,
    'subject', 'Updated Artwork', 'snippet', 'Reply changed subject', 'unread', true, 'starred', false,
    'from', jsonb_build_array(jsonb_build_object('email', 'alice@example.test', 'name', 'Alice')),
    'to', jsonb_build_array(jsonb_build_object('email', 'customer@example.test', 'name', 'Customer')),
    'body', '<p>Artwork</p>', 'folders', jsonb_build_array('INBOX', 'SENT')
  ), now_ts - interval '1 minute', NULL);

  -- Mark archive ready
  INSERT INTO facai.mail_sync_state (workspace_id, account_id, sync_scope, last_success_at)
  SELECT workspace_id, account_id, 'nylas-archive-v1', now_ts
  FROM facai.local_tracking_account(app_id, reg, grant_a)
  ON CONFLICT (workspace_id, account_id, sync_scope) DO UPDATE SET last_success_at = excluded.last_success_at;

  -- Raw visible total before merge = 2 raw threads
  visible_before := facai.local_mail_archive_visible_total(app_id, reg, grant_a);
  IF visible_before <> 2 THEN
    RAISE EXCEPTION 'Expected 2 raw visible threads before merge, got %', visible_before;
  END IF;

  -- Record send intent and complete auto-link on reply creating thread-b
  intent_id := facai.record_mail_send_intent(app_id, reg, grant_a, 'req-1', 'thread-a', 'msg-a2');
  IF intent_id IS NULL THEN
    RAISE EXCEPTION 'Expected intent_id';
  END IF;

  conv_id := facai.complete_mail_send_link(app_id, reg, grant_a, 'req-1', 'msg-b1', 'thread-b');
  IF conv_id IS NULL THEN
    RAISE EXCEPTION 'Expected automatic conversation merge';
  END IF;

  -- Raw visible total after merge MUST STILL BE 2
  visible_after := facai.local_mail_archive_visible_total(app_id, reg, grant_a);
  IF visible_after <> 2 THEN
    RAISE EXCEPTION 'Reconciliation total mutated after merge: %', visible_after;
  END IF;
  IF facai.local_mail_inbox_conversation_total(app_id, reg, grant_a) <> 1 THEN
    RAISE EXCEPTION 'Sidebar total should show one merged visible conversation';
  END IF;

  -- List conversations returns 1 merged conversation with 3 messages and 2 provider threads
  list_res := facai.list_local_mail_conversations(app_id, reg, grant_a, 'inbox', NULL, NULL, NULL);
  IF jsonb_array_length(list_res) <> 1 THEN
    RAISE EXCEPTION 'Expected 1 logical conversation in inbox, got %', list_res;
  END IF;
  IF (list_res->0->>'providerThreadCount')::int <> 2 OR (list_res->0->>'count')::int <> 3 THEN
    RAISE EXCEPTION 'Unexpected merged counts: %', list_res->0;
  END IF;
  IF (list_res->0->>'unread')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Expected merged conversation unread=true';
  END IF;

  -- Read full conversation page (3 messages) vs original_thread scope (2 messages)
  page_res := facai.read_local_mail_conversation_page(app_id, reg, grant_a, conv_id::text, NULL, NULL, 'conversation');
  IF jsonb_array_length(page_res->'messages') <> 3 THEN
    RAISE EXCEPTION 'Expected 3 messages in merged conversation, got %', page_res;
  END IF;

  meta_res := facai.get_local_mail_conversation_meta(app_id, reg, grant_a, conv_id::text);
  IF (meta_res->>'isMerged')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Expected isMerged=true';
  END IF;

  -- Rename custom subject
  meta_res := facai.rename_local_mail_conversation(app_id, reg, grant_a, conv_id, 'Internal Project X');
  IF meta_res->>'customSubject' <> 'Internal Project X' THEN
    RAISE EXCEPTION 'Expected customSubject updated, got %', meta_res;
  END IF;

  desktop_page := facai.list_desktop_mail_sync_batch(app_id, reg, grant_a, NULL, now_ts, NULL, NULL, 25);
  IF jsonb_array_length(desktop_page->'items') <> 3 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(desktop_page->'items') AS item
    WHERE (item->>'conversationId')::uuid IS DISTINCT FROM conv_id
      OR item->>'customSubject' IS DISTINCT FROM 'Internal Project X'
  ) THEN
    RAISE EXCEPTION 'Expected active linked messages in desktop delta';
  END IF;

  watermark := (desktop_page->>'serverTime')::timestamptz;

  -- Desktop has already applied a merged view; the raw messages do not change.
  -- Split must nevertheless produce every changed membership, including across
  -- page boundaries with monotonically advancing opaque cursors.
  split_res := facai.split_local_mail_conversation(app_id, reg, grant_a, conv_id, NULL);
  IF (split_res->>'dissolved')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Expected split dissolved=true';
  END IF;

  seen_ids := ARRAY[]::uuid[];
  FOR page_number IN 1..3 LOOP
    desktop_page := facai.list_desktop_mail_sync_batch(app_id, reg, grant_a, NULL, watermark, next_ts, next_id, 1);
    desktop_item := desktop_page->'items'->0;
    IF jsonb_array_length(desktop_page->'items') <> 1
       OR NOT (desktop_item ? 'conversationId')
       OR desktop_item->>'conversationId' IS NOT NULL
       OR desktop_item->>'customSubject' IS NOT NULL
       OR (desktop_item->>'messageId')::uuid = ANY(seen_ids)
       OR (desktop_page->>'hasMore')::boolean IS DISTINCT FROM (page_number < 3)
    THEN RAISE EXCEPTION 'Unexpected desktop split page %: %', page_number, desktop_page; END IF;
    seen_ids := array_append(seen_ids, (desktop_item->>'messageId')::uuid);
    prior_cursor := next_ts;
    prior_id := next_id;
    next_ts := (desktop_page->>'nextCursorTs')::timestamptz;
    next_id := (desktop_page->>'nextCursorId')::uuid;
    IF page_number < 3 AND
       (next_ts IS NULL OR next_ts < watermark
        OR (prior_cursor IS NOT NULL AND (next_ts,next_id)<=(prior_cursor,prior_id))
        OR next_id IS DISTINCT FROM seen_ids[page_number])
    THEN RAISE EXCEPTION 'Unexpected split cursor on page %', page_number; END IF;
  END LOOP;
  IF jsonb_array_length(facai.list_local_mail_conversations(app_id, reg, grant_a, 'inbox', NULL, NULL, NULL)) <> 2
    OR facai.local_mail_archive_visible_total(app_id, reg, grant_a) <> 2
    OR jsonb_array_length(facai.list_desktop_mail_sync_batch(app_id, reg, grant_b, NULL, now_ts, NULL, NULL, 25)->'items') <> 0
    OR facai.list_desktop_mail_sync_batch('wrong-app', reg, grant_a, NULL, now_ts, NULL, NULL, 25) IS NOT NULL
  THEN RAISE EXCEPTION 'Unexpected split projection or account/app scope'; END IF;

  -- Verify stale replay of req-1 does NOT re-merge after split
  IF facai.complete_mail_send_link(app_id, reg, grant_a, 'req-1', 'msg-b1', 'thread-b') IS NOT NULL THEN
    RAISE EXCEPTION 'Stale send link must not re-merge split conversation';
  END IF;

  -- Re-link explicitly and then unlink a single member of a three-thread group.
  PERFORM facai.write_local_mail_archive(app_id, reg, grant_a, jsonb_build_object(
    'id', 'msg-c1', 'thread_id', 'thread-c', 'date', extract(epoch from now_ts - interval '10 minutes')::bigint,
    'subject', 'Third Thread', 'body', '<p>Third Thread</p>', 'folders', jsonb_build_array('INBOX')
  ), now_ts - interval '1 minute', NULL);
  meta_res := facai.merge_local_mail_conversations(app_id, reg, grant_a, ARRAY['thread-a', 'thread-b', 'thread-c'], NULL, NULL);
  IF (SELECT cardinality(members) FROM facai.mail_list_metadata(app_id,reg,grant_a,ARRAY['thread-a'])) IS DISTINCT FROM 3
     OR EXISTS (SELECT FROM facai.mail_list_metadata(app_id,reg,grant_b,ARRAY['thread-c']))
  THEN RAISE EXCEPTION 'Merged draft members missing or not mailbox scoped'; END IF;
  conv_id := (meta_res->>'conversationId')::uuid;
  desktop_page := facai.list_desktop_mail_sync_batch(app_id, reg, grant_a, NULL, now_ts, NULL, NULL, 25);
  IF jsonb_array_length(desktop_page->'items') <> 4 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(desktop_page->'items') AS item
    WHERE (item->>'conversationId')::uuid IS DISTINCT FROM conv_id
  ) THEN RAISE EXCEPTION 'Old inactive rows must not override an explicit relink'; END IF;
  SELECT r.thread_id INTO thread_c
  FROM facai.resolve_local_mail_conversation_target(app_id, reg, grant_a, 'thread-c') AS r;
  unlink_res := facai.unlink_local_mail_thread(app_id, reg, grant_a, conv_id, thread_c, NULL);
  IF (SELECT cardinality(members) FROM facai.mail_list_metadata(app_id,reg,grant_a,ARRAY['thread-b'])) IS DISTINCT FROM 2
     OR (SELECT members FROM facai.mail_list_metadata(app_id,reg,grant_a,ARRAY['thread-c'])) IS DISTINCT FROM ARRAY[thread_c]
  THEN RAISE EXCEPTION 'Unlinked drafts must return to their own thread'; END IF;
  IF (unlink_res->>'dissolved')::boolean IS DISTINCT FROM false
  THEN RAISE EXCEPTION 'Unlinking one of three threads should retain the group'; END IF;
  desktop_page := facai.list_desktop_mail_sync_batch(app_id, reg, grant_a, NULL, now_ts, NULL, NULL, 25);
  IF jsonb_array_length(desktop_page->'items') <> 4 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(desktop_page->'items') AS item
    WHERE (item->>'conversationId')::uuid IS DISTINCT FROM
      CASE WHEN item->>'providerThreadId' = 'thread-c' THEN NULL ELSE conv_id END
  ) THEN RAISE EXCEPTION 'Partial unlink missing changed membership or preserving wrong group'; END IF;
END
$$;
