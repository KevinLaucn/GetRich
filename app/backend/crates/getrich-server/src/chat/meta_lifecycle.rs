//! Meta-only credential health and Instagram token renewal. The common chat
//! API sees authorization state, not provider OAuth/refresh protocol.
use super::routing::meta_http_client;
use super::service::ChatCoreService;
use crate::integration_settings::{SavedMetaFacebookSettings, SavedMetaInstagramSettings};
use crate::state::AppState;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError, ChatProviderKind,
    ConnectionState,
};
use getrich_db::chat::ChatConnectionStore;
use getrich_db::integration_settings::Provider;
use getrich_integrations::meta::facebook::check_facebook_page_authorization;
use getrich_integrations::meta::instagram::{
    check_instagram_account_authorization, refresh_instagram_access_token,
};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::time::Instant;
use uuid::Uuid;

const TOKEN_RENEW_AHEAD_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const TICK: Duration = Duration::from_secs(15 * 60);
const HEALTH_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const PROBE_BATCH: usize = 8;

#[derive(PartialEq, Eq, Debug)]
enum TokenMaintenance {
    Current,
    Refresh,
    Expired,
}

fn token_maintenance(expires: i64, now: i64) -> TokenMaintenance {
    if expires <= now {
        TokenMaintenance::Expired
    } else if expires.saturating_sub(now) <= TOKEN_RENEW_AHEAD_MS {
        TokenMaintenance::Refresh
    } else {
        TokenMaintenance::Current
    }
}

/// Project the authoritative Meta config onto the read-only public directory.
/// One unavailable integration must not disable the other channel. Normal
/// credential expiry is an explicit auth state, not a storage/projection error.
pub async fn project_meta_directory(
    admin: &crate::integration_settings::IntegrationAdministration,
    rows: &mut [ChannelConnection],
) -> bool {
    let mut coherent = true;
    let affected = |row: &ChannelConnection, channel: ChatChannel| {
        row.provider == ChatProviderKind::Meta && row.channel == channel && row.enabled
    };
    let unavailable = |row: &mut ChannelConnection| {
        row.authorization_state = AuthorizationState::Unavailable;
        row.connection_state = ConnectionState::Disconnected;
    };
    if rows.iter().any(|row| affected(row, ChatChannel::Facebook)) {
        let config = admin
            .store
            .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
            .await;
        for row in rows
            .iter_mut()
            .filter(|row| affected(row, ChatChannel::Facebook))
        {
            let valid = config
                .as_ref()
                .ok()
                .and_then(|row| row.as_ref())
                .is_some_and(|(_, cfg)| {
                    cfg.enabled
                        && row.provider_integration_ref == "meta-facebook"
                        && row.native_account_ref.as_deref()
                            == Some(row.provider_account_id.as_str())
                        && cfg
                            .page_tokens
                            .get(&row.provider_account_id)
                            .is_some_and(|token| !token.trim().is_empty())
                });
            if !valid {
                unavailable(row);
                coherent = false;
            }
        }
    }
    if rows.iter().any(|row| affected(row, ChatChannel::Instagram)) {
        let config = admin
            .store
            .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
            .await;
        for row in rows
            .iter_mut()
            .filter(|row| affected(row, ChatChannel::Instagram))
        {
            let cfg = config
                .as_ref()
                .ok()
                .and_then(|value| value.as_ref())
                .map(|(_, cfg)| cfg);
            if cfg.is_none_or(|cfg| {
                !cfg.enabled
                    || row.provider_integration_ref != "meta-instagram"
                    || cfg.ig_user_id.as_deref() != Some(row.provider_account_id.as_str())
                    || row.native_account_ref.as_deref() != cfg.ig_user_id.as_deref()
                    || cfg
                        .access_token
                        .as_deref()
                        .is_none_or(|token| token.trim().is_empty())
            }) {
                unavailable(row);
                coherent = false;
            } else if cfg
                .and_then(|cfg| cfg.access_token_expires_at_ms)
                .is_none_or(|expiry| expiry <= chrono::Utc::now().timestamp_millis())
            {
                row.authorization_state = AuthorizationState::Expired;
                row.connection_state = ConnectionState::Disconnected;
            }
        }
    }
    coherent
}

/// Persist only authoritative credential failures for the exact binding.
/// Lock integration settings before connection to match OAuth/webhook order.
/// No network work or process-global lock occurs in this transaction.
async fn persist_invalid_binding(
    state: &AppState,
    connection: &ChannelConnection,
    revision: Uuid,
    authorization: AuthorizationState,
) -> Result<bool, sqlx::Error> {
    if connection.provider != ChatProviderKind::Meta || !connection.enabled {
        return Ok(false);
    }
    let status = match authorization {
        AuthorizationState::Expired => "expired",
        AuthorizationState::InsufficientPermissions => "insufficient_permissions",
        _ => return Ok(false),
    };
    let Some(admin) = state.integrations.as_ref() else {
        return Ok(false);
    };
    let mut tx = admin.store.pool().begin().await?;
    let found: Option<Uuid> = sqlx::query_scalar(
        "SELECT revision FROM facai.integration_settings WHERE provider=$1 AND revision=$2 FOR SHARE"
    ).bind(&connection.provider_integration_ref).bind(revision).fetch_optional(&mut *tx).await?;
    if found.is_none() {
        return Ok(false);
    }
    let changed = sqlx::query(
        "UPDATE facai.chat_connections
         SET authorization_state=$7,connection_state='disconnected',
             auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid(),updated_at=now()
         WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3
           AND configuration_revision=$4 AND provider='meta' AND provider_integration_ref=$5
           AND provider_account_id=$6 AND enabled AND authorization_state='authorized'"
    ).bind(connection.workspace_id).bind(connection.connection_id).bind(connection.auth_generation)
      .bind(connection.configuration_revision).bind(&connection.provider_integration_ref)
      .bind(&connection.provider_account_id).bind(status).execute(&mut *tx).await?.rows_affected() > 0;
    tx.commit().await?;
    if changed {
        ChatCoreService::new(state)
            .invalidate_connection_cache(connection.workspace_id, connection.connection_id)
            .await;
    }
    Ok(changed)
}

/// Request-path invalidation never treats a single peer-specific permission
/// refusal as proof that the whole account lost its messaging grant. Confirm
/// permission denials against the exact account's own conversation edge.
pub async fn record_meta_request_error(
    state: &AppState,
    connection: &ChannelConnection,
    revision: Option<Uuid>,
    error: &ChatCoreError,
) {
    if connection.provider != ChatProviderKind::Meta {
        return;
    }
    let Some(revision) = revision else {
        return;
    };
    let authorization = match error {
        ChatCoreError::Unauthorized => AuthorizationState::Expired,
        ChatCoreError::PermissionDenied => {
            let Some(admin) = state.integrations.as_ref() else {
                return;
            };
            let Ok(http) = meta_http_client() else {
                return;
            };
            let probe = match connection.channel {
                ChatChannel::Facebook => {
                    let Ok(Some((rev, config))) = admin
                        .store
                        .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
                        .await
                    else {
                        return;
                    };
                    if rev != revision || !config.enabled {
                        return;
                    }
                    let Some(token) = config.page_tokens.get(&connection.provider_account_id)
                    else {
                        return;
                    };
                    check_facebook_page_authorization(&http, &connection.provider_account_id, token)
                        .await
                }
                ChatChannel::Instagram => {
                    let Ok(Some((rev, config))) = admin
                        .store
                        .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
                        .await
                    else {
                        return;
                    };
                    if rev != revision
                        || !config.enabled
                        || config.ig_user_id.as_deref() != Some(&connection.provider_account_id)
                    {
                        return;
                    }
                    let Some(token) = config.access_token.as_deref() else {
                        return;
                    };
                    check_instagram_account_authorization(
                        &http,
                        &connection.provider_account_id,
                        token,
                    )
                    .await
                }
                _ => return,
            };
            match probe {
                Ok(AuthorizationState::Expired) => AuthorizationState::Expired,
                Ok(AuthorizationState::InsufficientPermissions) => {
                    AuthorizationState::InsufficientPermissions
                }
                _ => return,
            }
        }
        _ => return,
    };
    if persist_invalid_binding(state, connection, revision, authorization)
        .await
        .is_err()
    {
        tracing::warn!("Meta credential health update unavailable");
    }
}

fn bind_is_current(connection: &ChannelConnection, integration: &str, account: &str) -> bool {
    connection.provider == ChatProviderKind::Meta
        && connection.provider_integration_ref == integration
        && connection.enabled
        && connection.authorization_state == AuthorizationState::Authorized
        && connection.provider_account_id == account
        && connection.native_account_ref.as_deref() == Some(account)
}

/// Existing application supervisor; no separate container or always-on work
/// for disabled integrations. 15-minute maintenance ticks, bounded health probes
/// every six hours per binding, retry renewal monotonically before expiry.
pub fn start_meta_lifecycle(
    state: &Arc<AppState>,
    mut stopping: tokio::sync::watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    state.integrations.as_ref()?;
    let state = state.clone();
    Some(tokio::spawn(async move {
        let mut ticker = tokio::time::interval(TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut retry: Option<(Uuid, Instant, u32)> = None;
        let mut next_health = HashMap::<(Uuid, Uuid, Uuid), Instant>::new();
        loop {
            if *stopping.borrow() {
                break;
            }
            tokio::select! {
                changed = stopping.changed() => { if changed.is_err() || *stopping.borrow() { break; } continue; }
                _ = ticker.tick() => {}
            }
            let Some(admin) = state.integrations.as_ref() else {
                break;
            };
            let fb = admin
                .store
                .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
                .await
                .ok()
                .flatten()
                .filter(|(_, cfg)| cfg.enabled && !cfg.page_tokens.is_empty());
            let ig = admin
                .store
                .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
                .await
                .ok()
                .flatten()
                .filter(|(_, cfg)| cfg.enabled && cfg.ig_user_id.is_some());
            if fb.is_none() && ig.is_none() {
                retry = None;
                next_health.clear();
                continue;
            }
            let store = ChatConnectionStore::new(admin.store.pool().clone());
            let Ok(Some(ws)) = store.studio_workspace_id().await else {
                continue;
            };
            let Ok(rows) = store.list_by_workspace(ws).await else {
                continue;
            };
            let Ok(http) = meta_http_client() else {
                continue;
            };

            // Renewal independent of UI traffic; retain previous credential on
            // transient failure, but mark definite expiry immediately.
            if let Some((revision, saved)) = ig.as_ref()
                && let Some(account) = saved.ig_user_id.as_deref()
                && let Some(conn) = rows
                    .iter()
                    .find(|c| bind_is_current(c, "meta-instagram", account))
            {
                let now = chrono::Utc::now().timestamp_millis();
                match token_maintenance(saved.access_token_expires_at_ms.unwrap_or(0), now) {
                    TokenMaintenance::Expired => {
                        let _ = persist_invalid_binding(
                            &state,
                            conn,
                            *revision,
                            AuthorizationState::Expired,
                        )
                        .await;
                        retry = None;
                    }
                    TokenMaintenance::Current => {
                        retry = None;
                    }
                    TokenMaintenance::Refresh => {
                        let (due, attempts) = match retry {
                            Some((prior, due, attempts)) if prior == *revision => (due, attempts),
                            _ => (Instant::now(), 0),
                        };
                        if Instant::now() >= due {
                            let result = async {
                                let token = saved
                                    .access_token
                                    .as_deref()
                                    .filter(|s| !s.trim().is_empty())
                                    .ok_or(ChatCoreError::Unauthorized)?;
                                let renewed = refresh_instagram_access_token(&http, token).await?;
                                let seconds = renewed
                                    .expires_in
                                    .filter(|seconds| *seconds > 24 * 60 * 60)
                                    .ok_or(ChatCoreError::UpstreamUnavailable)?;
                                if renewed.access_token.trim().is_empty() {
                                    return Err(ChatCoreError::UpstreamUnavailable);
                                }
                                // Refresh is a grant exchange for the exact existing token.
                                // Persist the successful renewal before a separate health probe:
                                // a transient verification request must not discard a new token.
                                let mut next = saved.clone();
                                next.access_token = Some(renewed.access_token);
                                next.access_token_expires_at_ms = Some(now.saturating_add(
                                    i64::try_from(seconds.saturating_mul(1000)).unwrap_or(i64::MAX),
                                ));
                                let _guard = admin.meta_write.lock().await;
                                // Request error invalidation shares the settings-row lock.
                                // Fence both credential revision and connection generation
                                // in the same transaction; no stale refresh may resurrect.
                                let mut tx = admin.store.pool().begin().await.map_err(|_| ChatCoreError::UpstreamUnavailable)?;
                                let current: Option<Uuid> = sqlx::query_scalar("SELECT revision FROM facai.integration_settings WHERE provider='meta-instagram' AND revision=$1 FOR UPDATE")
                                    .bind(revision).fetch_optional(&mut *tx).await.map_err(|_| ChatCoreError::UpstreamUnavailable)?;
                                if current.is_none() { return Err(ChatCoreError::Conflict("integration_changed")); }
                                let binding: Option<Uuid> = sqlx::query_scalar("SELECT connection_id FROM facai.chat_connections WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND configuration_revision=$4 AND provider='meta' AND provider_integration_ref='meta-instagram' AND provider_account_id=$5 AND enabled AND authorization_state='authorized' FOR SHARE")
                                    .bind(ws).bind(conn.connection_id).bind(conn.auth_generation).bind(conn.configuration_revision).bind(account)
                                    .fetch_optional(&mut *tx).await.map_err(|_| ChatCoreError::UpstreamUnavailable)?;
                                if binding.is_none() { return Err(ChatCoreError::Conflict("integration_changed")); }
                                if admin.store.write_within_tx(&mut tx, Provider::MetaInstagram, Some(*revision), &next).await.map_err(|_| ChatCoreError::UpstreamUnavailable)?.is_none() {
                                    return Err(ChatCoreError::Conflict("integration_changed"));
                                }
                                tx.commit().await.map_err(|_| ChatCoreError::UpstreamUnavailable)?;
                                Ok::<(), ChatCoreError>(())
                            }
                            .await;
                            match result {
                                Ok(()) | Err(ChatCoreError::Conflict(_)) => retry = None,
                                Err(ChatCoreError::Unauthorized) => {
                                    let _ = persist_invalid_binding(
                                        &state,
                                        conn,
                                        *revision,
                                        AuthorizationState::Expired,
                                    )
                                    .await;
                                    retry = None;
                                }
                                Err(ChatCoreError::PermissionDenied) => {
                                    let _ = persist_invalid_binding(
                                        &state,
                                        conn,
                                        *revision,
                                        AuthorizationState::InsufficientPermissions,
                                    )
                                    .await;
                                    retry = None;
                                }
                                Err(_) => {
                                    let seconds =
                                        (15 * 60 * (1_u64 << attempts.min(5))).min(6 * 60 * 60);
                                    retry = Some((
                                        *revision,
                                        Instant::now() + Duration::from_secs(seconds),
                                        attempts.saturating_add(1),
                                    ));
                                    tracing::warn!(
                                        "Instagram token renewal temporarily unavailable; current credential retained"
                                    );
                                }
                            }
                        }
                    }
                }
            } else {
                retry = None;
            }

            let mut active = std::collections::HashSet::new();
            let mut count = 0;
            for conn in &rows {
                if *stopping.borrow() {
                    break;
                }
                let (revision, token) = match conn.channel {
                    ChatChannel::Facebook => {
                        let Some((rev, cfg)) = fb.as_ref() else {
                            continue;
                        };
                        let Some(token) = cfg.page_tokens.get(&conn.provider_account_id) else {
                            continue;
                        };
                        if !bind_is_current(conn, "meta-facebook", &conn.provider_account_id) {
                            continue;
                        }
                        (*rev, token.as_str())
                    }
                    ChatChannel::Instagram => {
                        let Some((rev, cfg)) = ig.as_ref() else {
                            continue;
                        };
                        if cfg.ig_user_id.as_deref() != Some(&conn.provider_account_id)
                            || !bind_is_current(conn, "meta-instagram", &conn.provider_account_id)
                            || cfg.access_token_expires_at_ms.is_none_or(|expires| {
                                expires <= chrono::Utc::now().timestamp_millis()
                            })
                        {
                            continue;
                        }
                        let Some(token) = cfg.access_token.as_deref() else {
                            continue;
                        };
                        (*rev, token)
                    }
                    _ => continue,
                };
                let key = (conn.connection_id, conn.auth_generation, revision);
                active.insert(key);
                if count >= PROBE_BATCH
                    || next_health
                        .get(&key)
                        .is_some_and(|due| *due > Instant::now())
                {
                    continue;
                }
                count += 1;
                let result = match conn.channel {
                    ChatChannel::Facebook => {
                        check_facebook_page_authorization(&http, &conn.provider_account_id, token)
                            .await
                    }
                    ChatChannel::Instagram => {
                        check_instagram_account_authorization(
                            &http,
                            &conn.provider_account_id,
                            token,
                        )
                        .await
                    }
                    _ => continue,
                };
                match result {
                    Ok(AuthorizationState::Authorized) => {
                        next_health.insert(key, Instant::now() + HEALTH_INTERVAL);
                    }
                    Ok(
                        authorization @ (AuthorizationState::Expired
                        | AuthorizationState::InsufficientPermissions),
                    ) => {
                        let _ =
                            persist_invalid_binding(&state, conn, revision, authorization).await;
                        next_health.insert(key, Instant::now() + HEALTH_INTERVAL);
                    }
                    _ => {
                        // Transient failures do not erase useful auth state. Retry
                        // at next tick; no cross-account rate-limit coupling.
                        next_health.insert(key, Instant::now() + TICK);
                    }
                }
            }
            next_health.retain(|key, _| active.contains(key));
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maintenance_due_only_near_expiry_and_never_refreshes_expired_token() {
        assert_eq!(
            TokenMaintenance::Current,
            token_maintenance(TOKEN_RENEW_AHEAD_MS + 1, 0)
        );
        assert_eq!(
            TokenMaintenance::Refresh,
            token_maintenance(TOKEN_RENEW_AHEAD_MS, 0)
        );
        assert_eq!(TokenMaintenance::Expired, token_maintenance(0, 0));
    }
}
