-- Shipping is optional workspace functionality, not a per-browser preference.
-- The first write creates a row; absence is disabled.
CREATE TABLE facai.workspace_shipping_tool (
    workspace_id uuid PRIMARY KEY REFERENCES facai.workspaces(id) ON DELETE CASCADE,
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    enabled boolean NOT NULL DEFAULT false,
    origin_country text CHECK (origin_country ~ '^[A-Z]{2}$'),
    origin_postal_code text CHECK (length(origin_postal_code) <= 32),
    origin_city text CHECK (length(origin_city) <= 128),
    origin_state_province text CHECK (length(origin_state_province) <= 128),
    CHECK (NOT enabled OR origin_country IS NOT NULL)
);
GRANT SELECT, INSERT, UPDATE ON facai.workspace_shipping_tool TO getrich_mail_app;
