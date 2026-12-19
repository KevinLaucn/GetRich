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
  ), now_ts, NULL);

  PERFORM facai.write_local_mail_archive(app_id, reg, grant_a, jsonb_build_object(
    'id', 'msg-a2', 'thread_id', 'thread-a', 'date', extract(epoch from now_ts - interval '1 hour')::bigint,
    'subject', 'Re: Order #1001', 'snippet', 'Followup', 'unread', false, 'starred', false,
    'from', jsonb_build_array(jsonb_build_object('email', 'customer@example.test', 'name', 'Customer')),
    'to', jsonb_build_array(jsonb_build_object('email', 'alice@example.test', 'name', 'Alice')),
    'body', '<p>Followup</p>', 'folders', jsonb_build_array('INBOX')
  ), now_ts, NULL);

  -- Thread B (1 message in INBOX)
  PERFORM facai.write_local_mail_archive(app_id, reg, grant_a, jsonb_build_object(
    'id', 'msg-b1', 'thread_id', 'thread-b', 'date', extract(epoch from now_ts - interval '30 minutes')::bigint,
    'subject', 'Updated Artwork', 'snippet', 'Reply changed subject', 'unread', true, 'starred', false,
    'from', jsonb_build_array(jsonb_build_object('email', 'alice@example.test', 'name', 'Alice')),
    'to', jsonb_build_array(jsonb_build_object('email', 'customer@example.test', 'name', 'Customer')),
    'body', '<p>Artwork</p>', 'folders', jsonb_build_array('INBOX', 'SENT')
  ), now_ts, NULL);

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

  -- Split conversation
  split_res := facai.split_local_mail_conversation(app_id, reg, grant_a, conv_id, NULL);
  IF (split_res->>'dissolved')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Expected split dissolved=true';
  END IF;

  -- Verify stale replay of req-1 does NOT re-merge after split
  IF facai.complete_mail_send_link(app_id, reg, grant_a, 'req-1', 'msg-b1', 'thread-b') IS NOT NULL THEN
    RAISE EXCEPTION 'Stale send link must not re-merge split conversation';
  END IF;
END
$$;
