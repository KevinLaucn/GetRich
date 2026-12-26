-- PR 3: Private R2 cache pointer index with 30-day logical expiration and generation fencing.

CREATE TABLE IF NOT EXISTS facai.mail_asset_cache (
  asset_id uuid NOT NULL,
  source_revision text NOT NULL,
  variant text NOT NULL CHECK (variant IN ('original', 'thumb-320-v1')),
  generation uuid NOT NULL,
  object_key text NOT NULL UNIQUE,
  byte_size bigint NOT NULL CHECK (byte_size >= 0),
  mime text NOT NULL,
  digest text NOT NULL,
  written_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  PRIMARY KEY (asset_id, source_revision, variant),
  FOREIGN KEY (asset_id)
    REFERENCES facai.mail_asset_refs(asset_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS mail_asset_cache_expires_idx
  ON facai.mail_asset_cache (expires_at);
