CREATE TABLE facai.store_accounts (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  platform text NOT NULL,
  external_id text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,platform,external_id)
);
CREATE TABLE facai.orders (
  workspace_id uuid NOT NULL,
  store_id uuid NOT NULL,
  id uuid DEFAULT gen_random_uuid(),
  customer_id uuid,
  external_id text NOT NULL,
  source_status text NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  total_amount numeric(18,4) NOT NULL,
  ordered_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,store_id,external_id),
  FOREIGN KEY (workspace_id,store_id) REFERENCES facai.store_accounts ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id,customer_id) REFERENCES facai.customers ON DELETE RESTRICT
);
CREATE INDEX orders_store_date ON facai.orders(workspace_id,store_id,ordered_at DESC);
CREATE TABLE facai.order_items (
  workspace_id uuid NOT NULL,
  order_id uuid NOT NULL,
  external_id text NOT NULL,
  sku text,
  title text NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity >= 0),
  line_amount numeric(18,4),
  PRIMARY KEY (workspace_id,order_id,external_id),
  FOREIGN KEY (workspace_id,order_id) REFERENCES facai.orders ON DELETE CASCADE
);
CREATE TABLE facai.etsy_listing_snapshots (
  workspace_id uuid NOT NULL,
  store_id uuid NOT NULL,
  listing_external_id text NOT NULL,
  observed_at timestamptz NOT NULL,
  views bigint CHECK (views >= 0),
  favorites bigint CHECK (favorites >= 0),
  PRIMARY KEY (workspace_id,store_id,listing_external_id,observed_at),
  FOREIGN KEY (workspace_id,store_id) REFERENCES facai.store_accounts ON DELETE RESTRICT
);
CREATE TABLE facai.ad_daily_metrics (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  platform text NOT NULL,
  advertising_profile_id text NOT NULL,
  report_kind text NOT NULL,
  entity_external_id text NOT NULL,
  metric_date date NOT NULL,
  definition_key text NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  spend numeric(18,4) NOT NULL,
  attributed_sales numeric(18,4),
  clicks bigint CHECK (clicks >= 0),
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,platform,advertising_profile_id,report_kind,entity_external_id,metric_date,definition_key,currency)
);
CREATE TABLE facai.sync_jobs (
  workspace_id uuid REFERENCES facai.workspaces ON DELETE RESTRICT,
  id uuid DEFAULT gen_random_uuid(),
  connector text NOT NULL,
  job_type text NOT NULL,
  dedupe_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','succeeded','failed','blocked','cancelled')),
  next_run_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  external_report_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,connector,job_type,dedupe_key)
);
CREATE INDEX sync_jobs_due ON facai.sync_jobs(next_run_at) WHERE status='pending';
CREATE TABLE facai.sync_runs (
  workspace_id uuid NOT NULL,
  job_id uuid NOT NULL,
  attempt integer CHECK (attempt > 0),
  status text NOT NULL CHECK (status IN ('running','succeeded','failed','blocked')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  error_code text,
  PRIMARY KEY (workspace_id,job_id,attempt),
  FOREIGN KEY (workspace_id,job_id) REFERENCES facai.sync_jobs ON DELETE CASCADE
);
