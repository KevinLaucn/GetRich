-- PR 2: Stable MIME part asset identity (mail_asset_refs) decoupled from provider sync churn.
-- Forward-compatible migration; never alters existing mail bodies or historical tables destructively.

CREATE TABLE IF NOT EXISTS facai.mail_asset_refs (
  asset_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  message_id uuid NOT NULL,
  part_ref text NOT NULL,
  cid text,
  part_kind text NOT NULL CHECK (part_kind IN ('att', 'cid')),
  mime_type text NOT NULL DEFAULT 'application/octet-stream',
  byte_size bigint,
  source_revision text NOT NULL,
  auth_generation bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, account_id, message_id, part_ref),
  FOREIGN KEY (workspace_id, account_id, message_id)
    REFERENCES facai.mail_messages(workspace_id, account_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, account_id)
    REFERENCES facai.mail_accounts(workspace_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS mail_asset_refs_message_idx
  ON facai.mail_asset_refs (workspace_id, account_id, message_id);

CREATE INDEX IF NOT EXISTS mail_asset_refs_auth_gen_idx
  ON facai.mail_asset_refs (workspace_id, account_id, auth_generation);

CREATE INDEX IF NOT EXISTS mail_asset_refs_cid_idx
  ON facai.mail_asset_refs (workspace_id, account_id, message_id, cid)
  WHERE cid IS NOT NULL;
