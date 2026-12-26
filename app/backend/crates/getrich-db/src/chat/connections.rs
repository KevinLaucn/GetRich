use chrono::{DateTime, Utc};
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatProviderKind, ConnectionState,
    ProviderCapabilities,
};
use sqlx::{FromRow, PgPool, Row, postgres::PgRow};
use uuid::Uuid;

#[derive(Clone)]
pub struct ChatConnectionStore {
    pool: PgPool,
}

#[derive(Clone, Debug)]
pub struct UpsertChatConnection<'a> {
    pub workspace_id: Uuid,
    pub account_subject: Option<&'a str>,
    pub channel: ChatChannel,
    pub provider: ChatProviderKind,
    pub provider_integration_ref: &'a str,
    pub provider_account_id: &'a str,
    pub native_account_ref: Option<&'a str>,
    pub display_name: &'a str,
    pub avatar_url: Option<&'a str>,
    pub enabled: bool,
    pub authorization_state: AuthorizationState,
    pub connection_state: ConnectionState,
}

struct ConnectionRow {
    connection_id: Uuid,
    workspace_id: Uuid,
    account_subject: Option<String>,
    channel: String,
    provider: String,
    provider_integration_ref: String,
    provider_account_id: String,
    native_account_ref: Option<String>,
    display_name: String,
    avatar_url: Option<String>,
    enabled: bool,
    authorization_state: String,
    connection_state: String,
    auth_generation: Uuid,
    configuration_revision: Uuid,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl<'r> FromRow<'r, PgRow> for ConnectionRow {
    fn from_row(row: &'r PgRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            connection_id: row.try_get("connection_id")?,
            workspace_id: row.try_get("workspace_id")?,
            account_subject: row.try_get("account_subject")?,
            channel: row.try_get("channel")?,
            provider: row.try_get("provider")?,
            provider_integration_ref: row.try_get("provider_integration_ref")?,
            provider_account_id: row.try_get("provider_account_id")?,
            native_account_ref: row.try_get("native_account_ref")?,
            display_name: row.try_get("display_name")?,
            avatar_url: row.try_get("avatar_url")?,
            enabled: row.try_get("enabled")?,
            authorization_state: row.try_get("authorization_state")?,
            connection_state: row.try_get("connection_state")?,
            auth_generation: row.try_get("auth_generation")?,
            configuration_revision: row.try_get("configuration_revision")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

fn parse_channel(raw: &str) -> ChatChannel {
    match raw {
        "website" => ChatChannel::Website,
        "facebook" => ChatChannel::Facebook,
        "instagram" => ChatChannel::Instagram,
        _ => ChatChannel::Whatsapp,
    }
}

fn parse_provider(raw: &str) -> ChatProviderKind {
    match raw {
        "native_website" => ChatProviderKind::NativeWebsite,
        "meta" => ChatProviderKind::Meta,
        _ => ChatProviderKind::Zernio,
    }
}

fn parse_auth_state(raw: &str) -> AuthorizationState {
    match raw {
        "authorized" => AuthorizationState::Authorized,
        "unconfigured" => AuthorizationState::Unconfigured,
        "expired" => AuthorizationState::Expired,
        "insufficient_permissions" => AuthorizationState::InsufficientPermissions,
        "billing_limited" => AuthorizationState::BillingLimited,
        _ => AuthorizationState::Unavailable,
    }
}

fn auth_state_str(state: AuthorizationState) -> &'static str {
    match state {
        AuthorizationState::Authorized => "authorized",
        AuthorizationState::Unconfigured => "unconfigured",
        AuthorizationState::Expired => "expired",
        AuthorizationState::InsufficientPermissions => "insufficient_permissions",
        AuthorizationState::BillingLimited => "billing_limited",
        AuthorizationState::Unavailable => "unavailable",
    }
}

fn parse_conn_state(raw: &str) -> ConnectionState {
    match raw {
        "connected" => ConnectionState::Connected,
        "disconnected" => ConnectionState::Disconnected,
        "disabled" => ConnectionState::Disabled,
        _ => ConnectionState::PendingVerification,
    }
}

fn conn_state_str(state: ConnectionState) -> &'static str {
    match state {
        ConnectionState::Connected => "connected",
        ConnectionState::Disconnected => "disconnected",
        ConnectionState::Disabled => "disabled",
        ConnectionState::PendingVerification => "pending_verification",
    }
}

impl From<ConnectionRow> for ChannelConnection {
    fn from(row: ConnectionRow) -> Self {
        let channel = parse_channel(&row.channel);
        let provider = parse_provider(&row.provider);
        let capabilities = match (provider, channel) {
            (ChatProviderKind::NativeWebsite, ChatChannel::Website) => {
                ProviderCapabilities::native_website()
            }
            (ChatProviderKind::Meta, ChatChannel::Facebook) => {
                ProviderCapabilities::meta_messaging(true)
            }
            (ChatProviderKind::Meta, ChatChannel::Instagram) => {
                ProviderCapabilities::meta_instagram()
            }
            (ChatProviderKind::Zernio, ChatChannel::Whatsapp) => {
                ProviderCapabilities::zernio_social(true)
            }
            (ChatProviderKind::Zernio, _) => ProviderCapabilities::zernio_social(false),
            _ => ProviderCapabilities::none(),
        };
        Self {
            connection_id: row.connection_id,
            workspace_id: row.workspace_id,
            account_subject: row.account_subject,
            channel,
            provider,
            provider_integration_ref: row.provider_integration_ref,
            provider_account_id: row.provider_account_id,
            native_account_ref: row.native_account_ref,
            display_name: row.display_name,
            avatar_url: row.avatar_url,
            enabled: row.enabled,
            authorization_state: parse_auth_state(&row.authorization_state),
            connection_state: parse_conn_state(&row.connection_state),
            auth_generation: row.auth_generation,
            configuration_revision: row.configuration_revision,
            capabilities,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

impl ChatConnectionStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn studio_workspace_id(&self) -> Result<Option<Uuid>, sqlx::Error> {
        sqlx::query_scalar("SELECT id FROM facai.workspaces WHERE slug = 'studio' LIMIT 1")
            .fetch_optional(&self.pool)
            .await
    }

    pub async fn list_by_workspace(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<ChannelConnection>, sqlx::Error> {
        let rows: Vec<ConnectionRow> = sqlx::query_as(
            "SELECT connection_id, workspace_id, account_subject, channel, provider,
                    provider_integration_ref, provider_account_id, native_account_ref,
                    display_name, avatar_url, enabled, authorization_state, connection_state,
                    auth_generation, configuration_revision, created_at, updated_at
             FROM facai.chat_connections
             WHERE workspace_id = $1
             ORDER BY created_at ASC, connection_id ASC",
        )
        .bind(workspace_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(Into::into).collect())
    }

    pub async fn get_by_id(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
    ) -> Result<Option<ChannelConnection>, sqlx::Error> {
        let row: Option<ConnectionRow> = sqlx::query_as(
            "SELECT connection_id, workspace_id, account_subject, channel, provider,
                    provider_integration_ref, provider_account_id, native_account_ref,
                    display_name, avatar_url, enabled, authorization_state, connection_state,
                    auth_generation, configuration_revision, created_at, updated_at
             FROM facai.chat_connections
             WHERE workspace_id = $1 AND connection_id = $2",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(Into::into))
    }

    pub async fn upsert(
        &self,
        input: &UpsertChatConnection<'_>,
    ) -> Result<ChannelConnection, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let result = Self::upsert_within_tx(&mut tx, input).await?;
        tx.commit().await?;
        Ok(result)
    }

    pub async fn upsert_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        input: &UpsertChatConnection<'_>,
    ) -> Result<ChannelConnection, sqlx::Error> {
        let row: Option<ConnectionRow> = sqlx::query_as(
            "INSERT INTO facai.chat_connections (
                workspace_id, account_subject, channel, provider, provider_integration_ref,
                provider_account_id, native_account_ref, display_name, avatar_url, enabled,
                authorization_state, connection_state
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             ON CONFLICT (workspace_id, provider_integration_ref, provider_account_id)
             DO UPDATE SET
                account_subject = EXCLUDED.account_subject,
                channel = EXCLUDED.channel,
                provider = EXCLUDED.provider,
                native_account_ref = COALESCE(EXCLUDED.native_account_ref, facai.chat_connections.native_account_ref),
                display_name = EXCLUDED.display_name,
                avatar_url = COALESCE(EXCLUDED.avatar_url, facai.chat_connections.avatar_url),
                enabled = EXCLUDED.enabled,
                authorization_state = EXCLUDED.authorization_state,
                connection_state = EXCLUDED.connection_state,
                auth_generation = CASE WHEN
                    (facai.chat_connections.account_subject, facai.chat_connections.channel,
                     facai.chat_connections.provider, facai.chat_connections.native_account_ref,
                     facai.chat_connections.enabled, facai.chat_connections.authorization_state,
                     facai.chat_connections.connection_state)
                    IS DISTINCT FROM (EXCLUDED.account_subject, EXCLUDED.channel, EXCLUDED.provider,
                     COALESCE(EXCLUDED.native_account_ref, facai.chat_connections.native_account_ref),
                     EXCLUDED.enabled, EXCLUDED.authorization_state, EXCLUDED.connection_state)
                    THEN gen_random_uuid() ELSE facai.chat_connections.auth_generation END,
                configuration_revision = gen_random_uuid(),
                updated_at = now()
             WHERE (facai.chat_connections.account_subject, facai.chat_connections.channel,
                         facai.chat_connections.provider, facai.chat_connections.native_account_ref,
                         facai.chat_connections.display_name, facai.chat_connections.avatar_url,
                         facai.chat_connections.enabled, facai.chat_connections.authorization_state,
                         facai.chat_connections.connection_state)
                    IS DISTINCT FROM
                    (EXCLUDED.account_subject, EXCLUDED.channel, EXCLUDED.provider,
                     COALESCE(EXCLUDED.native_account_ref, facai.chat_connections.native_account_ref),
                     EXCLUDED.display_name,
                     COALESCE(EXCLUDED.avatar_url, facai.chat_connections.avatar_url),
                     EXCLUDED.enabled, EXCLUDED.authorization_state, EXCLUDED.connection_state)
             RETURNING connection_id, workspace_id, account_subject, channel, provider,
                       provider_integration_ref, provider_account_id, native_account_ref,
                       display_name, avatar_url, enabled, authorization_state, connection_state,
                       auth_generation, configuration_revision, created_at, updated_at",
        )
        .bind(input.workspace_id)
        .bind(input.account_subject)
        .bind(input.channel.as_str())
        .bind(input.provider.as_str())
        .bind(input.provider_integration_ref)
        .bind(input.provider_account_id)
        .bind(input.native_account_ref)
        .bind(input.display_name)
        .bind(input.avatar_url)
        .bind(input.enabled)
        .bind(auth_state_str(input.authorization_state))
        .bind(conn_state_str(input.connection_state))
        .fetch_optional(&mut **tx)
        .await?;
        let row = match row {
            Some(row) => row,
            None => sqlx::query_as::<_, ConnectionRow>(
                "SELECT connection_id, workspace_id, account_subject, channel, provider,
                        provider_integration_ref, provider_account_id, native_account_ref,
                        display_name, avatar_url, enabled, authorization_state, connection_state,
                        auth_generation, configuration_revision, created_at, updated_at
                 FROM facai.chat_connections
                 WHERE workspace_id = $1 AND provider_integration_ref = $2 AND provider_account_id = $3",
            )
            .bind(input.workspace_id)
            .bind(input.provider_integration_ref)
            .bind(input.provider_account_id)
            .fetch_one(&mut **tx)
            .await?,
        };
        Ok(row.into())
    }

    pub async fn set_enabled(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        enabled: bool,
    ) -> Result<bool, sqlx::Error> {
        let res = sqlx::query(
            "UPDATE facai.chat_connections
             SET enabled = $3,
                 auth_generation = CASE WHEN enabled IS DISTINCT FROM $3 THEN gen_random_uuid() ELSE auth_generation END,
                 configuration_revision = CASE WHEN enabled IS DISTINCT FROM $3 THEN gen_random_uuid() ELSE configuration_revision END,
                 updated_at = CASE WHEN enabled IS DISTINCT FROM $3 THEN now() ELSE updated_at END
             WHERE workspace_id = $1 AND connection_id = $2",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(enabled)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 密钥轮换或重新授权时调用，使旧授权代次（auth_generation）缓存与事件全部失效。
    pub async fn rotate_auth_generation_for_integration(
        &self,
        workspace_id: Uuid,
        provider_integration_ref: &str,
    ) -> Result<u64, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let result =
            Self::rotate_auth_generation_within_tx(&mut tx, workspace_id, provider_integration_ref)
                .await?;
        tx.commit().await?;
        Ok(result)
    }

    pub async fn rotate_auth_generation_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        provider_integration_ref: &str,
    ) -> Result<u64, sqlx::Error> {
        let res = sqlx::query(
            "UPDATE facai.chat_connections
             SET auth_generation = gen_random_uuid(),
                 configuration_revision = gen_random_uuid(),
                 updated_at = now()
             WHERE workspace_id = $1 AND provider_integration_ref = $2",
        )
        .bind(workspace_id)
        .bind(provider_integration_ref)
        .execute(&mut **tx)
        .await?;
        Ok(res.rows_affected())
    }

    /// Retire connections absent from a successful authoritative provider enumeration.
    /// Preserve history and identity references; caller must not invoke on a partial/failed list.
    pub async fn disable_missing_for_integration(
        &self,
        workspace_id: Uuid,
        provider_integration_ref: &str,
        active_ids: &[String],
    ) -> Result<u64, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let result = Self::disable_missing_within_tx(
            &mut tx,
            workspace_id,
            provider_integration_ref,
            active_ids,
        )
        .await?;
        tx.commit().await?;
        Ok(result)
    }

    pub async fn disable_missing_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        provider_integration_ref: &str,
        active_ids: &[String],
    ) -> Result<u64, sqlx::Error> {
        let res = sqlx::query(
            "UPDATE facai.chat_connections
             SET enabled = false, connection_state = 'disconnected', authorization_state = 'unavailable',
                 auth_generation = gen_random_uuid(), configuration_revision = gen_random_uuid(),
                 updated_at = now()
             WHERE workspace_id = $1 AND provider_integration_ref = $2
               AND NOT (provider_account_id = ANY($3))
               AND (enabled OR connection_state <> 'disconnected' OR authorization_state <> 'unavailable')",
        )
        .bind(workspace_id)
        .bind(provider_integration_ref)
        .bind(active_ids)
        .execute(&mut **tx)
        .await?;
        Ok(res.rows_affected())
    }

    /// Reflect a verified expiry of the exact Instagram credential; caller
    /// holds the integration writer fence and rechecks the saved revision.
    pub async fn expire_instagram_binding(
        &self,
        workspace_id: Uuid,
        account_id: &str,
    ) -> Result<u64, sqlx::Error> {
        let result = sqlx::query(
            "UPDATE facai.chat_connections
             SET authorization_state='expired',connection_state='disconnected',
                 auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid(),updated_at=now()
             WHERE workspace_id=$1 AND provider='meta' AND channel='instagram'
               AND provider_integration_ref='meta-instagram' AND provider_account_id=$2
               AND enabled AND (authorization_state<>'expired' OR connection_state<>'disconnected')",
        )
        .bind(workspace_id)
        .bind(account_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    pub async fn delete_by_integration(
        &self,
        workspace_id: Uuid,
        provider_integration_ref: &str,
    ) -> Result<u64, sqlx::Error> {
        let res = sqlx::query(
            "DELETE FROM facai.chat_connections
             WHERE workspace_id = $1 AND provider_integration_ref = $2",
        )
        .bind(workspace_id)
        .bind(provider_integration_ref)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }
}
