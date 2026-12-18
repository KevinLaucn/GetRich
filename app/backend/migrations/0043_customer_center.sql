-- 0043_customer_center.sql
-- Extend workspace CRM tables for unified multi-channel customer profiles, levels, tasks, and files.

CREATE TABLE IF NOT EXISTS facai.crm_levels (
  workspace_id uuid NOT NULL REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  is_preset boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, code)
);

CREATE UNIQUE INDEX IF NOT EXISTS crm_levels_name_active
  ON facai.crm_levels(workspace_id, lower(btrim(name)))
  WHERE archived_at IS NULL;

INSERT INTO facai.crm_levels(workspace_id, code, name, is_preset, sort_order)
SELECT w.id, v.code, v.name, true, v.position
FROM facai.workspaces w
CROSS JOIN (VALUES
  ('vip', 'VIP', 10),
  ('regular', '普通客户', 20)
) AS v(code, name, position)
ON CONFLICT (workspace_id, code) DO NOTHING;

ALTER TABLE facai.crm_sources
  ADD COLUMN IF NOT EXISTS account_subject text NOT NULL DEFAULT '';

ALTER TABLE facai.crm_levels
  ADD COLUMN IF NOT EXISTS account_subject text NOT NULL DEFAULT '';

ALTER TABLE facai.customers
  ADD COLUMN IF NOT EXISTS account_subject text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS external_ref text,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT '潜在客户',
  ADD COLUMN IF NOT EXISTS level_id uuid,
  ADD COLUMN IF NOT EXISTS primary_contact text,
  ADD COLUMN IF NOT EXISTS owner_name text,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS region_label text,
  ADD COLUMN IF NOT EXISTS starred boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS order_count integer,
  ADD COLUMN IF NOT EXISTS sales_amount numeric(18, 4),
  ADD COLUMN IF NOT EXISTS sales_currency text,
  ADD COLUMN IF NOT EXISTS last_contact_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS customers_external_ref_uidx
  ON facai.customers(workspace_id, account_subject, external_ref)
  WHERE external_ref IS NOT NULL;

ALTER TABLE facai.contacts
  ADD COLUMN IF NOT EXISTS account_subject text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS external_ref text,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT '潜在客户',
  ADD COLUMN IF NOT EXISTS level_id uuid,
  ADD COLUMN IF NOT EXISTS primary_contact text,
  ADD COLUMN IF NOT EXISTS owner_name text,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS region_label text,
  ADD COLUMN IF NOT EXISTS starred boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS order_count integer,
  ADD COLUMN IF NOT EXISTS sales_amount numeric(18, 4),
  ADD COLUMN IF NOT EXISTS sales_currency text,
  ADD COLUMN IF NOT EXISTS last_contact_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS contacts_external_ref_uidx
  ON facai.contacts(workspace_id, account_subject, external_ref)
  WHERE external_ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS contacts_account_updated_idx
  ON facai.contacts(workspace_id, account_subject, updated_at DESC);

CREATE INDEX IF NOT EXISTS customers_account_updated_idx
  ON facai.customers(workspace_id, account_subject, updated_at DESC);

ALTER TABLE facai.contact_identities
  ADD COLUMN IF NOT EXISTS id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS integration_account_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS display_name text,
  ADD COLUMN IF NOT EXISTS is_primary boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS link_source text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS contact_identities_id_uidx
  ON facai.contact_identities(workspace_id, id);

CREATE TABLE IF NOT EXISTS facai.crm_tasks (
  workspace_id uuid NOT NULL REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_subject text NOT NULL DEFAULT '',
  contact_id uuid,
  company_id uuid,
  title text NOT NULL CHECK (btrim(title) <> ''),
  description text,
  assignee text,
  due_at timestamptz,
  completed_at timestamptz,
  target_type text CHECK (target_type IS NULL OR target_type IN ('mail_thread', 'chat_conversation', 'contact', 'company')),
  target_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES facai.contacts ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, company_id) REFERENCES facai.customers ON DELETE CASCADE,
  CHECK (contact_id IS NOT NULL OR company_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS crm_tasks_contact_idx
  ON facai.crm_tasks(workspace_id, account_subject, contact_id, completed_at, due_at);

CREATE INDEX IF NOT EXISTS crm_tasks_company_idx
  ON facai.crm_tasks(workspace_id, account_subject, company_id, completed_at, due_at);

CREATE TABLE IF NOT EXISTS facai.crm_files (
  workspace_id uuid NOT NULL REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_subject text NOT NULL DEFAULT '',
  contact_id uuid,
  company_id uuid,
  source_channel text NOT NULL DEFAULT 'manual',
  source_ref text,
  filename text NOT NULL CHECK (btrim(filename) <> ''),
  mime_type text NOT NULL DEFAULT 'application/octet-stream',
  byte_size bigint NOT NULL CHECK (byte_size >= 0),
  sha256 text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES facai.contacts ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, company_id) REFERENCES facai.customers ON DELETE CASCADE,
  CHECK (contact_id IS NOT NULL OR company_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS crm_files_contact_idx
  ON facai.crm_files(workspace_id, account_subject, contact_id, created_at DESC);

CREATE TABLE IF NOT EXISTS facai.crm_file_blobs (
  workspace_id uuid NOT NULL,
  file_id uuid NOT NULL,
  data bytea NOT NULL,
  PRIMARY KEY (workspace_id, file_id),
  FOREIGN KEY (workspace_id, file_id) REFERENCES facai.crm_files ON DELETE CASCADE
);

GRANT SELECT ON facai.workspaces TO getrich_mail_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  facai.crm_sources,
  facai.crm_levels,
  facai.customers,
  facai.contacts,
  facai.contact_identities,
  facai.crm_tasks,
  facai.crm_files,
  facai.crm_file_blobs
  TO getrich_mail_app;
