CREATE TABLE facai.mail_accounts (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  owner_user_id uuid,
  address text NOT NULL,
  connector text NOT NULL DEFAULT 'nylas',
  provider text NOT NULL,
  grant_id text NOT NULL,
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','workspace')),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,connector,grant_id),
  FOREIGN KEY (workspace_id,owner_user_id) REFERENCES facai.workspace_members ON DELETE RESTRICT,
  CHECK (visibility <> 'private' OR owner_user_id IS NOT NULL)
);
CREATE TABLE facai.mail_threads (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  external_id text NOT NULL,
  subject text,
  last_activity_at timestamptz,
  followup_status text NOT NULL DEFAULT 'none' CHECK (followup_status IN ('none','needs_reply','awaiting_reply','closed')),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,account_id,id),
  UNIQUE (workspace_id,account_id,external_id),
  FOREIGN KEY (workspace_id,account_id) REFERENCES facai.mail_accounts ON DELETE RESTRICT
);
CREATE INDEX mail_threads_activity ON facai.mail_threads(workspace_id,account_id,last_activity_at DESC,id);
CREATE TABLE facai.mail_messages (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  external_id text NOT NULL,
  sender jsonb,
  recipients jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(recipients) = 'object'),
  message_at timestamptz,
  subject text,
  snippet text,
  body_text text,
  body_html text,
  direction text CHECK (direction IN ('inbound','outbound')),
  unread boolean,
  starred boolean,
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,account_id,id),
  UNIQUE (workspace_id,account_id,external_id),
  FOREIGN KEY (workspace_id,account_id,thread_id) REFERENCES facai.mail_threads(workspace_id,account_id,id) ON DELETE RESTRICT
);
CREATE INDEX mail_messages_thread_date ON facai.mail_messages(workspace_id,thread_id,message_at,id);
CREATE TABLE facai.mail_folders (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  parent_id uuid,
  external_id text NOT NULL,
  name text NOT NULL,
  attributes text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (workspace_id,account_id,id),
  UNIQUE (workspace_id,account_id,external_id),
  FOREIGN KEY (workspace_id,account_id) REFERENCES facai.mail_accounts ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id,account_id,parent_id) REFERENCES facai.mail_folders ON DELETE RESTRICT
);
CREATE TABLE facai.mail_message_folders (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  message_id uuid NOT NULL,
  folder_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,account_id,message_id,folder_id),
  FOREIGN KEY (workspace_id,account_id,message_id) REFERENCES facai.mail_messages(workspace_id,account_id,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,account_id,folder_id) REFERENCES facai.mail_folders ON DELETE CASCADE
);
CREATE INDEX mail_message_folders_by_folder ON facai.mail_message_folders(workspace_id,account_id,folder_id,message_id);
CREATE TABLE facai.mail_attachments (
  workspace_id uuid NOT NULL,
  message_id uuid NOT NULL,
  external_id text NOT NULL,
  filename text,
  mime_type text,
  byte_size bigint CHECK (byte_size >= 0),
  is_inline boolean NOT NULL DEFAULT false,
  content_id text,
  PRIMARY KEY (workspace_id,message_id,external_id),
  FOREIGN KEY (workspace_id,message_id) REFERENCES facai.mail_messages ON DELETE CASCADE
);
CREATE TABLE facai.mail_sync_state (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  sync_scope text NOT NULL,
  checkpoint jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(checkpoint) = 'object'),
  last_success_at timestamptz,
  PRIMARY KEY (workspace_id,account_id,sync_scope),
  FOREIGN KEY (workspace_id,account_id) REFERENCES facai.mail_accounts ON DELETE CASCADE
);
CREATE TABLE facai.mail_thread_labels (
  workspace_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  label_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,thread_id,label_id),
  FOREIGN KEY (workspace_id,thread_id) REFERENCES facai.mail_threads ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,label_id) REFERENCES facai.workspace_labels ON DELETE RESTRICT
);
CREATE TABLE facai.chat_channels (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  external_id text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,provider,external_id)
);
CREATE TABLE facai.chat_conversations (
  workspace_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  contact_id uuid,
  external_id text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','waiting','resolved')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,channel_id,external_id),
  FOREIGN KEY (workspace_id,channel_id) REFERENCES facai.chat_channels ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id,contact_id) REFERENCES facai.contacts ON DELETE RESTRICT
);
CREATE TABLE facai.chat_messages (
  workspace_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  external_id text,
  sender_kind text NOT NULL CHECK (sender_kind IN ('visitor','staff','system')),
  visibility text NOT NULL CHECK (visibility IN ('visitor','internal')),
  body_text text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,conversation_id,external_id),
  FOREIGN KEY (workspace_id,conversation_id) REFERENCES facai.chat_conversations ON DELETE RESTRICT,
  CHECK (sender_kind <> 'visitor' OR visibility = 'visitor')
);
CREATE INDEX chat_messages_time ON facai.chat_messages(workspace_id,conversation_id,sent_at,id);
CREATE TABLE facai.chat_attachments (
  workspace_id uuid NOT NULL,
  message_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  object_key text NOT NULL,
  filename text NOT NULL,
  byte_size bigint CHECK (byte_size >= 0),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,message_id) REFERENCES facai.chat_messages ON DELETE CASCADE
);
CREATE TABLE facai.chat_conversation_labels (
  workspace_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  label_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,conversation_id,label_id),
  FOREIGN KEY (workspace_id,conversation_id) REFERENCES facai.chat_conversations ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,label_id) REFERENCES facai.workspace_labels ON DELETE RESTRICT
);
