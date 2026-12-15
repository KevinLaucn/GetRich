CREATE TABLE facai.workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE facai.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_subject text UNIQUE,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE facai.workspace_members (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE CASCADE,
  user_id uuid REFERENCES facai.users ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','admin','member','viewer')),
  PRIMARY KEY (workspace_id,user_id)
);
CREATE TABLE facai.workspace_settings (
  workspace_id uuid PRIMARY KEY REFERENCES facai.workspaces ON DELETE CASCADE,
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  locale text NOT NULL DEFAULT 'zh-CN'
);
CREATE TABLE facai.user_preferences (
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  preferences jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(preferences) = 'object'),
  PRIMARY KEY (workspace_id,user_id),
  FOREIGN KEY (workspace_id,user_id) REFERENCES facai.workspace_members ON DELETE CASCADE
);
CREATE TABLE facai.integration_connections (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  label text NOT NULL,
  credential_ref text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','connected','disabled','reauth_required')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,id)
);
CREATE TABLE facai.crm_sources (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  is_preset boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,code)
);
CREATE UNIQUE INDEX crm_sources_name_active ON facai.crm_sources(workspace_id, lower(btrim(name))) WHERE archived_at IS NULL;
CREATE TABLE facai.workspace_labels (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  color_token text NOT NULL CHECK (color_token ~ '^[a-z][a-z0-9-]*$'),
  is_preset boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,code)
);
CREATE UNIQUE INDEX workspace_labels_name_active ON facai.workspace_labels(workspace_id, lower(btrim(name))) WHERE archived_at IS NULL;
CREATE TABLE facai.customers (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  source_id uuid,
  name text NOT NULL CHECK (btrim(name) <> ''),
  kind text NOT NULL DEFAULT 'person' CHECK (kind IN ('person','company')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,source_id) REFERENCES facai.crm_sources ON DELETE RESTRICT
);
CREATE TABLE facai.contacts (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  customer_id uuid,
  source_id uuid,
  name text NOT NULL CHECK (btrim(name) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,customer_id) REFERENCES facai.customers ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id,source_id) REFERENCES facai.crm_sources ON DELETE RESTRICT
);
CREATE INDEX contacts_customer ON facai.contacts(workspace_id,customer_id);
CREATE TABLE facai.contact_identities (
  workspace_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  channel text NOT NULL,
  identity_scope text NOT NULL DEFAULT '',
  external_value text NOT NULL CHECK (btrim(external_value) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,contact_id,channel,identity_scope,external_value),
  FOREIGN KEY (workspace_id,contact_id) REFERENCES facai.contacts ON DELETE CASCADE,
  CHECK (channel <> 'email' OR external_value = lower(btrim(external_value)))
);
-- An address can be shared. Index lookup, but never auto-merge different contacts.
CREATE INDEX contact_identities_lookup ON facai.contact_identities(workspace_id,channel,identity_scope,external_value);
CREATE TABLE facai.customer_labels (
  workspace_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  label_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,customer_id,label_id),
  FOREIGN KEY (workspace_id,customer_id) REFERENCES facai.customers ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,label_id) REFERENCES facai.workspace_labels ON DELETE RESTRICT
);
CREATE TABLE facai.contact_labels (
  workspace_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  label_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,contact_id,label_id),
  FOREIGN KEY (workspace_id,contact_id) REFERENCES facai.contacts ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,label_id) REFERENCES facai.workspace_labels ON DELETE RESTRICT
);
CREATE TABLE facai.quotations (
  workspace_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount numeric(18,4) NOT NULL CHECK (amount >= 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','accepted','declined','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,customer_id) REFERENCES facai.customers ON DELETE RESTRICT
);
