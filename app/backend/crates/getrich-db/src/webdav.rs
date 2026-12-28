use chrono::{DateTime, SecondsFormat, Utc};
use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use getrich_core::webdav_contracts::{
    DEFAULT_WEBDAV_QUOTA_BYTES, WebDavActivityItemDto, WebDavActivityListResponse,
    WebDavActivityOutcome, WebDavCredentialStatus, WebDavPermission,
    derive_default_webdav_username, generate_webdav_app_password, hash_webdav_app_password,
    normalize_webdav_path, validate_webdav_username, verify_webdav_app_password,
};
use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::pool::DbError;

const MAX_APP_NAME_CHARS: usize = 80;
const DEFAULT_ACTIVITY_LIMIT: i64 = 50;
const MAX_ACTIVITY_LIMIT: i64 = 200;

#[derive(Debug)]
pub enum WebDavDbError {
    NotFound,
    Conflict(&'static str),
    InvalidInput(&'static str),
    Crypto,
    Db(DbError),
}

// The envelope is valid for exactly one credential generation. Offline key
// rotation must use the same binding without advancing that generation.
pub(crate) struct WebDavPasswordContext {
    workspace: String,
    record: String,
}

impl WebDavPasswordContext {
    pub(crate) fn new(workspace: Uuid, credential: Uuid, generation: i32) -> Self {
        Self {
            workspace: workspace.to_string(),
            record: format!("{credential}:{generation}"),
        }
    }

    pub(crate) fn context(&self) -> EncryptionContext<'_> {
        EncryptionContext {
            purpose: "webdav-app-password",
            workspace_id: &self.workspace,
            record_id: &self.record,
        }
    }
}

impl From<sqlx::Error> for WebDavDbError {
    fn from(err: sqlx::Error) -> Self {
        Self::Db(DbError::Sqlx(err))
    }
}

impl From<DbError> for WebDavDbError {
    fn from(err: DbError) -> Self {
        Self::Db(err)
    }
}

#[derive(Debug, Clone)]
pub struct WorkspaceWebDavSettingsRecord {
    pub workspace_id: Uuid,
    pub revision: Option<Uuid>,
    pub enabled: bool,
    pub quota_bytes: u64,
    pub active_credential_count: u32,
    pub last_accessed_at: Option<DateTime<Utc>>,
    pub last_error_summary: Option<String>,
    pub last_error_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct WebDavCredentialRecord {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub owner_email: String,
    pub app_name: String,
    pub username: String,
    pub root_path: String,
    pub permission: WebDavPermission,
    pub status: WebDavCredentialStatus,
    pub generation: i32,
    pub password_available: bool,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct AuthenticatedDavCredential {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub app_name: String,
    pub username: String,
    pub root_path: String,
    pub permission: WebDavPermission,
    pub generation: i32,
}

#[derive(Debug, Clone)]
pub enum WebDavAuthOutcome {
    Authenticated(AuthenticatedDavCredential),
    ServiceDisabled { workspace_id: Uuid },
    InvalidCredentials { workspace_id: Option<Uuid> },
}

#[derive(Debug, Clone)]
pub struct NewWebDavActivity<'a> {
    pub workspace_id: Uuid,
    pub credential_id: Option<Uuid>,
    pub app_name: &'a str,
    pub method: &'a str,
    pub request_path: &'a str,
    pub status_code: u16,
    pub outcome: WebDavActivityOutcome,
    pub error_summary: Option<&'a str>,
    pub byte_size: Option<u64>,
}

#[derive(Clone)]
pub struct WebDavStore {
    pool: PgPool,
}

impl WebDavStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub async fn resolve_studio_workspace_id(&self) -> Result<Uuid, WebDavDbError> {
        if let Some(row) =
            sqlx::query("SELECT id FROM facai.workspaces WHERE slug = 'studio' LIMIT 1")
                .fetch_optional(&self.pool)
                .await?
        {
            return Ok(row.get("id"));
        }
        let inserted = sqlx::query(
            "INSERT INTO facai.workspaces (slug, name) VALUES ('studio', '发财总局') \
             ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id",
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(inserted.get("id"))
    }

    pub async fn read_settings(&self) -> Result<WorkspaceWebDavSettingsRecord, WebDavDbError> {
        let workspace_id = self.resolve_studio_workspace_id().await?;
        let settings_row = sqlx::query(
            "SELECT revision, enabled, quota_bytes \
             FROM facai.workspace_webdav_settings WHERE workspace_id = $1",
        )
        .bind(workspace_id)
        .fetch_optional(&self.pool)
        .await?;

        let (revision, enabled, quota_bytes) = match settings_row {
            Some(row) => {
                let quota: i64 = row.get("quota_bytes");
                (
                    Some(row.get::<Uuid, _>("revision")),
                    row.get::<bool, _>("enabled"),
                    u64::try_from(quota).unwrap_or(DEFAULT_WEBDAV_QUOTA_BYTES),
                )
            }
            None => (None, false, DEFAULT_WEBDAV_QUOTA_BYTES),
        };

        let active_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)::bigint FROM facai.webdav_credentials \
             WHERE workspace_id = $1 AND status = 'active'",
        )
        .bind(workspace_id)
        .fetch_one(&self.pool)
        .await?;

        let last_accessed_at: Option<DateTime<Utc>> = sqlx::query_scalar(
            "SELECT MAX(occurred_at) FROM facai.webdav_activity_logs WHERE workspace_id = $1",
        )
        .bind(workspace_id)
        .fetch_one(&self.pool)
        .await?;

        let last_error_row = sqlx::query(
            "SELECT error_summary, occurred_at FROM facai.webdav_activity_logs \
             WHERE workspace_id = $1 AND outcome IN ('failed', 'denied') \
             ORDER BY id DESC LIMIT 1",
        )
        .bind(workspace_id)
        .fetch_optional(&self.pool)
        .await?;

        let (last_error_summary, last_error_at) = match last_error_row {
            Some(row) => (
                row.get::<Option<String>, _>("error_summary"),
                Some(row.get::<DateTime<Utc>, _>("occurred_at")),
            ),
            None => (None, None),
        };

        Ok(WorkspaceWebDavSettingsRecord {
            workspace_id,
            revision,
            enabled,
            quota_bytes,
            active_credential_count: u32::try_from(active_count).unwrap_or(0),
            last_accessed_at,
            last_error_summary,
            last_error_at,
        })
    }

    pub async fn write_settings(
        &self,
        expected_revision: Option<Uuid>,
        enabled: bool,
        actor: &str,
    ) -> Result<Option<Uuid>, WebDavDbError> {
        let workspace_id = self.resolve_studio_workspace_id().await?;
        let next_revision = if let Some(expected) = expected_revision {
            sqlx::query_scalar::<_, Uuid>(
                "UPDATE facai.workspace_webdav_settings \
                 SET revision = gen_random_uuid(), enabled = $1, updated_by = $2, updated_at = now() \
                 WHERE workspace_id = $3 AND revision = $4 \
                 RETURNING revision",
            )
            .bind(enabled)
            .bind(actor)
            .bind(workspace_id)
            .bind(expected)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query_scalar::<_, Uuid>(
                "INSERT INTO facai.workspace_webdav_settings (workspace_id, enabled, updated_by) \
                 VALUES ($1, $2, $3) \
                 ON CONFLICT (workspace_id) DO NOTHING \
                 RETURNING revision",
            )
            .bind(workspace_id)
            .bind(enabled)
            .bind(actor)
            .fetch_optional(&self.pool)
            .await?
        };
        Ok(next_revision)
    }

    fn map_credential_row(
        row: &sqlx::postgres::PgRow,
    ) -> Result<WebDavCredentialRecord, WebDavDbError> {
        let permission_raw: String = row.get("permission");
        let status_raw: String = row.get("status");
        let permission = WebDavPermission::parse(&permission_raw)
            .ok_or(WebDavDbError::InvalidInput("invalid_permission"))?;
        let status = WebDavCredentialStatus::parse(&status_raw)
            .ok_or(WebDavDbError::InvalidInput("invalid_status"))?;
        Ok(WebDavCredentialRecord {
            id: row.get("id"),
            workspace_id: row.get("workspace_id"),
            owner_email: row.get("owner_email"),
            app_name: row.get("app_name"),
            username: row.get("username"),
            root_path: row.get("root_path"),
            permission,
            status,
            generation: row.get("generation"),
            password_available: row.get("password_available"),
            created_at: row.get("created_at"),
            last_used_at: row.get("last_used_at"),
            revoked_at: row.get("revoked_at"),
        })
    }

    pub async fn list_credentials(&self) -> Result<Vec<WebDavCredentialRecord>, WebDavDbError> {
        let workspace_id = self.resolve_studio_workspace_id().await?;
        let rows = sqlx::query(
            "SELECT id, workspace_id, owner_email, app_name, username, root_path, permission, \
                    status, generation, created_at, last_used_at, revoked_at, \
                    encrypted_app_password IS NOT NULL AS password_available \
             FROM facai.webdav_credentials \
             WHERE workspace_id = $1 \
             ORDER BY (status = 'active') DESC, created_at DESC",
        )
        .bind(workspace_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(Self::map_credential_row).collect()
    }

    pub async fn create_credential(
        &self,
        owner_email: &str,
        app_name: &str,
        requested_username: Option<&str>,
        raw_root_path: &str,
        permission: WebDavPermission,
        crypto: &CredentialCrypto,
    ) -> Result<(WebDavCredentialRecord, String), WebDavDbError> {
        let trimmed_name = app_name.trim();
        if trimmed_name.is_empty()
            || trimmed_name.chars().count() > MAX_APP_NAME_CHARS
            || trimmed_name.chars().any(char::is_control)
        {
            return Err(WebDavDbError::InvalidInput("invalid_app_name"));
        }
        let root_path = normalize_webdav_path(raw_root_path)
            .map_err(|_| WebDavDbError::InvalidInput("invalid_root_path"))?;
        if root_path.len() > 256 {
            return Err(WebDavDbError::InvalidInput("invalid_root_path"));
        }
        let workspace_id = self.resolve_studio_workspace_id().await?;

        let explicit_username = match requested_username.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(
                validate_webdav_username(raw)
                    .ok_or(WebDavDbError::InvalidInput("invalid_username"))?,
            ),
            None => None,
        };

        let base_username = explicit_username
            .clone()
            .unwrap_or_else(|| derive_default_webdav_username(trimmed_name));

        let credential_id = Uuid::new_v4();
        let mut app_password = Zeroizing::new(generate_webdav_app_password());
        let verifier = hash_webdav_app_password(&credential_id.to_string(), &app_password);
        let binding = WebDavPasswordContext::new(workspace_id, credential_id, 1);
        let sealed = crypto
            .encrypt(&app_password, &binding.context())
            .map_err(|_| WebDavDbError::Crypto)?;

        for attempt in 0..16u32 {
            let candidate_username = if attempt == 0 {
                base_username.clone()
            } else {
                let suffix = format!("-{}", attempt + 1);
                let prefix: String = base_username
                    .chars()
                    .take(64usize.saturating_sub(suffix.len()))
                    .collect();
                format!("{prefix}{suffix}")
            };

            let res = sqlx::query(
                "INSERT INTO facai.webdav_credentials ( \
                    id, workspace_id, owner_email, app_name, username, password_verifier, \
                    root_path, permission, status, generation, encrypted_app_password \
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', 1, $9) \
                 RETURNING id, workspace_id, owner_email, app_name, username, root_path, \
                           permission, status, generation, created_at, last_used_at, revoked_at, \
                           encrypted_app_password IS NOT NULL AS password_available",
            )
            .bind(credential_id)
            .bind(workspace_id)
            .bind(owner_email)
            .bind(trimmed_name)
            .bind(&candidate_username)
            .bind(&verifier)
            .bind(&root_path)
            .bind(permission.as_str())
            .bind(&sealed)
            .fetch_one(&self.pool)
            .await;

            match res {
                Ok(row) => {
                    let record = Self::map_credential_row(&row)?;
                    return Ok((record, std::mem::take(&mut *app_password)));
                }
                Err(sqlx::Error::Database(db_err)) if db_err.code().as_deref() == Some("23505") => {
                    if explicit_username.is_some() {
                        return Err(WebDavDbError::Conflict("username_already_exists"));
                    }
                    continue;
                }
                Err(err) => return Err(err.into()),
            }
        }
        Err(WebDavDbError::Conflict("username_already_exists"))
    }

    pub async fn reset_credential_password(
        &self,
        credential_id: Uuid,
        crypto: &CredentialCrypto,
    ) -> Result<(WebDavCredentialRecord, String), WebDavDbError> {
        let workspace_id = self.resolve_studio_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        let (status, generation): (String, i32) = sqlx::query_as(
            "SELECT status, generation FROM facai.webdav_credentials \
             WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(credential_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(WebDavDbError::NotFound)?;
        if status != "active" {
            return Err(WebDavDbError::Conflict("credential_revoked"));
        }
        let next = generation
            .checked_add(1)
            .ok_or(WebDavDbError::Conflict("credential_changed"))?;
        let mut app_password = Zeroizing::new(generate_webdav_app_password());
        let verifier = hash_webdav_app_password(&credential_id.to_string(), &app_password);
        let binding = WebDavPasswordContext::new(workspace_id, credential_id, next);
        let sealed = crypto
            .encrypt(&app_password, &binding.context())
            .map_err(|_| WebDavDbError::Crypto)?;

        let row = sqlx::query(
            "UPDATE facai.webdav_credentials \
             SET password_verifier = $1, encrypted_app_password = $4, generation = $5, updated_at = now() \
             WHERE workspace_id = $2 AND id = $3 AND status = 'active' \
             RETURNING id, workspace_id, owner_email, app_name, username, root_path, \
                       permission, status, generation, created_at, last_used_at, revoked_at, \
                       encrypted_app_password IS NOT NULL AS password_available",
        )
        .bind(&verifier)
        .bind(workspace_id)
        .bind(credential_id)
        .bind(&sealed)
        .bind(next)
        .fetch_one(&mut *tx)
        .await?;
        let record = Self::map_credential_row(&row)?;
        tx.commit().await?;
        Ok((record, std::mem::take(&mut *app_password)))
    }

    /// Keep the settings and generation stable until the caller commits the access audit.
    pub async fn read_credential_password(
        tx: &mut Transaction<'_, Postgres>,
        crypto: &CredentialCrypto,
        credential_id: Uuid,
        expected_generation: i32,
    ) -> Result<Zeroizing<String>, WebDavDbError> {
        let row = sqlx::query(
            "SELECT c.workspace_id, s.enabled, c.status, c.generation, \
                    c.encrypted_app_password, c.password_verifier \
             FROM facai.webdav_credentials c \
             JOIN facai.workspaces w ON w.id = c.workspace_id \
             JOIN facai.workspace_webdav_settings s ON s.workspace_id = c.workspace_id \
             WHERE w.slug = 'studio' AND c.id = $1 FOR SHARE OF c, s",
        )
        .bind(credential_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(WebDavDbError::NotFound)?;
        if !row.get::<bool, _>("enabled") {
            return Err(WebDavDbError::Conflict("webdav_disabled"));
        }
        if row.get::<&str, _>("status") != "active" {
            return Err(WebDavDbError::Conflict("credential_revoked"));
        }
        if row.get::<i32, _>("generation") != expected_generation {
            return Err(WebDavDbError::Conflict("credential_changed"));
        }
        let sealed = row
            .get::<Option<&str>, _>("encrypted_app_password")
            .ok_or(WebDavDbError::Conflict("password_not_saved"))?;
        let binding =
            WebDavPasswordContext::new(row.get("workspace_id"), credential_id, expected_generation);
        let password = Zeroizing::new(
            crypto
                .decrypt(sealed, &binding.context())
                .map_err(|_| WebDavDbError::Crypto)?,
        );
        if !verify_webdav_app_password(
            &credential_id.to_string(),
            &password,
            row.get("password_verifier"),
        ) {
            return Err(WebDavDbError::Crypto);
        }
        Ok(password)
    }

    pub async fn revoke_credential(
        &self,
        credential_id: Uuid,
    ) -> Result<WebDavCredentialRecord, WebDavDbError> {
        let workspace_id = self.resolve_studio_workspace_id().await?;
        let row = sqlx::query(
            "UPDATE facai.webdav_credentials \
             SET status = 'revoked', \
                 encrypted_app_password = NULL, \
                 revoked_at = COALESCE(revoked_at, now()), \
                 generation = CASE WHEN status = 'active' THEN generation + 1 ELSE generation END, \
                 updated_at = now() \
             WHERE workspace_id = $1 AND id = $2 \
             RETURNING id, workspace_id, owner_email, app_name, username, root_path, \
                       permission, status, generation, created_at, last_used_at, revoked_at, \
                       encrypted_app_password IS NOT NULL AS password_available",
        )
        .bind(workspace_id)
        .bind(credential_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(WebDavDbError::NotFound)?;

        Self::map_credential_row(&row)
    }

    pub async fn is_credential_generation_active(
        &self,
        workspace_id: Uuid,
        credential_id: Uuid,
        expected_generation: i32,
    ) -> bool {
        sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS ( \
                SELECT 1 FROM facai.workspace_webdav_settings s \
                JOIN facai.webdav_credentials c ON c.workspace_id = s.workspace_id \
                WHERE s.workspace_id = $1 AND s.enabled = true \
                  AND c.id = $2 AND c.status = 'active' AND c.generation = $3 \
            )",
        )
        .bind(workspace_id)
        .bind(credential_id)
        .bind(expected_generation)
        .fetch_one(&self.pool)
        .await
        .unwrap_or(false)
    }

    pub async fn authenticate_basic(
        &self,
        username: &str,
        password: &str,
    ) -> Result<WebDavAuthOutcome, WebDavDbError> {
        let Some(normalized_user) = validate_webdav_username(username) else {
            let ws = self.resolve_studio_workspace_id().await.ok();
            return Ok(WebDavAuthOutcome::InvalidCredentials { workspace_id: ws });
        };
        let row = sqlx::query(
            "SELECT w.id AS workspace_id, \
                    COALESCE(s.enabled, false) AS service_enabled, \
                    c.id AS cred_id, \
                    c.app_name, \
                    c.username, \
                    c.password_verifier, \
                    c.root_path, \
                    c.permission, \
                    c.generation \
             FROM facai.workspaces w \
             LEFT JOIN facai.workspace_webdav_settings s ON s.workspace_id = w.id \
             LEFT JOIN facai.webdav_credentials c \
               ON c.workspace_id = w.id AND c.username = $1 AND c.status = 'active' \
             WHERE w.slug = 'studio' \
             LIMIT 1",
        )
        .bind(&normalized_user)
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else {
            return Ok(WebDavAuthOutcome::InvalidCredentials { workspace_id: None });
        };

        let workspace_id: Uuid = row.get("workspace_id");
        let service_enabled: bool = row.get("service_enabled");
        if !service_enabled {
            return Ok(WebDavAuthOutcome::ServiceDisabled { workspace_id });
        }

        let Some(cred_id) = row.get::<Option<Uuid>, _>("cred_id") else {
            return Ok(WebDavAuthOutcome::InvalidCredentials {
                workspace_id: Some(workspace_id),
            });
        };
        let verifier: String = row.get("password_verifier");
        if !verify_webdav_app_password(&cred_id.to_string(), password, &verifier) {
            return Ok(WebDavAuthOutcome::InvalidCredentials {
                workspace_id: Some(workspace_id),
            });
        }

        let permission_raw: String = row.get("permission");
        let Some(permission) = WebDavPermission::parse(&permission_raw) else {
            return Ok(WebDavAuthOutcome::InvalidCredentials {
                workspace_id: Some(workspace_id),
            });
        };

        Ok(WebDavAuthOutcome::Authenticated(
            AuthenticatedDavCredential {
                id: cred_id,
                workspace_id,
                app_name: row.get("app_name"),
                username: row.get("username"),
                root_path: row.get("root_path"),
                permission,
                generation: row.get("generation"),
            },
        ))
    }

    pub async fn touch_credential_last_used(&self, credential_id: Uuid) {
        let _ = sqlx::query(
            "UPDATE facai.webdav_credentials \
             SET last_used_at = now() \
             WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '30 seconds')",
        )
        .bind(credential_id)
        .execute(&self.pool)
        .await;
    }

    pub async fn record_activity(&self, entry: NewWebDavActivity<'_>) {
        let app_name: String = entry.app_name.trim().chars().take(80).collect();
        let app_name = if app_name.is_empty() {
            "未知客户端"
        } else {
            app_name.as_str()
        };
        let method: String = entry.method.trim().chars().take(24).collect();
        let method = if method.is_empty() {
            "UNKNOWN"
        } else {
            method.as_str()
        };
        let path: String = entry.request_path.trim().chars().take(512).collect();
        let path = if path.is_empty() { "/" } else { path.as_str() };
        let summary = entry
            .error_summary
            .map(|s| s.trim().chars().take(160).collect::<String>())
            .filter(|s| !s.is_empty());
        let byte_size = entry.byte_size.and_then(|b| i64::try_from(b).ok());

        if let Ok(inserted) = sqlx::query_scalar::<_, i64>(
            "INSERT INTO facai.webdav_activity_logs ( \
                workspace_id, credential_id, app_name, method, request_path, \
                status_code, outcome, error_summary, byte_size \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
        )
        .bind(entry.workspace_id)
        .bind(entry.credential_id)
        .bind(app_name)
        .bind(method)
        .bind(path)
        .bind(i32::from(entry.status_code))
        .bind(entry.outcome.as_str())
        .bind(summary)
        .bind(byte_size)
        .fetch_one(&self.pool)
        .await
            && inserted % 50 == 0
        {
            let _ = sqlx::query("SELECT facai.prune_webdav_activity_logs($1)")
                .bind(entry.workspace_id)
                .execute(&self.pool)
                .await;
        }
    }

    pub async fn list_activities(
        &self,
        limit: Option<i64>,
        cursor: Option<i64>,
    ) -> Result<WebDavActivityListResponse, WebDavDbError> {
        let workspace_id = self.resolve_studio_workspace_id().await?;
        let page_size = limit
            .unwrap_or(DEFAULT_ACTIVITY_LIMIT)
            .clamp(1, MAX_ACTIVITY_LIMIT);
        let fetch_limit = page_size + 1;

        let rows = if let Some(before_id) = cursor {
            sqlx::query(
                "SELECT id, app_name, method, request_path, status_code, outcome, \
                        error_summary, byte_size, occurred_at \
                 FROM facai.webdav_activity_logs \
                 WHERE workspace_id = $1 AND id < $2 \
                 ORDER BY id DESC LIMIT $3",
            )
            .bind(workspace_id)
            .bind(before_id)
            .bind(fetch_limit)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT id, app_name, method, request_path, status_code, outcome, \
                        error_summary, byte_size, occurred_at \
                 FROM facai.webdav_activity_logs \
                 WHERE workspace_id = $1 \
                 ORDER BY id DESC LIMIT $2",
            )
            .bind(workspace_id)
            .bind(fetch_limit)
            .fetch_all(&self.pool)
            .await?
        };

        let has_more = rows.len() as i64 > page_size;
        let slice = if has_more {
            &rows[..page_size as usize]
        } else {
            &rows[..]
        };

        let mut items = Vec::with_capacity(slice.len());
        let mut last_id = None;
        for row in slice {
            let id: i64 = row.get("id");
            last_id = Some(id);
            let outcome_raw: String = row.get("outcome");
            let outcome =
                WebDavActivityOutcome::parse(&outcome_raw).unwrap_or(WebDavActivityOutcome::Failed);
            let status_code_i32: i32 = row.get("status_code");
            let occurred_at: DateTime<Utc> = row.get("occurred_at");
            let byte_size: Option<i64> = row.get("byte_size");
            items.push(WebDavActivityItemDto {
                id: id.to_string(),
                app_name: row.get("app_name"),
                method: row.get("method"),
                request_path: row.get("request_path"),
                occurred_at: occurred_at.to_rfc3339_opts(SecondsFormat::Secs, true),
                status_code: u16::try_from(status_code_i32).unwrap_or(500),
                outcome,
                error_summary: row.get("error_summary"),
                byte_size: byte_size.and_then(|n| u64::try_from(n).ok()),
            });
        }

        Ok(WebDavActivityListResponse {
            items,
            next_cursor: if has_more {
                last_id.map(|id| id.to_string())
            } else {
                None
            },
            has_more,
        })
    }
}
