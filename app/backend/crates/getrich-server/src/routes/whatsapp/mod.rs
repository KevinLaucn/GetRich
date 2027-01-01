//! One explicitly configured Cloud API phone. Legacy inbox providers are never modified.
pub(super) mod templates;
mod webhook;
use super::{
    account::parse_json_body,
    integration_settings::{changed, invalid, require_admin, unavailable},
    json_error, json_ok,
};
use crate::{
    chat::routing::meta_http_client,
    integration_settings::{
        IntegrationAdministration, SavedWhatsAppSettings as Settings, valid_key,
    },
    state::AppState,
};
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError as Error, ChatProviderKind,
    ConnectionState,
};
use getrich_db::{
    chat::{ChatConnectionStore, UpsertChatConnection},
    integration_settings::Provider,
};
use getrich_integrations::whatsapp::{self, Cloud};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use utoipa::ToSchema;
use uuid::Uuid;
pub(super) use webhook::router;

const PROVIDER: Provider = Provider::MetaWhatsapp;
const TAG: &str = "meta-whatsapp";
const WEBHOOK: &str = "/webhooks/meta/whatsapp";

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WhatsAppCloudConfiguration {
    revision: Option<Uuid>,
    enabled: bool,
    verified: bool,
    connected: bool,
    waba_id: String,
    phone_id: String,
    display_number: String,
    test_recipient: String,
    has_credentials: bool,
    webhook_url: String,
}
#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WhatsAppCloudUpdate {
    expected_revision: Option<Uuid>,
    enabled: bool,
    waba_id: Option<String>,
    phone_id: Option<String>,
    test_recipient: Option<String>,
    access_token: Option<String>,
    app_secret: Option<String>,
    verify_token: Option<String>,
    #[serde(default)]
    disconnect: bool,
}

async fn read(admin: &IntegrationAdministration) -> Result<(Option<Uuid>, Settings), Response> {
    Ok(admin
        .store
        .read::<Settings>(PROVIDER)
        .await
        .map_err(|_| unavailable())?
        .map(|(id, cfg)| (Some(id), cfg))
        .unwrap_or_default())
}

async fn binding(
    admin: &IntegrationAdministration,
    cfg: &Settings,
) -> Result<Option<ChannelConnection>, Response> {
    if !cfg.enabled || !cfg.verified {
        return Ok(None);
    }
    let store = ChatConnectionStore::new(admin.store.pool().clone());
    let workspace = store
        .studio_workspace_id()
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(unavailable)?;
    Ok(store
        .list_by_workspace(workspace)
        .await
        .map_err(|_| unavailable())?
        .into_iter()
        .find(|c| {
            c.enabled
                && c.provider == ChatProviderKind::Meta
                && c.channel == ChatChannel::Whatsapp
                && c.provider_integration_ref == TAG
                && c.provider_account_id == cfg.phone_id
                && c.native_account_ref.as_deref() == Some(cfg.phone_id.as_str())
                && c.authorization_state == AuthorizationState::Authorized
        }))
}

async fn summary(
    admin: &IntegrationAdministration,
    origin: &str,
    revision: Option<Uuid>,
    cfg: Settings,
) -> Result<Response, Response> {
    let connection = binding(admin, &cfg).await?;
    let verified = cfg.verified && (!cfg.enabled || connection.is_some());
    let connected = connection.is_some_and(|c| c.connection_state == ConnectionState::Connected);
    Ok(json_ok(
        StatusCode::OK,
        &WhatsAppCloudConfiguration {
            revision,
            enabled: cfg.enabled,
            verified,
            connected,
            waba_id: cfg.waba_id,
            phone_id: cfg.phone_id,
            display_number: cfg.display_number,
            test_recipient: cfg.test_recipient,
            has_credentials: !cfg.access_token.is_empty()
                && !cfg.app_secret.is_empty()
                && !cfg.verify_token.is_empty(),
            webhook_url: format!("{origin}{WEBHOOK}"),
        },
    ))
}

fn problem(e: Error) -> Response {
    let reason = match e {
        Error::Unauthorized => "whatsapp_token_invalid",
        Error::PermissionDenied => "whatsapp_permission_denied",
        Error::RateLimited => "whatsapp_rate_limited",
        Error::InvalidTarget => "whatsapp_invalid_target",
        Error::UncertainDelivery => "whatsapp_unconfirmed",
        Error::Refused {
            detail: Some(reason),
            ..
        } => match reason.as_str() {
            "whatsapp_recipient_not_allowed" => "whatsapp_recipient_not_allowed",
            "whatsapp_template_parameters" => "whatsapp_template_parameters",
            "whatsapp_template_changed" => "whatsapp_template_changed",
            _ => "whatsapp_refused",
        },
        Error::Refused { .. } | Error::TerminalRefused => "whatsapp_refused",
        Error::Conflict("integration_changed") => return changed(),
        Error::Conflict("whatsapp_phone_missing") => {
            return json_error(StatusCode::CONFLICT, "whatsapp_phone_missing");
        }
        Error::Conflict("chat_intent_resolution_unavailable") => {
            return json_error(StatusCode::CONFLICT, "whatsapp_resolution_unavailable");
        }
        Error::Conflict(_) => return json_error(StatusCode::CONFLICT, "whatsapp_request_conflict"),
        _ => "whatsapp_unavailable",
    };
    json_error(StatusCode::BAD_GATEWAY, reason)
}

#[utoipa::path(get,path="/api/account/integrations/meta/whatsapp/configuration",operation_id="getMetaWhatsappConfig",tag="integrations",responses((status=200,body=WhatsAppCloudConfiguration)))]
pub async fn configuration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, Response> {
    let (admin, origin) = require_admin(&state, &headers, "GET", &uri).await?;
    let (revision, cfg) = read(admin).await?;
    summary(admin, &origin, revision, cfg).await
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WhatsAppVerifyRequest {
    expected_revision: Uuid,
}

// Only an explicit administrator refresh probes Graph. Opening settings (or a
// background query refresh) must not spend a check or change connection state.
#[utoipa::path(post,path="/api/account/integrations/meta/whatsapp/verify",operation_id="verifyMetaWhatsappConfig",request_body=WhatsAppVerifyRequest,tag="integrations",responses((status=200,body=WhatsAppCloudConfiguration)))]
pub async fn verify(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Response, Response> {
    let (admin, origin) = require_admin(&state, &headers, "POST", &uri).await?;
    let req: WhatsAppVerifyRequest =
        parse_json_body(&headers, &body, 1024).map_err(|_| invalid())?;
    let revision = req.expected_revision;
    let (mut cfg, conn) = templates::active(admin, revision).await?;
    let http = meta_http_client().map_err(|_| unavailable())?;
    let result = Cloud::new(&http, &cfg.access_token)
        .verify_number(&cfg.waba_id, &cfg.phone_id)
        .await;
    cfg.display_number = templates::graph_result(&state, &conn, revision, result).await?;
    if read(admin).await?.0 != Some(revision) {
        return Err(changed());
    }
    summary(admin, &origin, Some(revision), cfg).await
}

fn apply(current: &Settings, req: WhatsAppCloudUpdate) -> Result<Settings, ()> {
    if req.disconnect {
        return Ok(Settings {
            webhook_generation: Uuid::new_v4(),
            ..Default::default()
        });
    }
    let mut next = current.clone();
    if let Some(waba) = req.waba_id {
        next.waba_id = waba.trim().to_owned()
    }
    if let Some(phone) = req.phone_id {
        next.phone_id = phone.trim().to_owned()
    }
    if let Some(number) = req.test_recipient {
        next.test_recipient = number.trim().trim_start_matches('+').to_owned()
    }
    if !whatsapp::valid_id(&next.phone_id)
        || !whatsapp::valid_id(&next.waba_id)
        || (!next.test_recipient.is_empty()
            && (!whatsapp::valid_id(&next.test_recipient)
                || !whatsapp::valid_recipient(&next.test_recipient)))
    {
        return Err(());
    }
    if (next.waba_id != current.waba_id || next.phone_id != current.phone_id)
        && !current.phone_id.is_empty()
    {
        // Replacing an asset requires an explicit disconnect and fresh credentials.
        return Err(());
    }
    for (dst, src) in [
        (&mut next.app_secret, req.app_secret),
        (&mut next.access_token, req.access_token),
        (&mut next.verify_token, req.verify_token),
    ] {
        if let Some(value) = src.filter(|s| !s.trim().is_empty()) {
            *dst = value.trim().to_owned()
        }
        if !valid_key(dst) {
            return Err(());
        }
    }
    next.enabled = req.enabled;
    if next.access_token != current.access_token || next.app_secret != current.app_secret {
        next.webhook_generation = Uuid::new_v4();
        next.verified = false;
        next.display_number.clear();
    }
    Ok(next)
}

async fn persist(
    admin: &IntegrationAdministration,
    revision: Option<Uuid>,
    previous: &Settings,
    next: &Settings,
) -> Result<Uuid, Response> {
    let workspace = ChatConnectionStore::new(admin.store.pool().clone())
        .studio_workspace_id()
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(unavailable)?;
    let mut tx = admin
        .store
        .pool()
        .begin()
        .await
        .map_err(|_| unavailable())?;
    let rev = admin
        .store
        .write_within_tx(&mut tx, PROVIDER, revision, next)
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(changed)?;
    let rotated = next.webhook_generation != previous.webhook_generation;
    if rotated {
        ChatConnectionStore::rotate_auth_generation_within_tx(&mut tx, workspace, TAG)
            .await
            .map_err(|_| unavailable())?;
    }
    if next.enabled && (rotated || !previous.enabled) {
        ChatConnectionStore::upsert_within_tx(
            &mut tx,
            &UpsertChatConnection {
                workspace_id: workspace,
                account_subject: None,
                channel: ChatChannel::Whatsapp,
                provider: ChatProviderKind::Meta,
                provider_integration_ref: TAG,
                provider_account_id: &next.phone_id,
                native_account_ref: Some(&next.phone_id),
                display_name: &next.display_number,
                avatar_url: None,
                enabled: true,
                authorization_state: AuthorizationState::Authorized,
                connection_state: ConnectionState::PendingVerification,
            },
        )
        .await
        .map_err(|_| unavailable())?;
        ChatConnectionStore::disable_missing_within_tx(
            &mut tx,
            workspace,
            TAG,
            std::slice::from_ref(&next.phone_id),
        )
        .await
        .map_err(|_| unavailable())?;
    } else if !next.enabled {
        ChatConnectionStore::disable_missing_within_tx(&mut tx, workspace, TAG, &[])
            .await
            .map_err(|_| unavailable())?;
    }
    tx.commit().await.map_err(|_| unavailable())?;
    Ok(rev)
}

#[utoipa::path(put,path="/api/account/integrations/meta/whatsapp/configuration",operation_id="putMetaWhatsappConfig",request_body=WhatsAppCloudUpdate,tag="integrations",responses((status=200,body=WhatsAppCloudConfiguration)))]
pub async fn configure(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Response, Response> {
    let (admin, origin) = require_admin(&state, &headers, "PUT", &uri).await?;
    let req: WhatsAppCloudUpdate =
        parse_json_body(&headers, &body, 16384).map_err(|_| invalid())?;
    let (revision, current) = read(admin).await?;
    if revision != req.expected_revision {
        return Err(changed());
    }
    let mut next = apply(&current, req).map_err(|_| invalid())?;
    if next.enabled && current.enabled && binding(admin, &current).await?.is_none() {
        next.verified = false;
        next.webhook_generation = Uuid::new_v4();
    }
    if next.enabled && (!next.verified || !current.enabled) {
        let client = meta_http_client().map_err(|_| unavailable())?;
        next.display_number = Cloud::new(&client, &next.access_token)
            .verify_number(&next.waba_id, &next.phone_id)
            .await
            .map_err(problem)?;
        next.verified = true;
    }
    let _guard = admin.meta_write.lock().await;
    let revision = persist(admin, revision, &current, &next).await?;
    summary(admin, &origin, Some(revision), next).await
}
