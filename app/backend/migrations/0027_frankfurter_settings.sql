CREATE TABLE IF NOT EXISTS frankfurter_settings (
  subject TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  base_currency TEXT NOT NULL DEFAULT 'CNY',
  enabled_assets JSONB NOT NULL DEFAULT '["USD","EUR","GBP","JPY","CAD","AUD","XAU"]'::jsonb,
  sync_frequency TEXT NOT NULL DEFAULT 'hourly',
  last_status TEXT NOT NULL DEFAULT 'unverified',
  last_checked_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
