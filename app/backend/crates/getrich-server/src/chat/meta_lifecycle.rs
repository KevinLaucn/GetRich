//! Meta-only credential health and per-account grant expiry. The common chat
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
use getrich_integrations::meta::instagram::check_instagram_account_authorization;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::time::Instant;
use uuid::Uuid;

const TICK: Duration = Duration::from_secs(15 * 60);
const HEALTH_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const PROBE_BATCH: usize = 8;
const REPAIR_INTERVAL: Duration = Duration::from_secs(5 * 60);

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
            let grant = cfg
                .filter(|cfg| {
                    cfg.enabled
                        && row.provider_integration_ref == "meta-instagram"
                        && row.native_account_ref.as_deref() == Some(&row.provider_account_id)
                })
                .and_then(|cfg| cfg.grant(&row.provider_account_id));
            let now = chrono::Utc::now().timestamp_millis();
            if matches!(
                row.authorization_state,
                AuthorizationState::InsufficientPermissions | AuthorizationState::Unavailable
            ) {
                continue;
            }
            if grant.is_some_and(|g| g.expires_at_ms.is_some_and(|expiry| expiry <= now)) {
                row.authorization_state = AuthorizationState::Expired;
                row.connection_state = ConnectionState::Disconnected;
            } else if !grant.is_some_and(|g| g.usable(now)) {
                unavailable(row);
                coherent = false;
            }
        }
    }
    if rows.iter().any(|row| affected(row, ChatChannel::Whatsapp)) {
        let config = admin
            .store
            .read::<crate::integration_settings::SavedWhatsAppSettings>(Provider::MetaWhatsapp)
            .await;
        for row in rows
            .iter_mut()
            .filter(|row| affected(row, ChatChannel::Whatsapp))
        {
            if !config
                .as_ref()
                .ok()
                .and_then(|v| v.as_ref())
                .is_some_and(|(_, cfg)| super::whatsapp::matches_binding(row, cfg))
            {
                unavailable(row);
                coherent = false;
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
        AuthorizationState::Unavailable => "unavailable",
        AuthorizationState::InsufficientPermissions => "insufficient_permissions",
        _ => return Ok(false),
    };
    let Some(admin) = state.integrations.as_ref() else {
        return Ok(false);
    };
    // A token-level failure affects every account on this exact BISU.
    // Account-scoped permission denials must never retire its siblings.
    let shared = if connection.channel == ChatChannel::Instagram
        && authorization == AuthorizationState::Unavailable
    {
        let Some((rev, saved)) = admin
            .store
            .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
            .await
            .map_err(|_| sqlx::Error::Protocol("Instagram settings unavailable".into()))?
        else {
            return Ok(false);
        };
        if rev != revision {
            return Ok(false);
        }
        let Some(grant) = saved.grant(&connection.provider_account_id) else {
            return Ok(false);
        };
        grant.account_ids.clone()
    } else {
        Vec::new()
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
    let mut invalidated = Vec::<Uuid>::new();
    if changed && shared.len() > 1 {
        invalidated = sqlx::query_scalar(
            "UPDATE facai.chat_connections
             SET authorization_state='unavailable', connection_state='disconnected',
                 auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid(),updated_at=now()
             WHERE workspace_id=$1 AND provider='meta' AND provider_integration_ref='meta-instagram'
               AND channel='instagram' AND enabled AND authorization_state='authorized'
               AND provider_account_id=ANY($2) RETURNING connection_id"
        ).bind(connection.workspace_id).bind(shared).fetch_all(&mut *tx).await?;
    }
    tx.commit().await?;
    if changed {
        invalidated.push(connection.connection_id);
        let chat = ChatCoreService::new(state);
        for id in invalidated {
            chat.invalidate_connection_cache(connection.workspace_id, id)
                .await;
        }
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
        // Graph code 190 alone is not proof of time expiry. Do not keep
        // accepting events as an expired binding after a possible revocation.
        ChatCoreError::Unauthorized => AuthorizationState::Unavailable,
        ChatCoreError::Conflict("whatsapp_phone_missing")
            if super::whatsapp::is_cloud(connection) =>
        {
            AuthorizationState::Unavailable
        }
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
                    if rev != revision || !config.enabled {
                        return;
                    }
                    let Some(grant) = config.grant(&connection.provider_account_id) else {
                        return;
                    };
                    check_instagram_account_authorization(
                        &http,
                        &connection.provider_account_id,
                        &grant.access_token,
                    )
                    .await
                }
                _ => return,
            };
            match probe {
                Ok(AuthorizationState::Expired | AuthorizationState::Unavailable) => {
                    AuthorizationState::Unavailable
                }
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

// Poll independently of the desktop. Scan a bounded number of accounts per
// tick, rotating so an unavailable account cannot starve the rest.
async fn repair_inboxes(
    state: &AppState,
    last: &mut Option<Uuid>,
    cursors: &mut HashMap<Uuid, String>,
) -> Result<(), ()> {
    let admin = state.integrations.as_ref().ok_or(())?;
    let Some((_, saved)) = admin
        .store
        .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
        .await
        .map_err(|_| ())?
        .filter(|(_, s)| s.enabled && !s.grants.is_empty())
    else {
        cursors.clear();
        return Ok(());
    };
    let store = ChatConnectionStore::new(admin.store.pool().clone());
    let ws = store
        .studio_workspace_id()
        .await
        .map_err(|_| ())?
        .ok_or(())?;
    let mut rows = store.list_by_workspace(ws).await.map_err(|_| ())?;
    rows.retain(|c| {
        c.channel == ChatChannel::Instagram
            && bind_is_current(c, "meta-instagram", &c.provider_account_id)
            && matches!(
                c.connection_state,
                ConnectionState::Connected | ConnectionState::PendingVerification
            )
            && saved
                .grant(&c.provider_account_id)
                .is_some_and(|g| g.usable(chrono::Utc::now().timestamp_millis()))
    });
    cursors.retain(|id, _| rows.iter().any(|c| c.connection_id == *id));
    if rows.is_empty() {
        return Ok(());
    }
    rows.sort_unstable_by_key(|c| c.connection_id);
    if let Some(id) = *last {
        let start = rows.partition_point(|c| c.connection_id <= id);
        rows.rotate_left(start);
    }
    let service = ChatCoreService::new(state);
    let adapter = getrich_integrations::meta::MetaInstagramChatAdapter::with_client(
        meta_http_client().map_err(|_| ())?,
        None,
    );
    for conn in rows.iter().take(PROBE_BATCH) {
        *last = Some(conn.connection_id);
        let resume = cursors.remove(&conn.connection_id);
        match tokio::time::timeout(
            Duration::from_secs(20),
            service.reconcile_instagram(conn, &adapter, resume.as_deref()),
        )
        .await
        {
            Ok(Ok(Some(cursor))) => {
                cursors.insert(conn.connection_id, cursor);
            }
            Ok(Ok(None)) => {}
            _ => tracing::warn!("Instagram recent history repair incomplete; retry on next cycle"),
        }
    }
    Ok(())
}

/// Existing application supervisor; no separate container or always-on work
/// for disabled integrations. 15-minute maintenance ticks, bounded health probes
/// every six hours per binding. A BISU never uses the legacy Instagram refresh endpoint.
pub fn start_meta_lifecycle(
    state: &Arc<AppState>,
    mut stopping: tokio::sync::watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    state.integrations.as_ref()?;
    let state = state.clone();
    Some(tokio::spawn(async move {
        let mut ticker = tokio::time::interval(TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut repair = tokio::time::interval(REPAIR_INTERVAL);
        repair.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last = None;
        let mut cursors = HashMap::new();
        let mut next_health = HashMap::<(Uuid, Uuid, Uuid), Instant>::new();
        loop {
            if *stopping.borrow() {
                break;
            }
            tokio::select! {
                changed = stopping.changed() => { if changed.is_err() || *stopping.borrow() { break; } continue; }
                _ = ticker.tick() => {}
                _ = repair.tick() => {
                    tokio::select! {
                        _ = stopping.changed() => break,
                        result = repair_inboxes(&state, &mut last, &mut cursors) => {
                            if result.is_err() {
                                tracing::warn!("Unable to load Instagram accounts for history repair");
                            }
                        }
                    }
                    continue;
                }
            }
            let Some(admin) = state.integrations.as_ref() else {
                break;
            };
            crate::routes::threads::maintain(&state).await;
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
                .filter(|(_, cfg)| cfg.enabled && !cfg.grants.is_empty());
            if fb.is_none() && ig.is_none() {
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
                        if !bind_is_current(conn, "meta-instagram", &conn.provider_account_id) {
                            continue;
                        }
                        let Some(grant) = cfg.grant(&conn.provider_account_id) else {
                            continue;
                        };
                        let now = chrono::Utc::now().timestamp_millis();
                        if grant.expires_at_ms.is_some_and(|expires| expires <= now) {
                            let _ = persist_invalid_binding(
                                &state,
                                conn,
                                *rev,
                                AuthorizationState::Expired,
                            )
                            .await;
                            continue;
                        }
                        if !grant.usable(now) {
                            continue;
                        }
                        (*rev, grant.access_token.as_str())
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
                        | AuthorizationState::Unavailable
                        | AuthorizationState::InsufficientPermissions),
                    ) => {
                        let state_from_probe = match authorization {
                            AuthorizationState::Expired => AuthorizationState::Unavailable,
                            other => other,
                        };
                        let _ =
                            persist_invalid_binding(&state, conn, revision, state_from_probe).await;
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
