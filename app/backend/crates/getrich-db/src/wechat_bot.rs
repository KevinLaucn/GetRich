//! WeChat-specific storage. Neither credentials nor message text enter the job payload.
use crate::chat::{ChatConnectionStore, UpsertChatConnection};
use crate::jobs::INSERT_BACKGROUND_JOB_SQL;
use getrich_core::crypto::EncryptionContext;
use getrich_core::{
    chat::{
        AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError, ChatProviderKind,
        ConnectionState, ProviderAuthContext,
    },
    contracts::{WechatBotAction, WechatBotManageRequest},
    crypto::CredentialCrypto,
};
use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;
use zeroize::Zeroizing;

pub struct WechatBinding {
    workspace: String,
    record: String,
}

impl WechatBinding {
    pub fn new(workspace: Uuid, connection: Uuid, credential: Uuid) -> Self {
        Self {
            workspace: workspace.to_string(),
            record: format!("{connection}:{credential}"),
        }
    }

    pub fn token(&self) -> EncryptionContext<'_> {
        EncryptionContext {
            purpose: "wechat-ilink-token",
            workspace_id: &self.workspace,
            record_id: &self.record,
        }
    }

    pub fn context(&self) -> EncryptionContext<'_> {
        EncryptionContext {
            purpose: "wechat-ilink-context",
            workspace_id: &self.workspace,
            record_id: &self.record,
        }
    }
}

pub const QUEUE: &str = "wechat_bot";
pub const COMMAND: &str = "wechat.command";

pub async fn enqueue_command(
    tx: &mut Transaction<'_, Postgres>,
    workspace: Uuid,
    message: Uuid,
    generation: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(INSERT_BACKGROUND_JOB_SQL)
        .bind(workspace)
        .bind(QUEUE)
        .bind(COMMAND)
        .bind(message.to_string())
        .bind(message.to_string())
        .bind(chrono::Utc::now())
        .bind(3_i16)
        .bind(serde_json::json!({"generation": generation}))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub struct Grant {
    pub bot_id: String,
    pub owner_id: String,
    pub token: String,
    pub base_url: String,
}
pub enum BindTarget {
    Add(String),
    Reauthorize(Uuid),
}
#[derive(Debug)]
pub enum ChangeError {
    Changed,
    Conflict,
    Mismatch,
    Unavailable,
}
impl From<sqlx::Error> for ChangeError {
    fn from(_: sqlx::Error) -> Self {
        Self::Unavailable
    }
}

async fn change(
    pool: &PgPool,
    revision: Uuid,
) -> Result<(Transaction<'static, Postgres>, Uuid, bool), ChangeError> {
    let mut tx = pool.begin().await?;
    let (workspace, enabled) = sqlx::query_as(
        "UPDATE facai.wechat_bot_settings SET revision=gen_random_uuid()
        WHERE revision=$1 AND workspace_id=(SELECT id FROM facai.workspaces WHERE slug='studio')
        RETURNING workspace_id,enabled",
    )
    .bind(revision)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ChangeError::Changed)?;
    Ok((tx, workspace, enabled))
}

pub async fn bind(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    admin: &str,
    revision: Uuid,
    target: &BindTarget,
    grant: &Grant,
) -> Result<Uuid, ChangeError> {
    let (mut tx, workspace, mut enabled) = change(pool, revision).await?;
    // A QR is scoped to one connection. Never identify it by the masked account hint.
    let name = match target {
        BindTarget::Add(name) => name.clone(),
        BindTarget::Reauthorize(id) => {
            let (name, account_enabled): (String, bool) = sqlx::query_as(
                "SELECT c.display_name, a.enabled
                 FROM facai.wechat_bot_accounts a JOIN facai.chat_connections c USING(workspace_id,connection_id)
                 WHERE a.workspace_id=$1 AND a.connection_id=$2 AND c.account_subject=$3
                   AND c.provider='wechat_ilink' AND c.provider_integration_ref='wechat-bot'
                   AND c.provider_account_id=$4 AND a.owner_id=$5
                 FOR UPDATE OF c,a",
            )
            .bind(workspace)
            .bind(id)
            .bind(admin)
            .bind(&grant.bot_id)
            .bind(&grant.owner_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(ChangeError::Mismatch)?;
            enabled &= account_enabled;
            name
        }
    };
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM facai.wechat_bot_accounts WHERE workspace_id=$1")
            .bind(workspace)
            .fetch_one(&mut *tx)
            .await?;
    if count == 0 {
        enabled = true;
        sqlx::query("UPDATE facai.wechat_bot_settings SET enabled=true WHERE workspace_id=$1")
            .bind(workspace)
            .execute(&mut *tx)
            .await?;
    }
    let conn = ChatConnectionStore::upsert_within_tx(
        &mut tx,
        &UpsertChatConnection {
            workspace_id: workspace,
            account_subject: Some(admin),
            channel: ChatChannel::Wechat,
            provider: ChatProviderKind::WechatIlink,
            provider_integration_ref: "wechat-bot",
            provider_account_id: &grant.bot_id,
            native_account_ref: None,
            display_name: &name,
            avatar_url: None,
            enabled,
            authorization_state: AuthorizationState::Authorized,
            connection_state: if enabled {
                ConnectionState::Connected
            } else {
                ConnectionState::Disabled
            },
        },
    )
    .await?;
    let id = conn.connection_id;
    if let BindTarget::Reauthorize(expected) = target
        && id != *expected
    {
        return Err(ChangeError::Mismatch);
    }
    // Keep the existing connection for a rescan, but never transfer its history to another owner.
    let conflict: bool = sqlx::query_scalar(
        "SELECT
        EXISTS(SELECT 1 FROM facai.wechat_bot_accounts WHERE workspace_id=$1
            AND ((owner_id=$2 AND connection_id<>$3) OR (connection_id=$3 AND (owner_id<>$2 OR $5))))
        OR EXISTS(SELECT 1 FROM facai.chat_conversations WHERE workspace_id=$1 AND connection_id=$3
            AND external_id IS DISTINCT FROM $2)
        OR ($4>=16 AND NOT EXISTS(SELECT 1 FROM facai.wechat_bot_accounts WHERE connection_id=$3))",
    )
    .bind(workspace)
    .bind(&grant.owner_id)
    .bind(id)
    .bind(count)
    .bind(matches!(target, BindTarget::Add(_)))
    .fetch_one(&mut *tx)
    .await?;
    if conflict {
        return Err(ChangeError::Conflict);
    }
    let credential = Uuid::new_v4();
    let binding = WechatBinding::new(workspace, id, credential);
    let raw = Zeroizing::new(
        serde_json::to_string(&(
            &grant.bot_id,
            &grant.owner_id,
            &grant.base_url,
            &grant.token,
        ))
        .map_err(|_| ChangeError::Unavailable)?,
    );
    let encrypted = crypto
        .encrypt(&raw, &binding.token())
        .map_err(|_| ChangeError::Unavailable)?;
    sqlx::query("INSERT INTO facai.wechat_bot_accounts(workspace_id,connection_id,owner_id,credential_id,encrypted_token)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (connection_id) DO UPDATE SET
        credential_id=$4, encrypted_token=$5, encrypted_context=NULL, context_ms=NULL,
        cursor_value='',accept_after=clock_timestamp(),failures=0,
        next_poll_at=now(),poll_lease=NULL").bind(workspace).bind(id).bind(&grant.owner_id).bind(credential).bind(encrypted)
        .execute(&mut *tx).await?;
    sqlx::query(
        "UPDATE facai.chat_connections SET auth_generation=gen_random_uuid(),
        configuration_revision=gen_random_uuid(),updated_at=now() WHERE connection_id=$1",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(id)
}

pub enum Edit {
    Global(bool, Uuid),
    Account(WechatBotManageRequest),
}

pub async fn manage(pool: &PgPool, edit: Edit) -> Result<(), ChangeError> {
    let revision = match &edit {
        Edit::Global(_, rev) => *rev,
        Edit::Account(req) => req.revision,
    };
    let (mut tx, ws, _) = change(pool, revision).await?;
    let id = match edit {
        Edit::Global(enabled, _) => {
            sqlx::query("UPDATE facai.wechat_bot_settings SET enabled=$2 WHERE workspace_id=$1")
                .bind(ws)
                .bind(enabled)
                .execute(&mut *tx)
                .await?;
            None
        }
        Edit::Account(req) => {
            let id = req.connection_id;
            if matches!(req.action, WechatBotAction::Unbind) {
                let removed=sqlx::query("DELETE FROM facai.wechat_bot_accounts WHERE workspace_id=$1 AND connection_id=$2")
                    .bind(ws).bind(id).execute(&mut *tx).await?;
                if removed.rows_affected() != 1 {
                    return Err(ChangeError::Changed);
                }
                sqlx::query("UPDATE facai.chat_connections SET enabled=false, authorization_state='unconfigured',
                    connection_state='disconnected',auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid(),
                    account_subject=NULL,updated_at=now() WHERE workspace_id=$1 AND connection_id=$2 AND provider='wechat_ilink'")
                    .bind(ws).bind(id).execute(&mut *tx).await?;
                sqlx::query(
                    "UPDATE facai.wechat_bot_settings SET enabled=false WHERE workspace_id=$1
                    AND NOT EXISTS(SELECT 1 FROM facai.wechat_bot_accounts WHERE workspace_id=$1)",
                )
                .bind(ws)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                return Ok(());
            }
            let result=sqlx::query("UPDATE facai.wechat_bot_accounts SET enabled=$3 WHERE workspace_id=$1 AND connection_id=$2")
                .bind(ws).bind(id).bind(matches!(req.action,WechatBotAction::Enable)).execute(&mut *tx).await?;
            if result.rows_affected() != 1 {
                return Err(ChangeError::Changed);
            }
            Some(id)
        }
    };
    // Pause revokes outstanding leases and queued commands. History remains readable after resuming.
    let n=sqlx::query("UPDATE facai.chat_connections c SET enabled=s.enabled AND a.enabled,
        connection_state=CASE WHEN c.authorization_state='expired' THEN 'disconnected'
            WHEN s.enabled AND a.enabled THEN 'connected' ELSE 'disabled' END,
        auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid(),updated_at=now()
        FROM facai.wechat_bot_accounts a JOIN facai.wechat_bot_settings s USING(workspace_id)
        WHERE a.connection_id=c.connection_id AND a.workspace_id=$1 AND ($2::uuid IS NULL OR a.connection_id=$2)")
        .bind(ws).bind(id).execute(&mut *tx).await?;
    if n.rows_affected() == 0 {
        return Err(ChangeError::Changed);
    }
    sqlx::query("UPDATE facai.wechat_bot_accounts SET poll_lease=NULL,next_poll_at=now(),failures=0,accept_after=clock_timestamp()
        WHERE workspace_id=$1 AND ($2::uuid IS NULL OR connection_id=$2)")
        .bind(ws).bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

pub async fn open_authority(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
) -> Result<(ProviderAuthContext, Option<Uuid>), ChatCoreError> {
    let row=sqlx::query("SELECT a.credential_id, a.encrypted_token, a.owner_id FROM facai.wechat_bot_accounts a
        JOIN facai.chat_connections c USING(workspace_id,connection_id) JOIN facai.wechat_bot_settings s USING(workspace_id)
        WHERE a.workspace_id=$1 AND a.connection_id=$2 AND c.auth_generation=$3 AND c.configuration_revision=$4
        AND c.enabled AND a.enabled AND s.enabled AND c.provider='wechat_ilink' AND c.authorization_state='authorized'")
        .bind(conn.workspace_id).bind(conn.connection_id).bind(conn.auth_generation).bind(conn.configuration_revision)
        .fetch_optional(pool).await.map_err(|_|ChatCoreError::UpstreamUnavailable)?.ok_or(ChatCoreError::Unauthorized)?;
    let binding = WechatBinding::new(
        conn.workspace_id,
        conn.connection_id,
        row.get("credential_id"),
    );
    let raw = Zeroizing::new(
        crypto
            .decrypt(row.get("encrypted_token"), &binding.token())
            .map_err(|_| ChatCoreError::Unauthorized)?,
    );
    let (bot, owner, base, token): (String, String, String, String) =
        serde_json::from_str(&raw).map_err(|_| ChatCoreError::Unauthorized)?;
    if bot != conn.provider_account_id || owner != row.get::<&str, _>("owner_id") {
        return Err(ChatCoreError::Unauthorized);
    }
    Ok((
        ProviderAuthContext {
            access_token: token,
            secondary_secret: Some(base),
        },
        Some(conn.configuration_revision),
    ))
}

pub async fn reply_target(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    thread: Uuid,
) -> Result<(String, String), ChatCoreError> {
    let row = sqlx::query(
        "SELECT a.owner_id,a.credential_id,a.encrypted_context FROM facai.wechat_bot_accounts a
        JOIN facai.chat_connections c USING(workspace_id,connection_id)
        JOIN facai.chat_conversations t USING(workspace_id,connection_id)
        WHERE a.workspace_id=$1 AND a.connection_id=$2 AND t.id=$3 AND t.external_id=a.owner_id
          AND c.enabled AND a.enabled AND c.auth_generation=$4 AND c.configuration_revision=$5
          AND c.authorization_state='authorized' AND a.encrypted_context IS NOT NULL
          AND a.context_ms > extract(epoch from now()-interval '24 hours')*1000",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(thread)
    .bind(conn.auth_generation)
    .bind(conn.configuration_revision)
    .fetch_optional(pool)
    .await
    .map_err(|_| ChatCoreError::UpstreamUnavailable)?
    .ok_or(ChatCoreError::ReplyWindowClosed)?;
    let binding = WechatBinding::new(
        conn.workspace_id,
        conn.connection_id,
        row.get("credential_id"),
    );
    let context = crypto
        .decrypt(row.get("encrypted_context"), &binding.context())
        .map_err(|_| ChatCoreError::Unauthorized)?;
    Ok((row.get("owner_id"), context))
}

pub async fn command_source(
    pool: &PgPool,
    workspace: Uuid,
    message: Uuid,
    generation: Uuid,
) -> Result<Option<(Uuid, Uuid, String)>, sqlx::Error> {
    sqlx::query_as("SELECT t.id,c.connection_id,m.body_text
        FROM facai.chat_messages m JOIN facai.chat_conversations t ON t.id=m.conversation_id
          AND t.workspace_id=m.workspace_id AND t.connection_id=m.connection_id
        JOIN facai.chat_connections c ON c.connection_id=t.connection_id AND c.workspace_id=t.workspace_id
        JOIN facai.wechat_bot_accounts a ON c.connection_id=a.connection_id AND t.external_id=a.owner_id
        WHERE m.workspace_id=$1 AND m.id=$2 AND c.auth_generation=$3 AND c.provider='wechat_ilink'
          AND c.authorization_state='authorized' AND c.connection_state='connected'
          AND m.sender_kind='visitor' AND m.visibility='visitor' AND m.sent_at>=a.accept_after
          AND m.sent_at>=now()-interval '5 minutes' AND c.enabled AND a.enabled")
        .bind(workspace)
        .bind(message)
        .bind(generation)
        .fetch_optional(pool).await
}
