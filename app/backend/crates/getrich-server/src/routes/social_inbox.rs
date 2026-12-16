use super::account::parse_json_body;
use super::integration_settings::{changed, invalid, require_admin, unavailable};
use super::{json_error, json_ok};
use crate::{
    integration_settings::{
        IntegrationAdministration, SavedSocialChannelSettings, SavedZernioSettings,
    },
    state::AppState,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_core::contracts::{
    ApiErrorResponse, SocialInboxAccount, SocialInboxChannel, SocialInboxChannelState,
    SocialInboxChannelUpdateRequest, SocialInboxConfiguration, SocialInboxConfigurationUpdate,
    SocialInboxConversation, SocialInboxList, SocialInboxMessageQuery, SocialInboxMessages,
    SocialInboxPageQuery, SocialInboxReplyRequest, SocialInboxReplyResponse,
    SocialInboxWebhookStatus,
};
use getrich_db::integration_settings::Provider;
use getrich_integrations::zernio::{
    ZernioClient, ZernioReadError, ZernioSendError, valid_zernio_id,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
    time::Duration,
};
use uuid::Uuid;

const MAX_ACCOUNTS: usize = 8;
const INBOX_PAGE_LIMIT: usize = 50;
const MAX_CURSOR_BYTES: usize = 65_536;

#[derive(serde::Serialize, serde::Deserialize)]
struct CompositeInboxCursor {
    cursors: BTreeMap<String, Option<String>>,
    #[serde(default)]
    overflow: Vec<SocialInboxConversation>,
}

fn stream_key(account_id: &str, archived: bool) -> String {
    format!("{account_id}:{}", if archived { "1" } else { "0" })
}

fn encode_cursor(cursor: &CompositeInboxCursor) -> Option<String> {
    let raw = serde_json::to_vec(cursor).ok()?;
    let encoded = URL_SAFE_NO_PAD.encode(raw);
    (encoded.len() <= MAX_CURSOR_BYTES).then_some(encoded)
}

fn decode_cursor(raw: &str) -> Result<CompositeInboxCursor, Response> {
    if raw.is_empty() || raw.len() > MAX_CURSOR_BYTES {
        return Err(invalid());
    }
    let bytes = URL_SAFE_NO_PAD.decode(raw).map_err(|_| invalid())?;
    let parsed: CompositeInboxCursor = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if parsed.overflow.len() > 500 || parsed.cursors.len() > MAX_ACCOUNTS * 2 {
        return Err(invalid());
    }
    Ok(parsed)
}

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

fn default_channel_states() -> Vec<SocialInboxChannelState> {
    SocialInboxChannel::ALL
        .into_iter()
        .map(|channel| SocialInboxChannelState {
            channel,
            configured_enabled: false,
            effective_enabled: false,
            selected_account_count: 0,
        })
        .collect()
}

fn configuration(
    revision: Option<Uuid>,
    saved: Option<&SavedZernioSettings>,
    accounts: Vec<SocialInboxAccount>,
    accounts_unavailable: bool,
) -> SocialInboxConfiguration {
    SocialInboxConfiguration {
        configured: revision.is_some(),
        service_enabled: saved.is_some_and(|cfg| cfg.enabled),
        accounts_unavailable,
        revision: revision.map(|rev| rev.to_string()),
        accounts,
        selected_account_ids: saved
            .map(|cfg| {
                cfg.inbox_accounts
                    .iter()
                    .map(|account| account.id.clone())
                    .collect()
            })
            .unwrap_or_default(),
        channel_settings: saved
            .map(SavedZernioSettings::channel_states)
            .unwrap_or_else(default_channel_states),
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
                &configuration(None, None, vec![], false),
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
                Some(&saved),
                accounts.as_ref().cloned().unwrap_or_default(),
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
                &configuration(Some(revision), Some(&saved), vec![], false),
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
            &configuration(Some(revision), Some(&saved), available, false),
        ))
    })
    .await
}

#[utoipa::path(patch, path = "/api/account/chat/inbox/configuration/channel", operation_id = "socialInboxChannelUpdate",
    request_body = SocialInboxChannelUpdateRequest,
    responses((status = 200, description = "Updated channel state or channel account binding", body = SocialInboxConfiguration),
              (status = 400, description = "Invalid channel payload or account limit exceeded", body = ApiErrorResponse),
              (status = 403, description = "Administrator required", body = ApiErrorResponse),
              (status = 409, description = "Configuration changed", body = ApiErrorResponse),
              (status = 422, description = "Account unavailable or belongs to another channel", body = ApiErrorResponse)))]
pub async fn patch_channel_configuration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    social_api(async {
        let (admin, _) = require_admin(&state, &headers, "PATCH", &uri).await?;
        let _guard = admin.zernio_write.lock().await;
        let req = parse_json_body::<SocialInboxChannelUpdateRequest>(&headers, &body, 4096)
            .map_err(|_| invalid())?;
        if req.enabled.is_none() && req.account_ids.is_none() {
            return Err(invalid());
        }
        let Some((revision, mut saved)) = stored(admin).await? else {
            return Err(changed());
        };
        if Uuid::parse_str(&req.revision).ok() != Some(revision) {
            return Err(changed());
        }

        let mut available_accounts = Vec::new();
        if let Some(account_ids) = req.account_ids {
            let selected: HashSet<&str> = account_ids.iter().map(String::as_str).collect();
            if selected.len() != account_ids.len() || selected.iter().any(|id| !valid_zernio_id(id))
            {
                return Err(invalid());
            }
            let mut other_accounts: Vec<SocialInboxAccount> = saved
                .inbox_accounts
                .iter()
                .filter(|account| account.channel != req.channel)
                .cloned()
                .collect();
            if other_accounts.len() + selected.len() > MAX_ACCOUNTS {
                return Err(json_error(
                    StatusCode::BAD_REQUEST,
                    "inbox_account_limit_exceeded",
                ));
            }
            if selected.is_empty() {
                saved.inbox_accounts = other_accounts;
            } else {
                let client = ZernioClient::with_client(
                    state.http_client.clone(),
                    &saved.api_key,
                    admin.zernio_origin_override.as_deref(),
                );
                let available = client.inbox_accounts().await.map_err(upstream_problem)?;
                let channel_accounts: Vec<SocialInboxAccount> = available
                    .iter()
                    .filter(|account| {
                        account.channel == req.channel && selected.contains(account.id.as_str())
                    })
                    .cloned()
                    .collect();
                if channel_accounts.len() != selected.len() {
                    return Err(json_error(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "inbox_account_unavailable",
                    ));
                }
                other_accounts.extend(channel_accounts);
                saved.inbox_accounts = other_accounts;
                available_accounts = available;
            }
        }

        if let Some(enabled) = req.enabled {
            saved
                .channel_settings
                .insert(req.channel, SavedSocialChannelSettings { enabled });
        }

        let revision = admin
            .store
            .write(Provider::Zernio, Some(revision), &saved)
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(changed)?;
        Ok(json_ok(
            StatusCode::OK,
            &configuration(Some(revision), Some(&saved), available_accounts, false),
        ))
    })
    .await
}

async fn load_social_inbox_page(
    state: &AppState,
    admin: &IntegrationAdministration,
    req: SocialInboxPageQuery,
) -> Result<SocialInboxList, Response> {
    let mut inbox = SocialInboxList {
        accounts: vec![],
        conversations: vec![],
        failed_account_ids: vec![],
        truncated: false,
        webhook_change_token: None,
        next_cursor: None,
    };
    let incoming_cursor = req.cursor.as_deref().map(decode_cursor).transpose()?;
    if let Some((revision, saved)) = stored(admin).await? {
        let active_accounts = saved.active_inbox_accounts();
        let active_ids: HashSet<String> =
            active_accounts.iter().map(|acc| acc.id.clone()).collect();
        if let Some(generation) = saved
            .webhook_generation
            .filter(|_| saved.webhook_secret.is_some())
        {
            let ids: Vec<_> = active_accounts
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
        inbox.accounts = active_accounts;
        if saved.enabled && !inbox.accounts.is_empty() {
            let client = ZernioClient::with_client(
                state.http_client.clone(),
                &saved.api_key,
                admin.zernio_origin_override.as_deref(),
            );
            let target_accounts: Vec<_> = inbox
                .accounts
                .iter()
                .filter(|acc| {
                    req.account_id
                        .as_deref()
                        .is_none_or(|wanted| acc.id == wanted)
                })
                .cloned()
                .collect();
            let archived_modes: Vec<bool> = match req.archived {
                Some(v) => vec![v],
                None => vec![false, true],
            };

            let mut next_cursors = BTreeMap::new();
            let mut combined: Vec<_> = incoming_cursor
                .as_ref()
                .map(|c| {
                    c.overflow
                        .iter()
                        .filter(|item| {
                            active_ids.contains(&item.account_id)
                                && req
                                    .account_id
                                    .as_deref()
                                    .is_none_or(|wanted| item.account_id == wanted)
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();

            let mut tasks = Vec::new();
            for account in &target_accounts {
                for &archived in &archived_modes {
                    let key = stream_key(&account.id, archived);
                    let upstream_cursor = match incoming_cursor {
                        Some(ref cur) => match cur.cursors.get(&key) {
                            Some(Some(c)) => Some(c.clone()),
                            _ => continue,
                        },
                        None => None,
                    };
                    tasks.push((account.clone(), archived, key, upstream_cursor));
                }
            }

            let client_ref = &client;
            let results = futures::future::join_all(tasks.into_iter().map(
                |(account, archived, key, upstream_cursor)| async move {
                    let res = client_ref
                        .inbox_conversations(&account, archived, upstream_cursor.as_deref())
                        .await;
                    (account.id, key, res)
                },
            ))
            .await;

            let mut failed_set = HashSet::new();
            for (account_id, key, res) in results {
                match res {
                    Ok((items, next_upstream)) => {
                        combined.extend(items);
                        if next_upstream.is_some() {
                            next_cursors.insert(key, next_upstream);
                        }
                    }
                    Err(_) => {
                        failed_set.insert(account_id);
                    }
                }
            }
            inbox.failed_account_ids = failed_set.into_iter().collect();
            revision_matches(admin, revision).await?;

            combined.sort_by(|a, b| {
                b.updated_at
                    .cmp(&a.updated_at)
                    .then_with(|| a.account_id.cmp(&b.account_id))
                    .then_with(|| a.id.cmp(&b.id))
            });
            let mut seen = HashSet::new();
            combined.retain(|item| seen.insert((item.account_id.clone(), item.id.clone())));

            let overflow = if combined.len() > INBOX_PAGE_LIMIT {
                combined.split_off(INBOX_PAGE_LIMIT)
            } else {
                Vec::new()
            };
            inbox.conversations = combined;
            if !next_cursors.is_empty() || !overflow.is_empty() {
                let next = CompositeInboxCursor {
                    cursors: next_cursors,
                    overflow,
                };
                if let Some(encoded) = encode_cursor(&next) {
                    inbox.next_cursor = Some(encoded);
                    inbox.truncated = true;
                } else {
                    inbox.truncated = true;
                }
            }
        }
    }
    Ok(inbox)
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
        let inbox = load_social_inbox_page(
            &state,
            admin,
            SocialInboxPageQuery {
                cursor: None,
                archived: None,
                account_id: None,
            },
        )
        .await?;
        Ok(json_ok(StatusCode::OK, &inbox))
    })
    .await
}

#[utoipa::path(post, path = "/api/account/chat/inbox/page", operation_id = "socialInboxPageRead",
    request_body = SocialInboxPageQuery,
    responses((status = 200, description = "Paginated conversations across bound accounts", body = SocialInboxList),
              (status = 400, description = "Invalid cursor or query", body = ApiErrorResponse),
              (status = 403, description = "Administrator required", body = ApiErrorResponse)))]
pub async fn post_inbox_page(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    social_api(async {
        let (admin, _) = require_admin(&state, &headers, "POST", &uri).await?;
        let req: SocialInboxPageQuery =
            parse_json_body(&headers, &body, MAX_CURSOR_BYTES + 1024).map_err(|_| invalid())?;
        let inbox = load_social_inbox_page(&state, admin, req).await?;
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
        let account = saved
            .inbox_accounts
            .iter()
            .find(|account| account.id == req.account_id)
            .ok_or_else(not_found)?;
        if !saved.effective_channel_enabled(account.channel) {
            return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
        }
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
        let account = saved
            .inbox_accounts
            .iter()
            .find(|account| account.id == req.account_id)
            .ok_or_else(not_found)?;
        if !saved.effective_channel_enabled(account.channel) {
            return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
        }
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
                let account_ids: Vec<_> = saved
                    .active_inbox_accounts()
                    .into_iter()
                    .map(|a| a.id)
                    .collect();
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
