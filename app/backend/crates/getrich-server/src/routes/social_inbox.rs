use super::account::parse_json_body;
use super::integration_settings::{changed, invalid, require_admin, unavailable};
use super::{json_error, json_ok};
use crate::{
    integration_settings::{IntegrationAdministration, SavedZernioSettings},
    state::AppState,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::contracts::{
    ApiErrorResponse, SocialInboxAccount, SocialInboxConfiguration, SocialInboxConfigurationUpdate,
    SocialInboxList, SocialInboxMessageQuery, SocialInboxMessages, SocialInboxReplyRequest,
    SocialInboxReplyResponse, SocialInboxWebhookStatus,
};
use getrich_db::integration_settings::Provider;
use getrich_integrations::zernio::{
    ZernioClient, ZernioReadError, ZernioSendError, valid_zernio_id,
};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::Arc, time::Duration};
use uuid::Uuid;

const MAX_ACCOUNTS: usize = 8;

fn upstream_problem(error: ZernioReadError) -> Response {
    let (status, code) = match error {
        ZernioReadError::Http(404) => (StatusCode::NOT_FOUND, "inbox_conversation_unavailable"),
        ZernioReadError::Http(401..=403) => (StatusCode::BAD_GATEWAY, "inbox_access_unavailable"),
        ZernioReadError::Http(429) => (StatusCode::SERVICE_UNAVAILABLE, "provider_limit"),
        _ => (StatusCode::BAD_GATEWAY, "provider_unavailable"),
    };
    json_error(status, code)
}

fn not_found() -> Response {
    json_error(StatusCode::NOT_FOUND, "inbox_conversation_unavailable")
}

async fn stored(
    admin: &IntegrationAdministration,
) -> Result<Option<(Uuid, SavedZernioSettings)>, Response> {
    admin
        .store
        .read(Provider::Zernio)
        .await
        .map_err(|_| unavailable())
}

async fn revision_matches(
    admin: &IntegrationAdministration,
    revision: Uuid,
) -> Result<(), Response> {
    if stored(admin)
        .await?
        .is_some_and(|(current, _)| current == revision)
    {
        Ok(())
    } else {
        Err(changed())
    }
}

fn configuration(
    revision: Option<Uuid>,
    accounts: Vec<SocialInboxAccount>,
    selected: &[SocialInboxAccount],
    accounts_unavailable: bool,
) -> SocialInboxConfiguration {
    SocialInboxConfiguration {
        configured: revision.is_some(),
        accounts_unavailable,
        revision: revision.map(|rev| rev.to_string()),
        accounts,
        selected_account_ids: selected.iter().map(|account| account.id.clone()).collect(),
    }
}

#[utoipa::path(get, path = "/api/account/chat/inbox/configuration", operation_id = "socialInboxConfigurationRead",
    responses((status = 200, description = "Available social accounts and explicit binding", body = SocialInboxConfiguration),
              (status = 403, description = "Administrator required", body = ApiErrorResponse),
              (status = 502, description = "Provider unavailable", body = ApiErrorResponse)))]
pub async fn get_configuration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    social_api(async {
        let (admin, _) = require_admin(&state, &headers, "GET", &uri).await?;
        let Some((revision, saved)) = stored(admin).await? else {
            return Ok(json_ok(
                StatusCode::OK,
                &configuration(None, vec![], &[], false),
            ));
        };
        let client = ZernioClient::with_client(
            state.http_client.clone(),
            &saved.api_key,
            admin.zernio_origin_override.as_deref(),
        );
        let accounts = client.inbox_accounts().await;
        revision_matches(admin, revision).await?;
        Ok(json_ok(
            StatusCode::OK,
            &configuration(
                Some(revision),
                accounts.as_ref().cloned().unwrap_or_default(),
                &saved.inbox_accounts,
                accounts.is_err(),
            ),
        ))
    })
    .await
}

#[utoipa::path(put, path = "/api/account/chat/inbox/configuration", operation_id = "socialInboxConfigurationUpdate",
    request_body = SocialInboxConfigurationUpdate,
    responses((status = 200, description = "Saved explicit account binding", body = SocialInboxConfiguration),
              (status = 400, description = "Invalid account selection", body = ApiErrorResponse),
              (status = 409, description = "Configuration changed", body = ApiErrorResponse),
              (status = 422, description = "Account no longer available", body = ApiErrorResponse)))]
pub async fn put_configuration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    social_api(async {
        let (admin, _) = require_admin(&state, &headers, "PUT", &uri).await?;
        let _guard = admin.zernio_write.lock().await;
        let req = parse_json_body::<SocialInboxConfigurationUpdate>(&headers, &body, 4096)
            .map_err(|_| invalid())?;
        let selected: HashSet<&str> = req.account_ids.iter().map(String::as_str).collect();
        if selected.len() != req.account_ids.len()
            || selected.len() > MAX_ACCOUNTS
            || selected.iter().any(|id| !valid_zernio_id(id))
        {
            return Err(invalid());
        }
        let Some((revision, mut saved)) = stored(admin).await? else {
            return Err(changed());
        };
        if Uuid::parse_str(&req.revision).ok() != Some(revision) {
            return Err(changed());
        }
        if selected.is_empty() {
            // Disconnect even if Zernio is offline or the key has expired.
            saved.inbox_accounts.clear();
            let revision = admin
                .store
                .write(Provider::Zernio, Some(revision), &saved)
                .await
                .map_err(|_| unavailable())?
                .ok_or_else(changed)?;
            return Ok(json_ok(
                StatusCode::OK,
                &configuration(Some(revision), vec![], &[], false),
            ));
        }
        let client = ZernioClient::with_client(
            state.http_client.clone(),
            &saved.api_key,
            admin.zernio_origin_override.as_deref(),
        );
        let available = client.inbox_accounts().await.map_err(upstream_problem)?;
        saved.inbox_accounts = available
            .iter()
            .filter(|account| selected.contains(account.id.as_str()))
            .cloned()
            .collect();
        if saved.inbox_accounts.len() != selected.len() {
            return Err(json_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "inbox_account_unavailable",
            ));
        }
        let revision = admin
            .store
            .write(Provider::Zernio, Some(revision), &saved)
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(changed)?;
        Ok(json_ok(
            StatusCode::OK,
            &configuration(Some(revision), available, &saved.inbox_accounts, false),
        ))
    })
    .await
}

#[utoipa::path(get, path = "/api/account/chat/inbox", operation_id = "socialInboxRead",
    responses((status = 200, description = "Latest conversations for bound accounts", body = SocialInboxList),
              (status = 403, description = "Administrator required", body = ApiErrorResponse)))]
pub async fn get_inbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    social_api(async {
        let (admin, _) = require_admin(&state, &headers, "GET", &uri).await?;
        let mut inbox = SocialInboxList {
            accounts: vec![],
            conversations: vec![],
            failed_account_ids: vec![],
            truncated: false,
            webhook_change_token: None,
        };
        if let Some((revision, saved)) = stored(admin).await? {
            if let Some(generation) = saved
                .webhook_generation
                .filter(|_| saved.webhook_secret.is_some())
            {
                let ids: Vec<_> = saved
                    .inbox_accounts
                    .iter()
                    .map(|account| account.id.clone())
                    .collect();
                let (count, _, _) = admin
                    .store
                    .social_inbox_receipts(generation, &ids)
                    .await
                    .map_err(|_| unavailable())?;
                inbox.webhook_change_token = Some(format!("{revision}:{count}"));
            }
            inbox.accounts = saved.inbox_accounts;
            if saved.enabled && !inbox.accounts.is_empty() {
                let client = ZernioClient::with_client(
                    state.http_client.clone(),
                    &saved.api_key,
                    admin.zernio_origin_override.as_deref(),
                );
                // Both folders are independent, so an unavailable account cannot hide the others.
                let results =
                    futures::future::join_all(inbox.accounts.iter().map(|account| async {
                        let (active, archived) = tokio::join!(
                            client.inbox_conversations(account, false),
                            client.inbox_conversations(account, true),
                        );
                        (account.id.clone(), active, archived)
                    }))
                    .await;
                for (account, active, archived) in results {
                    if active.is_err() || archived.is_err() {
                        inbox.failed_account_ids.push(account);
                    }
                    for (items, more) in [active, archived].into_iter().flatten() {
                        inbox.truncated |= more;
                        inbox.conversations.extend(items);
                    }
                }
                revision_matches(admin, revision).await?;
                inbox
                    .conversations
                    .sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
                let mut seen = HashSet::new();
                inbox
                    .conversations
                    .retain(|item| seen.insert((item.account_id.clone(), item.id.clone())));
            }
        }
        Ok(json_ok(StatusCode::OK, &inbox))
    })
    .await
}

#[utoipa::path(post, path = "/api/account/chat/inbox/messages", operation_id = "socialInboxMessagesRead",
    request_body = SocialInboxMessageQuery,
    responses((status = 200, description = "Read-only messages for an explicitly bound account", body = SocialInboxMessages),
              (status = 403, description = "Administrator required", body = ApiErrorResponse),
              (status = 404, description = "Conversation or account unavailable", body = ApiErrorResponse)))]
pub async fn post_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    social_api(async {
        let (admin, _) = require_admin(&state, &headers, "POST", &uri).await?;
        let req = parse_json_body::<SocialInboxMessageQuery>(&headers, &body, 4096)
            .map_err(|_| invalid())?;
        if !valid_zernio_id(&req.account_id)
            || !valid_zernio_id(&req.conversation_id)
            || req
                .cursor
                .as_ref()
                .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 2048)
        {
            return Err(invalid());
        }
        let Some((revision, saved)) = stored(admin).await? else {
            return Err(not_found());
        };
        if !saved.enabled {
            return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
        }
        let account = saved
            .inbox_accounts
            .iter()
            .find(|account| account.id == req.account_id)
            .ok_or_else(not_found)?;
        let client = ZernioClient::with_client(
            state.http_client.clone(),
            &saved.api_key,
            admin.zernio_origin_override.as_deref(),
        );
        let data = client
            .inbox_messages(account, &req.conversation_id, req.cursor.as_deref())
            .await
            .map_err(upstream_problem)?;
        revision_matches(admin, revision).await?;
        Ok(json_ok(StatusCode::OK, &data))
    })
    .await
}

async fn social_api(work: impl Future<Output = Result<Response, Response>>) -> Response {
    match tokio::time::timeout(Duration::from_secs(15), work).await {
        Ok(Ok(response) | Err(response)) => response,
        Err(_) => upstream_problem(ZernioReadError::Unavailable),
    }
}

#[utoipa::path(post, path = "/api/account/chat/inbox/reply", operation_id = "socialInboxReply",
    request_body = SocialInboxReplyRequest,
    responses((status = 200, description = "Accepted text reply", body = SocialInboxReplyResponse),
              (status = 403, description = "Administrator required", body = ApiErrorResponse),
              (status = 404, description = "Conversation not in the bound account", body = ApiErrorResponse),
              (status = 422, description = "Reply refused", body = ApiErrorResponse),
              (status = 502, description = "Send not confirmed", body = ApiErrorResponse)))]
pub async fn post_reply(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    match tokio::time::timeout(Duration::from_secs(25), async {
        let (admin, _) = require_admin(&state, &headers, "POST", &uri).await?;
        let req = parse_json_body::<SocialInboxReplyRequest>(&headers, &body, 24 * 1024)
            .map_err(|_| invalid())?;
        let text = req.text.trim();
        let Ok(request_id) = Uuid::parse_str(&req.idempotency_key) else {
            return Err(invalid());
        };
        if request_id.get_version_num() != 4
            || text.is_empty()
            || text.chars().count() > 4000
            || text
                .chars()
                .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
            || !valid_zernio_id(&req.account_id)
            || !valid_zernio_id(&req.conversation_id)
        {
            return Err(invalid());
        }
        // Serialize with account rebinding and key rotation for this app process.
        let _guard = admin.zernio_write.lock().await;
        let Some((_, saved)) = stored(admin).await? else {
            return Err(not_found());
        };
        if !saved.enabled {
            return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
        }
        let account = saved
            .inbox_accounts
            .iter()
            .find(|account| account.id == req.account_id)
            .ok_or_else(not_found)?;
        let client = ZernioClient::with_client(
            state.http_client.clone(),
            &saved.api_key,
            admin.zernio_origin_override.as_deref(),
        );
        client
            .verify_reply_target(account, &req.conversation_id)
            .await
            .map_err(upstream_problem)?;
        let key = hex::encode(Sha256::digest(format!(
            "getrich-social-reply:{}:{}:{request_id}",
            account.id, req.conversation_id
        )));
        match client
            .send_text_reply(account, &req.conversation_id, text, &key)
            .await
        {
            Ok(reply) => Ok(json_ok(StatusCode::OK, &reply)),
            Err(ZernioSendError::WindowClosed) => Err(json_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "inbox_reply_window_closed",
            )),
            Err(ZernioSendError::NotSent(status @ (401..=403 | 429))) => {
                Err(upstream_problem(ZernioReadError::Http(status)))
            }
            Err(ZernioSendError::NotSent(409)) => {
                Err(json_error(StatusCode::CONFLICT, "inbox_reply_conflict"))
            }
            Err(ZernioSendError::NotSent(_)) => Err(json_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "inbox_reply_refused",
            )),
            Err(ZernioSendError::Uncertain) => Err(reply_uncertain()),
        }
    })
    .await
    {
        Ok(Ok(response) | Err(response)) => response,
        Err(_) => reply_uncertain(),
    }
}

fn reply_uncertain() -> Response {
    json_error(StatusCode::BAD_GATEWAY, "inbox_reply_unconfirmed")
}

#[utoipa::path(get, path = "/api/account/chat/inbox/webhook-status", operation_id = "socialInboxWebhookStatusRead",
    responses((status = 200, description = "Signed delivery status and inbox revision", body = SocialInboxWebhookStatus),
              (status = 403, description = "Administrator required", body = ApiErrorResponse)))]
pub async fn get_webhook_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    social_api(async {
        let (admin, _) = require_admin(&state, &headers, "GET", &uri).await?;
        let mut state = SocialInboxWebhookStatus {
            configured: false,
            change_token: "none".to_owned(),
            last_event_at: None,
            last_test_at: None,
        };
        if let Some((revision, saved)) = stored(admin).await? {
            state.change_token = revision.to_string();
            if let Some(generation) = saved
                .webhook_generation
                .filter(|_| saved.webhook_secret.is_some())
            {
                let account_ids: Vec<_> =
                    saved.inbox_accounts.iter().map(|a| a.id.clone()).collect();
                let (count, latest, test) = admin
                    .store
                    .social_inbox_receipts(generation, &account_ids)
                    .await
                    .map_err(|_| unavailable())?;
                state.configured = true;
                state.change_token = format!("{revision}:{count}");
                state.last_event_at = latest;
                state.last_test_at = test;
            }
            revision_matches(admin, revision).await?;
        }
        Ok(json_ok(StatusCode::OK, &state))
    })
    .await
}
