//! One iLink account per Chat Core connection. No SDK-owned files, state or sidecar.
mod worker;
use crate::state::AppState;
use getrich_core::{
    chat::{ChannelConnection, ChatCoreError, ProviderAuthContext},
    contracts::{WechatBotAccount, WechatBotStatus},
    crypto::CredentialCrypto,
};
use getrich_db::wechat_bot as storage;
use getrich_integrations::wechat_ilink::PROTOCOL_VERSION;
use sqlx::{PgPool, Row};
pub(crate) use storage::{BindTarget, ChangeError, Edit, Grant, reply_target};
use uuid::Uuid;
pub use worker::start;

pub(crate) static WECHAT_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub(crate) fn hint(owner: &str) -> String {
    let name = owner.split('@').next().unwrap_or_default();
    let suffix: String = name
        .chars()
        .skip(name.chars().count().saturating_sub(4))
        .collect();
    format!("••••{suffix}")
}

fn newer(version: &str) -> bool {
    fn parse(s: &str) -> Option<[u64; 3]> {
        s.split('.')
            .map(str::parse)
            .collect::<Result<Vec<_>, _>>()
            .ok()?
            .try_into()
            .ok()
    }
    parse(version)
        .zip(parse(PROTOCOL_VERSION))
        .is_some_and(|(a, b)| a > b)
}

pub(crate) async fn status(pool: &PgPool) -> Result<WechatBotStatus, sqlx::Error> {
    // A single snapshot prevents returning an old account list with a new revision.
    let rows = sqlx::query("SELECT s.enabled, s.revision, s.latest_version, a.connection_id, a.owner_id,
            a.enabled AS account_enabled, c.authorization_state, c.display_name, c.connection_state, a.failures
        FROM facai.wechat_bot_settings s JOIN facai.workspaces w ON w.id=s.workspace_id AND w.slug='studio'
        LEFT JOIN facai.wechat_bot_accounts a ON s.workspace_id=a.workspace_id
        LEFT JOIN facai.chat_connections c USING (connection_id)
        ORDER BY c.created_at, c.connection_id").fetch_all(pool).await?;
    let first = rows.first().ok_or(sqlx::Error::RowNotFound)?;
    let latest_version: Option<String> = first.try_get("latest_version")?;
    let mut result = WechatBotStatus {
        enabled: first.try_get("enabled")?,
        revision: first.try_get("revision")?,
        accounts: vec![],
        protocol_version: PROTOCOL_VERSION.to_owned(),
        update_available: latest_version.as_deref().is_some_and(newer),
        latest_version,
    };
    for row in rows {
        let Some(connection_id) = row.try_get::<Option<Uuid>, _>("connection_id")? else {
            continue;
        };
        let state = if row.try_get::<&str, _>("authorization_state")? == "expired" {
            "expired"
        } else if row.try_get::<i32, _>("failures")? >= 3
            && row.try_get::<&str, _>("connection_state")? == "connected"
        {
            "disconnected"
        } else {
            row.try_get("connection_state")?
        };
        result.accounts.push(WechatBotAccount {
            connection_id,
            display_name: row.try_get("display_name")?,
            owner_hint: hint(row.try_get("owner_id")?),
            enabled: row.try_get("account_enabled")?,
            state: state.to_owned(),
        });
    }
    Ok(result)
}

pub(crate) async fn bind(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    admin: &str,
    revision: Uuid,
    target: &BindTarget,
    grant: &Grant,
) -> Result<Uuid, ChangeError> {
    let _guard = WECHAT_WRITE.lock().await;
    storage::bind(pool, crypto, admin, revision, target, grant).await
}

pub(crate) async fn manage(pool: &PgPool, edit: Edit) -> Result<WechatBotStatus, ChangeError> {
    let _guard = WECHAT_WRITE.lock().await;
    storage::manage(pool, edit).await?;
    Ok(status(pool).await?)
}

pub(crate) async fn authority(
    state: &AppState,
    conn: &ChannelConnection,
) -> Result<(ProviderAuthContext, Option<Uuid>), ChatCoreError> {
    let pool = state
        .integrations
        .as_ref()
        .ok_or(ChatCoreError::UpstreamUnavailable)?
        .store
        .pool();
    let crypto = state.crypto.as_ref().ok_or(ChatCoreError::Unauthorized)?;
    if !state.sessions.as_ref().is_some_and(|s| {
        conn.account_subject
            .as_deref()
            .is_some_and(|a| s.is_super_admin(a))
    }) {
        return Err(ChatCoreError::Unauthorized);
    }
    storage::open_authority(pool, crypto, conn).await
}

#[cfg(test)]
mod tests;
