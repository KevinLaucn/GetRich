-- Built-in WebDAV service configuration, scoped application credentials,
-- and bounded activity audit log. File payloads reside exclusively in private R2.

CREATE TABLE facai.workspace_webdav_settings (
    workspace_id uuid PRIMARY KEY REFERENCES facai.workspaces(id) ON DELETE CASCADE,
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    enabled boolean NOT NULL DEFAULT false,
    quota_bytes bigint NOT NULL DEFAULT 1073741824 CHECK (quota_bytes > 0),
    updated_by text CHECK (updated_by IS NULL OR length(updated_by) BETWEEN 1 AND 320),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE facai.webdav_credentials (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES facai.workspaces(id) ON DELETE CASCADE,
    owner_email text NOT NULL CHECK (length(owner_email) BETWEEN 1 AND 320),
    app_name text NOT NULL CHECK (length(btrim(app_name)) BETWEEN 1 AND 80),
    username text NOT NULL CHECK (username ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
    password_verifier text NOT NULL CHECK (password_verifier ~ '^v1:[a-f0-9]{32}:[a-f0-9]{64}$'),
    root_path text NOT NULL CHECK (
        root_path = '/' OR (
            length(root_path) <= 256
            AND root_path ~ '^/[^/\\]+(/[^/\\]+)*$'
            AND position('/..' in root_path) = 0
            AND position('/./' in root_path) = 0
        )
    ),
    permission text NOT NULL CHECK (permission IN ('readonly', 'readwrite')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    generation integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    revoked_at timestamptz,
    CHECK (
        (status = 'active' AND revoked_at IS NULL)
        OR (status = 'revoked' AND revoked_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX webdav_credentials_active_username_idx
    ON facai.webdav_credentials (workspace_id, username)
    WHERE status = 'active';

CREATE INDEX webdav_credentials_workspace_created_idx
    ON facai.webdav_credentials (workspace_id, created_at DESC);

CREATE TABLE facai.webdav_activity_logs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES facai.workspaces(id) ON DELETE CASCADE,
    credential_id uuid REFERENCES facai.webdav_credentials(id) ON DELETE SET NULL,
    app_name text NOT NULL CHECK (length(app_name) BETWEEN 1 AND 80),
    method text NOT NULL CHECK (length(method) BETWEEN 1 AND 24),
    request_path text NOT NULL CHECK (length(request_path) BETWEEN 1 AND 512),
    status_code integer NOT NULL CHECK (status_code BETWEEN 100 AND 599),
    outcome text NOT NULL CHECK (outcome IN ('succeeded', 'failed', 'denied')),
    error_summary text CHECK (error_summary IS NULL OR length(error_summary) <= 160),
    byte_size bigint CHECK (byte_size IS NULL OR byte_size >= 0),
    occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX webdav_activity_logs_workspace_id_desc_idx
    ON facai.webdav_activity_logs (workspace_id, id DESC);

REVOKE ALL ON facai.workspace_webdav_settings FROM PUBLIC;
REVOKE ALL ON facai.webdav_credentials FROM PUBLIC;
REVOKE ALL ON facai.webdav_activity_logs FROM PUBLIC;
REVOKE ALL ON SEQUENCE facai.webdav_activity_logs_id_seq FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON facai.workspace_webdav_settings TO getrich_mail_app;
GRANT SELECT, INSERT, UPDATE ON facai.webdav_credentials TO getrich_mail_app;
GRANT SELECT, INSERT, DELETE ON facai.webdav_activity_logs TO getrich_mail_app;
GRANT USAGE ON SEQUENCE facai.webdav_activity_logs_id_seq TO getrich_mail_app;

CREATE FUNCTION facai.prune_webdav_activity_logs(p_workspace_id uuid)
RETURNS void
LANGUAGE sql
AS $fn$
    DELETE FROM facai.webdav_activity_logs
    WHERE workspace_id = p_workspace_id
      AND (
          id < COALESCE(
              (
                  SELECT id
                  FROM facai.webdav_activity_logs
                  WHERE workspace_id = p_workspace_id
                  ORDER BY id DESC
                  OFFSET 999
                  LIMIT 1
              ),
              0
          )
          OR occurred_at < now() - interval '30 days'
      );
$fn$;

REVOKE ALL ON FUNCTION facai.prune_webdav_activity_logs(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.prune_webdav_activity_logs(uuid) TO getrich_mail_app;
