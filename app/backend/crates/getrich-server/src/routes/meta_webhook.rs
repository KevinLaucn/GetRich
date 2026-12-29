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
    if events.iter().any(|event| {
        event
            .provider_account_id
            .as_ref()
            .is_some_and(|id| config.missing_credentials.contains(id))
    }) {
        // A configured account with a missing credential is inconsistent; do
        // not acknowledge and silently discard its legitimate signed events.
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    let conn_store = ChatConnectionStore::new(admin.store.pool().clone());
    let Ok(Some(ws_id)) = conn_store.studio_workspace_id().await else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    let Ok(mut connections) = conn_store.list_by_workspace(ws_id).await else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    // A configured identity missing its connection is a transient consistency
    // problem. Let the provider retry instead of acknowledging an unrecorded event.
    if events.iter().any(|event| {
        !connections.iter().any(|c| {
            c.provider == ChatProviderKind::Meta
                && c.channel == channel
                && c.provider_integration_ref == integration
                && event.provider_account_id.as_deref() == Some(c.provider_account_id.as_str())
        })
    }) {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    connections.retain(|c| {
        c.provider == ChatProviderKind::Meta
            && c.channel == channel
            && c.provider_integration_ref == integration
            && c.enabled
            && ((c.authorization_state == AuthorizationState::Authorized
                && matches!(
                    c.connection_state,
                    ConnectionState::Connected | ConnectionState::PendingVerification
                ))
                || (c.authorization_state == AuthorizationState::Expired
                    && c.connection_state != ConnectionState::Disabled))
            && config.account_ids.contains(&c.provider_account_id)
    });
    events.retain(|event| {
        connections
            .iter()
            .any(|c| event.provider_account_id.as_deref() == Some(c.provider_account_id.as_str()))
    });
    if events.is_empty() {
        // Explicitly revoked or disabled local bindings are never eligible.
        return StatusCode::FORBIDDEN;
    }
    // Mixed batches can contain both active and expired grants.
    let (promote, retain): (Vec<_>, Vec<_>) = events.into_iter().partition(|event| {
        channel == ChatChannel::Facebook
            || event
                .provider_account_id
                .as_ref()
                .is_some_and(|id| config.promotable_accounts.contains(id))
    });
    for (may_promote, batch) in [(true, promote), (false, retain)] {
        if !batch.is_empty()
            && process_normalized_events(
                &state,
                integration,
                generation,
                Some(config.revision),
                may_promote,
                &connections,
                batch,
            )
            .await
            .is_err()
        {
            return StatusCode::SERVICE_UNAVAILABLE;
        }
    }
    StatusCode::OK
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
