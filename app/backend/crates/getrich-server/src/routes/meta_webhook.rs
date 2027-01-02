use crate::chat::inbound::process_normalized_events;
use crate::integration_settings::{SavedMetaFacebookSettings, SavedMetaInstagramSettings};
use crate::state::AppState;
use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use getrich_core::chat::{AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState};
use getrich_db::chat::ChatConnectionStore;
use getrich_db::integration_settings::Provider;
use getrich_integrations::meta::webhook::{
    meta_webhook_channel, parse_meta_webhook_events, verify_meta_challenge, verify_meta_signature,
};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use uuid::Uuid;

const MAX_BODY_BYTES: usize = 1024 * 1024;

pub(super) fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/webhooks/meta/{channel}", get(challenge).post(receive))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

#[derive(Deserialize)]
struct MetaChallengeQuery {
    #[serde(rename = "hub.mode")]
    mode: Option<String>,
    #[serde(rename = "hub.verify_token")]
    verify_token: Option<String>,
    #[serde(rename = "hub.challenge")]
    challenge: Option<String>,
}

// Both channels may use one Meta app. Verify the object and account independently.
fn endpoint_channel(path: &str) -> Option<(ChatChannel, &'static str)> {
    match path {
        "facebook" => Some((ChatChannel::Facebook, "meta-facebook")),
        "instagram" => Some((ChatChannel::Instagram, "meta-instagram")),
        _ => None,
    }
}

struct VerifiedConfig {
    revision: Uuid,
    enabled: bool,
    secret: Option<String>,
    verify_token: Option<String>,
    generation: Option<Uuid>,
    account_ids: Vec<String>,
    promotable_accounts: Vec<String>,
    missing_credentials: Vec<String>,
}

async fn read_config(
    state: &AppState,
    channel: ChatChannel,
) -> Result<Option<VerifiedConfig>, StatusCode> {
    let admin = state
        .integrations
        .as_ref()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    match channel {
        ChatChannel::Facebook => Ok(admin
            .store
            .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .map(|(rev, saved)| VerifiedConfig {
                revision: rev,
                enabled: saved.enabled,
                secret: saved.app_secret,
                verify_token: saved.verify_token,
                generation: saved.webhook_generation,
                missing_credentials: saved
                    .page_tokens
                    .iter()
                    .filter(|(_, token)| token.trim().is_empty())
                    .map(|(id, _)| id.clone())
                    .collect(),
                account_ids: saved.page_tokens.into_keys().collect(),
                promotable_accounts: Vec::new(),
            })),
        ChatChannel::Instagram => Ok(admin
            .store
            .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .map(|(rev, saved)| {
                let now = chrono::Utc::now().timestamp_millis();
                let mut accounts: Vec<String> = saved
                    .grants
                    .values()
                    .flat_map(|grant| grant.account_ids.iter().cloned())
                    .collect();
                let promotable_accounts = accounts
                    .iter()
                    .filter(|id| saved.grant(id).is_some_and(|grant| grant.usable(now)))
                    .cloned()
                    .collect();
                let legacy = saved.config_id.is_none() && accounts.is_empty();
                if legacy {
                    accounts.extend(saved.ig_user_id.iter().cloned());
                }
                let missing_credentials = accounts
                    .iter()
                    .filter(|id| {
                        if legacy {
                            saved
                                .access_token
                                .as_deref()
                                .is_none_or(|s| s.trim().is_empty())
                        } else {
                            saved
                                .grant(id)
                                .is_none_or(|g| g.access_token.trim().is_empty())
                        }
                    })
                    .cloned()
                    .collect();
                VerifiedConfig {
                    revision: rev,
                    enabled: saved.enabled,
                    secret: saved.app_secret,
                    verify_token: saved.verify_token,
                    generation: saved.webhook_generation,
                    // Webhook signatures use the app secret, not the access
                    // token. Preserve signed messages for a still-bound identity
                    // after its read/send token expires.
                    account_ids: accounts,
                    missing_credentials,
                    promotable_accounts,
                }
            })),
        _ => Ok(None),
    }
}

async fn challenge(
    State(state): State<Arc<AppState>>,
    Path(path): Path<String>,
    Query(query): Query<MetaChallengeQuery>,
) -> Response {
    let Some((channel, _)) = endpoint_channel(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let config = match read_config(&state, channel).await {
        Ok(Some(config)) => config,
        Ok(None) => return StatusCode::FORBIDDEN.into_response(),
        Err(status) => return status.into_response(),
    };
    if let Some(token) = config.verify_token.as_deref()
        && let Some(ch) = verify_meta_challenge(
            query.mode.as_deref(),
            query.verify_token.as_deref(),
            query.challenge.as_deref(),
            token,
        )
    {
        return (StatusCode::OK, ch.to_owned()).into_response();
    }
    StatusCode::FORBIDDEN.into_response()
}

async fn receive(
    State(state): State<Arc<AppState>>,
    Path(path): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let Some((channel, integration)) = endpoint_channel(&path) else {
        return StatusCode::NOT_FOUND;
    };
    let Some(admin) = state.integrations.as_ref() else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    // Webhook intake has no dependency on outbound network calls. Revision and
    // connection generation are rechecked and locked inside the receipt transaction.
    let config = match read_config(&state, channel).await {
        Ok(Some(config)) if config.enabled => config,
        Ok(_) => return StatusCode::UNAUTHORIZED,
        Err(status) => return status,
    };
    let mut signatures = headers.get_all("x-hub-signature-256").iter();
    let sig = signatures.next().and_then(|v| v.to_str().ok());
    if signatures.next().is_some()
        || !config
            .secret
            .as_deref()
            .is_some_and(|secret| verify_meta_signature(secret, sig, &body))
    {
        return StatusCode::UNAUTHORIZED;
    }
    if meta_webhook_channel(&body) != Ok(Some(channel)) {
        return StatusCode::BAD_REQUEST;
    }
    let Some(generation) = config.generation else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    let Ok(mut events) = parse_meta_webhook_events(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    events.retain(|e| {
        e.provider_account_id
            .as_ref()
            .is_some_and(|id| config.account_ids.contains(id))
    });
    if events.is_empty() {
        return StatusCode::OK;
    }
    let conn_store = ChatConnectionStore::new(admin.store.pool().clone());
    let Ok(Some(ws_id)) = conn_store.studio_workspace_id().await else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    let Ok(connections) = conn_store.list_by_workspace(ws_id).await else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    // A delivery can span several unrelated grants. Preserve ordering within
    // each account, but don't strand its neighbours behind a broken binding.
    let mut batches = BTreeMap::new();
    for event in events {
        if let Some(account) = event.provider_account_id.clone() {
            batches.entry(account).or_insert_with(Vec::new).push(event);
        }
    }
    let mut retry = false;
    let mut accepted = false;
    for (account, batch) in batches {
        let Some(conn) = connections.iter().find(|c| {
            c.provider == ChatProviderKind::Meta
                && c.channel == channel
                && c.provider_integration_ref == integration
                && c.provider_account_id == account
        }) else {
            retry = true;
            continue;
        };
        if config.missing_credentials.contains(&account) {
            retry = true;
            continue;
        }
        let eligible = match conn.authorization_state {
            AuthorizationState::Authorized => matches!(
                conn.connection_state,
                ConnectionState::Connected | ConnectionState::PendingVerification
            ),
            AuthorizationState::Expired => conn.connection_state != ConnectionState::Disabled,
            _ => false,
        };
        if !conn.enabled || !eligible {
            continue;
        }
        let may_promote =
            channel == ChatChannel::Facebook || config.promotable_accounts.contains(&account);
        if process_normalized_events(
            &state,
            integration,
            generation,
            Some(config.revision),
            may_promote,
            std::slice::from_ref(conn),
            batch,
        )
        .await
        .is_err()
        {
            retry = true;
        } else {
            accepted = true;
        }
    }
    // A retry redelivers the entire envelope. Already committed accounts
    // are idempotent under their own receipt and authorization generation.
    if retry {
        StatusCode::SERVICE_UNAVAILABLE
    } else if accepted {
        StatusCode::OK
    } else {
        StatusCode::FORBIDDEN
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn channel_specific_webhooks_cannot_share_identity() {
        assert_eq!(
            endpoint_channel("facebook"),
            Some((ChatChannel::Facebook, "meta-facebook"))
        );
        assert_eq!(
            endpoint_channel("instagram"),
            Some((ChatChannel::Instagram, "meta-instagram"))
        );
        assert_eq!(endpoint_channel("meta"), None);
    }
}
