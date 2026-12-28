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
use getrich_integrations::zernio::{ZernioClient, ZernioReadError, valid_zernio_id};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::Arc, time::Duration};
use uuid::Uuid;

const MAX_ACCOUNTS: usize = 8;
const INBOX_PAGE_LIMIT: usize = 50;
const MAX_CURSOR_BYTES: usize = 65_536;

// Cursor stores only the positions of the ordered, currently authorized streams.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct CompositeInboxCursor {
    scope: String,
    positions: Vec<Option<StreamPosition>>,
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct StreamPosition {
    // Encode provider tokens separately to bound nested JSON escaping.
    upstream: Option<String>,
    offset: usize,
    page_digest: Option<String>,
}

impl StreamPosition {
    fn provider_cursor(&self) -> Result<Option<String>, Response> {
        self.upstream
            .as_ref()
            .map(|token| {
                let bytes = URL_SAFE_NO_PAD.decode(token).map_err(|_| invalid())?;
                let value = String::from_utf8(bytes).map_err(|_| invalid())?;
                if value.is_empty() || value.len() > 2048 {
                    return Err(invalid());
                }
                Ok(value)
            })
            .transpose()
    }

    fn after_page(next: Option<String>) -> Option<Self> {
        next.map(|token| Self {
            upstream: Some(URL_SAFE_NO_PAD.encode(token)),
            ..Self::default()
        })
    }
}

fn cursor_scope(revision: Uuid, streams: &[(SocialInboxAccount, bool)]) -> String {
    let mut hash = Sha256::new();
    hash.update(revision.as_bytes());
    for (account, archived) in streams {
        // Provider IDs cannot contain a colon or newline (valid_zernio_id).
        hash.update(format!("{}:{}\n", account.id, archived));
    }
    hex::encode(hash.finalize())
}

fn encode_cursor(cursor: &CompositeInboxCursor) -> Result<String, Response> {
    let raw = serde_json::to_vec(cursor).map_err(|_| unavailable())?;
    let encoded = URL_SAFE_NO_PAD.encode(raw);
    if encoded.len() > MAX_CURSOR_BYTES {
        return Err(upstream_problem(ZernioReadError::Unavailable));
    }
    Ok(encoded)
}

fn decode_cursor(raw: &str) -> Result<CompositeInboxCursor, Response> {
    if raw.is_empty() || raw.len() > MAX_CURSOR_BYTES {
        return Err(invalid());
    }
    let bytes = URL_SAFE_NO_PAD.decode(raw).map_err(|_| invalid())?;
    let parsed: CompositeInboxCursor = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if parsed.positions.len() > MAX_ACCOUNTS * 2 {
        return Err(invalid());
    }
    for position in parsed.positions.iter().flatten() {
        position.provider_cursor()?;
        if position.offset >= INBOX_PAGE_LIMIT
            || (position.offset == 0) != position.page_digest.is_none()
        {
            return Err(invalid());
        }
    }
    Ok(parsed)
}

fn compare_conversations(
    a: &SocialInboxConversation,
    b: &SocialInboxConversation,
) -> std::cmp::Ordering {
    b.updated_at
        .cmp(&a.updated_at)
        .then_with(|| a.account_id.cmp(&b.account_id))
        .then_with(|| a.id.cmp(&b.id))
}

struct StreamPage {
    items: Vec<SocialInboxConversation>,
    next: Option<String>,
    digest: String,
}

impl StreamPage {
    fn new(mut items: Vec<SocialInboxConversation>, next: Option<String>) -> Self {
        items.sort_by(compare_conversations);
        let mut hash = Sha256::new();
        for item in &items {
            hash.update(format!("{}:{}\n", item.id, item.updated_at));
        }
        Self {
            items,
            next,
            digest: hex::encode(hash.finalize()),
        }
    }

    fn validate_position(&self, position: &StreamPosition) -> Result<(), Response> {
        // Re-fetching a partially consumed provider page must never apply yesterday's offset
        // to a changed list. Ask the caller to refresh instead of silently skipping records.
        if position.offset > 0
            && (position.offset >= self.items.len()
                || position.page_digest.as_deref() != Some(self.digest.as_str()))
        {
            return Err(json_error(StatusCode::CONFLICT, "inbox_page_changed"));
        }
        Ok(())
    }
}

// Merge only known stream heads. Once a stream with additional pages is exhausted,
// its next head is unknown; return a shorter page rather than emitting older rows
// from other streams before that head has been fetched.
fn merge_inbox_pages(
    positions: &mut [Option<StreamPosition>],
    pages: &mut [Option<StreamPage>],
) -> Vec<SocialInboxConversation> {
    let mut combined = Vec::with_capacity(INBOX_PAGE_LIMIT);
    let mut seen = HashSet::new();
    // Empty provider pages can occur after filtering invalid rows. Advance their
    // cursor, but do not assume that the unseen next page is older than other streams.
    for (position, page) in positions.iter_mut().zip(pages.iter_mut()) {
        if page.as_ref().is_some_and(|page| page.items.is_empty()) {
            *position = StreamPosition::after_page(page.take().unwrap().next);
            if position.is_some() {
                return combined;
            }
        }
    }
    while combined.len() < INBOX_PAGE_LIMIT {
        let next = pages
            .iter()
            .enumerate()
            .filter_map(|(index, page)| {
                let page = page.as_ref()?;
                let position = positions[index].as_ref()?;
                page.items.get(position.offset).map(|item| (index, item))
            })
            .min_by(|(_, a), (_, b)| compare_conversations(a, b));
        let Some((index, item)) = next else { break };
        if seen.insert((item.account_id.clone(), item.id.clone())) {
            combined.push(item.clone());
        }
        let page = pages[index].as_ref().expect("selected page");
        let position = positions[index].as_mut().expect("selected position");
        position.offset += 1;
        if position.offset == page.items.len() {
            positions[index] = StreamPosition::after_page(pages[index].take().unwrap().next);
            if positions[index].is_some() {
                break;
            }
        } else {
            position.page_digest = Some(page.digest.clone());
        }
    }
    combined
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
            let revision = crate::chat::zernio_lifecycle::persist_zernio_configuration(
                admin,
                Some(revision),
                &saved,
            )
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
        let revision = crate::chat::zernio_lifecycle::persist_zernio_configuration(
            admin,
            Some(revision),
            &saved,
        )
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

        let revision = crate::chat::zernio_lifecycle::persist_zernio_configuration(
            admin,
            Some(revision),
            &saved,
        )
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
    let is_continuation = incoming_cursor.is_some();
    if let Some((revision, saved)) = stored(admin).await? {
        let active_accounts = saved.active_inbox_accounts();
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

            let mut streams: Vec<_> = target_accounts
                .into_iter()
                .flat_map(|account| {
                    archived_modes
                        .iter()
                        .map(move |&archived| (account.clone(), archived))
                })
                .collect();
            streams.sort_by(|(a, aa), (b, ba)| a.id.cmp(&b.id).then(aa.cmp(ba)));
            if streams.len() > MAX_ACCOUNTS * 2 {
                return Err(invalid());
            }
            let scope = cursor_scope(revision, &streams);
            let mut cursor = match incoming_cursor {
                Some(cursor)
                    if cursor.scope == scope && cursor.positions.len() == streams.len() =>
                {
                    cursor
                }
                Some(_) => return Err(changed()),
                None => CompositeInboxCursor {
                    scope,
                    positions: vec![Some(StreamPosition::default()); streams.len()],
                },
            };
            let tasks = streams
                .iter()
                .zip(&cursor.positions)
                .enumerate()
                .filter_map(|(index, ((account, archived), position))| {
                    position
                        .as_ref()
                        .map(|position| (index, account, *archived, position))
                });
            let client_ref = &client;
            let results = futures::future::join_all(tasks.map(
                |(index, account, archived, position)| async move {
                    let result = async {
                        let mut upstream = position.provider_cursor()?;
                        // Skip a bounded number of empty provider pages without exposing an empty
                        // first page to the UI. A repeated cursor is a provider failure.
                        for _ in 0..3 {
                            let (items, next) = client_ref
                                .inbox_conversations(account, archived, upstream.as_deref())
                                .await
                                .map_err(upstream_problem)?;
                            if next.is_some() && next == upstream {
                                return Err(upstream_problem(ZernioReadError::Unavailable));
                            }
                            let page = StreamPage::new(items, next);
                            page.validate_position(position)?;
                            if !page.items.is_empty() || page.next.is_none() {
                                return Ok((upstream, page));
                            }
                            upstream = page.next;
                        }
                        Err(upstream_problem(ZernioReadError::Unavailable))
                    }
                    .await;
                    (index, result)
                },
            ))
            .await;

            let mut pages: Vec<Option<StreamPage>> = (0..streams.len()).map(|_| None).collect();
            let mut failed_set = HashSet::new();
            for (index, result) in results {
                match result {
                    Ok((upstream, page)) => {
                        // Empty leading pages were skipped, so persist the actual page start.
                        cursor.positions[index].as_mut().unwrap().upstream =
                            upstream.map(|token| URL_SAFE_NO_PAD.encode(token));
                        pages[index] = Some(page);
                    }
                    Err(error) => {
                        // A failed continuation must be retryable with exactly the same cursor.
                        // Never advance healthy streams past an unknown failed stream head.
                        if is_continuation {
                            return Err(error);
                        }
                        failed_set.insert(streams[index].0.id.clone());
                    }
                }
            }
            inbox.failed_account_ids = failed_set.into_iter().collect();
            inbox.failed_account_ids.sort();
            revision_matches(admin, revision).await?;

            inbox.conversations = merge_inbox_pages(&mut cursor.positions, &mut pages);
            if inbox.conversations.is_empty() && !inbox.failed_account_ids.is_empty() {
                return Err(upstream_problem(ZernioReadError::Unavailable));
            }
            if cursor.positions.iter().any(Option::is_some) {
                inbox.next_cursor = Some(encode_cursor(&cursor)?);
                inbox.truncated = true;
            }
        } else if is_continuation {
            return Err(changed());
        }
    } else if is_continuation {
        return Err(changed());
    }
    Ok(inbox)
}

#[utoipa::path(get, path = "/api/account/chat/inbox", operation_id = "socialInboxRead",
    responses((status = 200, description = "Latest conversations for bound accounts", body = SocialInboxList),
              (status = 403, description = "Administrator required", body = ApiErrorResponse),
              (status = 409, description = "Integration changed during the request", body = ApiErrorResponse)))]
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
              (status = 403, description = "Administrator required", body = ApiErrorResponse),
              (status = 409, description = "Integration or partially consumed provider page changed", body = ApiErrorResponse)))]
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
        // A legacy client supplies an account instead of a connection. Resolve it
        // once, then let Chat Core acquire the writer lock and recheck the revision.
        let Some((revision, saved)) = stored(admin).await? else {
            return Err(not_found());
        };
        let account = saved
            .inbox_accounts
            .iter()
            .find(|a| a.id == req.account_id)
            .ok_or_else(not_found)?;
        if !saved.effective_channel_enabled(account.channel) {
            return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
        }
        let store = getrich_db::chat::ChatConnectionStore::new(admin.store.pool().clone());
        let workspace = store
            .studio_workspace_id()
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(unavailable)?;
        let lookup = || async {
            Ok::<_, Response>(
                store
                    .list_by_workspace(workspace)
                    .await
                    .map_err(|_| unavailable())?
                    .into_iter()
                    .find(|c| {
                        c.provider == getrich_core::chat::ChatProviderKind::Zernio
                            && c.provider_integration_ref == "zernio"
                            && c.provider_account_id == account.id
                    }),
            )
        };
        let connection = match lookup().await? {
            Some(c) => c,
            None => {
                crate::chat::zernio_lifecycle::reconcile_saved_zernio(admin)
                    .await
                    .map_err(|_| unavailable())?;
                lookup().await?.ok_or_else(unavailable)?
            }
        };
        use getrich_core::chat::ChatCoreError;
        match crate::chat::service::ChatCoreService::new(&state)
            .send_message(
                crate::chat::service::ReplyTarget {
                    connection_id: connection.connection_id,
                    expected: (connection.auth_generation, revision),
                    external_thread_key: &req.conversation_id,
                },
                text,
                None,
                None,
                &request_id.to_string(),
            )
            .await
        {
            Ok(receipt) => Ok(json_ok(
                StatusCode::OK,
                &SocialInboxReplyResponse {
                    conversation_id: receipt.external_thread_key,
                    message_id: receipt.external_message_id,
                },
            )),
            Err(ChatCoreError::Unauthorized | ChatCoreError::PermissionDenied) => {
                Err(upstream_problem(ZernioReadError::Http(403)))
            }
            Err(ChatCoreError::TerminalRefused) => Err(json_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "inbox_reply_refused",
            )),
            Err(err) => Err(super::chat::map_chat_error(err)),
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

#[cfg(test)]
mod pagination_tests {
    use super::*;

    fn row(stream: usize, index: usize, stream_count: usize) -> SocialInboxConversation {
        SocialInboxConversation {
            id: format!("conversation-{stream}-{index}"),
            account_id: format!("account-{}", stream / 2),
            channel: SocialInboxChannel::Whatsapp,
            name: "测试联系人".repeat(12),
            participant_username: Some("participant".into()),
            participant_id: None,
            participant_picture: None,
            account_username: Some("account".into()),
            preview: "x".repeat(500),
            updated_at: format!("{:08}", 1_000_000 - index * stream_count - stream),
            archived: stream % 2 == 1,
            unread: false,
            unread_count: None,
        }
    }

    #[test]
    fn merged_pagination_preserves_all_rows_across_accounts_and_statuses() {
        for account_count in [1, 2, 4, 8] {
            let stream_count = account_count * 2;
            let mut fixture: Vec<Vec<_>> = (0..stream_count)
                .map(|stream| {
                    (0..(113 + stream))
                        .map(|index| row(stream, index, stream_count))
                        .collect()
                })
                .collect();
            let mut expected: Vec<_> = fixture.iter().flatten().cloned().collect();
            expected.sort_by(compare_conversations);
            let expected_ids: Vec<_> = expected.iter().map(|row| row.id.clone()).collect();
            let mut original_first_page: Vec<_> = fixture
                .iter()
                .flat_map(|page| page.iter().take(50))
                .cloned()
                .collect();
            original_first_page.sort_by(compare_conversations);
            let old_overflow = original_first_page.split_off(50);
            let old_len = URL_SAFE_NO_PAD
                .encode(
                    serde_json::to_vec(&serde_json::json!({
                        "cursors": {},
                        "overflow": old_overflow,
                    }))
                    .unwrap(),
                )
                .len();
            if account_count >= 2 {
                assert!(
                    old_len > MAX_CURSOR_BYTES,
                    "original cursor must reproduce truncation"
                );
            }
            let mut cursor = CompositeInboxCursor {
                scope: "fixture".into(),
                positions: vec![Some(StreamPosition::default()); stream_count],
            };
            let mut actual = Vec::new();
            let mut largest_cursor = 0;
            let mut iterations = 0;
            while cursor.positions.iter().any(Option::is_some) {
                iterations += 1;
                assert!(iterations < 100, "pagination must terminate");
                let mut pages: Vec<Option<StreamPage>> = fixture
                    .iter_mut()
                    .zip(&cursor.positions)
                    .map(|(stream, position)| {
                        position.as_ref().map(|position| {
                            let start = position
                                .provider_cursor()
                                .unwrap()
                                .map(|token| token.parse::<usize>().unwrap())
                                .unwrap_or(0);
                            let end = (start + INBOX_PAGE_LIMIT).min(stream.len());
                            let page = StreamPage::new(
                                stream[start..end].to_vec(),
                                (end < stream.len()).then(|| end.to_string()),
                            );
                            page.validate_position(position).unwrap();
                            page
                        })
                    })
                    .collect();
                let page = merge_inbox_pages(&mut cursor.positions, &mut pages);
                assert!(!page.is_empty());
                assert!(page.len() <= INBOX_PAGE_LIMIT);
                actual.extend(page.into_iter().map(|row| row.id));
                let token = encode_cursor(&cursor).unwrap();
                largest_cursor = largest_cursor.max(token.len());
                cursor = decode_cursor(&token).unwrap();
            }
            assert_eq!(actual, expected_ids);
            assert_eq!(actual.iter().collect::<HashSet<_>>().len(), actual.len());
            assert!(largest_cursor < 4096);
            println!(
                "{account_count} accounts/{stream_count} streams: {} rows, {iterations} pages, old cursor {old_len} bytes, new max {largest_cursor} bytes",
                actual.len()
            );
        }
    }

    #[test]
    fn maximal_provider_tokens_still_fit_and_changed_pages_are_rejected() {
        let raw = "\u{1}".repeat(2048);
        let mut position = StreamPosition::after_page(Some(raw.clone())).unwrap();
        position.offset = 1;
        position.page_digest = Some("a".repeat(64));
        let cursor = CompositeInboxCursor {
            scope: "b".repeat(64),
            positions: vec![Some(position.clone()); 16],
        };
        let token = encode_cursor(&cursor).unwrap();
        assert!(token.len() < MAX_CURSOR_BYTES);
        assert_eq!(
            decode_cursor(&token).unwrap().positions[0]
                .as_ref()
                .unwrap()
                .provider_cursor()
                .unwrap(),
            Some(raw)
        );
        let page = StreamPage::new(vec![row(0, 0, 2), row(0, 1, 2)], None);
        assert!(page.validate_position(&position).is_err());
        let old = URL_SAFE_NO_PAD.encode(br#"{"cursors":{},"overflow":[]}"#);
        assert!(decode_cursor(&old).is_err());
        println!(
            "16 maximum provider tokens with page digests: {} bytes",
            token.len()
        );
    }
}
