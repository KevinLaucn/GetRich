-- Uses a rollback, so fixture rows are never visible to the workbench.
BEGIN;
DO $$
DECLARE
  a uuid;
  b uuid;
  cust uuid;
  src uuid;
  channel_a uuid;
  channel_b uuid;
  conversation uuid;
  staff uuid;
  mailbox_a uuid;
  mailbox_b uuid;
  thread_a uuid;
  msg uuid;
  folder_one uuid;
  folder_two uuid;
BEGIN
  SELECT id INTO STRICT a FROM facai.workspaces WHERE slug='studio';
  IF (SELECT count(*) FROM facai.crm_sources WHERE workspace_id=a AND is_preset) < 10
     OR (SELECT count(*) FROM facai.workspace_labels WHERE workspace_id=a AND is_preset) < 6 THEN
    RAISE EXCEPTION 'CRM preset catalog incomplete';
  END IF;
  INSERT INTO facai.workspaces(slug,name) VALUES ('schema-smoke-test','schema smoke') RETURNING id INTO b;
  INSERT INTO facai.customers(workspace_id,name) VALUES (a,'fixture') RETURNING id INTO cust;
  INSERT INTO facai.crm_sources(workspace_id,code,name) VALUES (b,'test','fixture') RETURNING id INTO src;
  BEGIN
    UPDATE facai.customers SET source_id=src WHERE workspace_id=a AND id=cust;
    RAISE EXCEPTION 'accepted out-of-workspace CRM source';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO facai.chat_channels(workspace_id,provider,external_id,name)
    VALUES (a,'test','chat','fixture') RETURNING id INTO channel_a;
  INSERT INTO facai.chat_channels(workspace_id,provider,external_id,name)
    VALUES (b,'test','chat','fixture') RETURNING id INTO channel_b;
  INSERT INTO facai.chat_conversations(workspace_id,channel_id,external_id)
    VALUES (a,channel_a,'c1') RETURNING id INTO conversation;
  BEGIN
    INSERT INTO facai.chat_messages(workspace_id,conversation_id,sender_kind,visibility,body_text)
      VALUES (b,conversation,'staff','internal','fixture');
    RAISE EXCEPTION 'accepted out-of-workspace chat message';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO facai.users(display_name) VALUES ('schema smoke') RETURNING id INTO staff;
  INSERT INTO facai.workspace_members VALUES (a,staff,'owner');
  INSERT INTO facai.mail_accounts(workspace_id,owner_user_id,address,provider,grant_id)
    VALUES (a,staff,'one@example.invalid','test','fixture-a') RETURNING id INTO mailbox_a;
  INSERT INTO facai.mail_accounts(workspace_id,owner_user_id,address,provider,grant_id)
    VALUES (a,staff,'two@example.invalid','test','fixture-b') RETURNING id INTO mailbox_b;
  INSERT INTO facai.mail_threads(workspace_id,account_id,external_id)
    VALUES (a,mailbox_a,'t1') RETURNING id INTO thread_a;
  INSERT INTO facai.mail_messages(workspace_id,account_id,thread_id,external_id)
    VALUES (a,mailbox_a,thread_a,'m1') RETURNING id INTO msg;
  BEGIN
    INSERT INTO facai.mail_messages(workspace_id,account_id,thread_id,external_id)
      VALUES (a,mailbox_b,thread_a,'m1');
    RAISE EXCEPTION 'accepted message attached to a different mailbox thread';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO facai.mail_messages(workspace_id,account_id,thread_id,external_id)
      VALUES (a,mailbox_a,thread_a,'m1');
    RAISE EXCEPTION 'accepted a duplicate provider message';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  INSERT INTO facai.mail_folders(workspace_id,account_id,external_id,name)
    VALUES (a,mailbox_a,'f1','Inbox') RETURNING id INTO folder_one;
  INSERT INTO facai.mail_folders(workspace_id,account_id,external_id,name)
    VALUES (a,mailbox_a,'f2','VIP') RETURNING id INTO folder_two;
  INSERT INTO facai.mail_message_folders(workspace_id,account_id,message_id,folder_id)
    VALUES (a,mailbox_a,msg,folder_one),(a,mailbox_a,msg,folder_two);
  IF (SELECT count(*) FROM facai.mail_message_folders WHERE workspace_id=a AND message_id=msg) <> 2 THEN
    RAISE EXCEPTION 'folder multiplicity';
  END IF;
END $$;
ROLLBACK;
SELECT 'PASS: presets, tenant constraints, mailbox ownership, duplicate protection, multi-folder links' AS result;
