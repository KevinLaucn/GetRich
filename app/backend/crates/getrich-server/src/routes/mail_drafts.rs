use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
};

use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::contracts::{AccountQuery, MailContact, MailSendState};
use getrich_db::jobs::{MailDraftSendSource, MailDraftSendState};
use getrich_db::nylas_bindings::StoredNylasAccount;
use getrich_integrations::nylas::{NylasClient, NylasError, NylasSettings};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use super::{
    json_error, json_ok,
    mail::{
        guard_mail_request, mail_send_owner_scope, mail_send_queue, parse_mail_body,
        resolve_message_ref, resolve_scoped_account,
    },
    nylas::{LoadedNylasConfig, nylas_error_response},
};
use crate::state::{AppState, NylasRuntime};

const BODY_LIMIT: usize = 256_000;
static DRAFT_LOCKS: LazyLock<[Mutex<()>; 32]> =
    LazyLock::new(|| std::array::from_fn(|_| Mutex::new(())));

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct DraftListQuery {
    account: String,
    cursor: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DraftContent {
    subject: String,
    text: String,
    to: Vec<MailContact>,
    cc: Vec<MailContact>,
    bcc: Vec<MailContact>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MailDraft {
    id: String,
    local_id: Option<String>,
    revision: String,
    thread: Option<String>,
    /// Stable local ID for the exact message this draft replies to, when known.
    reply_message: Option<String>,
    read_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    send_state: Option<MailSendState>,
    has_attachments: bool,
    updated_at: Option<i64>,
    content: DraftContent,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MailDraftList {
    drafts: Vec<MailDraft>,
    next_cursor: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MailDraftWrite {
    local_id: String,
    id: Option<String>,
    revision: Option<String>,
    thread: Option<String>,
    reply_message: Option<String>,
    content: DraftContent,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MailDraftDiscard {
    id: String,
    revision: String,
}

#[derive(Serialize, ToSchema)]
pub struct MailDraftDiscarded {
    discarded: bool,
}

struct DraftMailbox {
    nylas: Arc<NylasRuntime>,
    config: LoadedNylasConfig,
    account: StoredNylasAccount,
    scope: String,
}

pub(crate) async fn draft_send_version_matches(
    client: &NylasClient,
    settings: &NylasSettings,
    source: &MailDraftSendSource,
) -> Result<bool, NylasError> {
    let (Some(id), Some(expected)) = (
        source.provider_draft_id.as_deref(),
        source.provider_revision.as_deref(),
    ) else {
        return Ok(source.provider_draft_id.is_none() && source.provider_revision.is_none());
    };
    let current = client.mail_draft(settings, &source.grant_ref, id).await?;
    Ok(current.get("data").is_some_and(|draft| {
        field(draft, "id") == Some(id)
            && local_id(draft) == Some(source.local_draft_id)
            && mutable(draft)
            && revision(draft) == expected
    }))
}

async fn draft_send_states(
    state: &AppState,
    headers: &HeaderMap,
    mailbox: &DraftMailbox,
    local: &[Uuid],
    remote: &[String],
) -> Result<Vec<MailDraftSendState>, Response> {
    let Some(ref archive) = mailbox.nylas.archive else {
        return Ok(Vec::new());
    };
    let Some(owner) = mail_send_owner_scope(state, headers).await else {
        return Err(json_error(StatusCode::UNAUTHORIZED, "login_required"));
    };
    mail_send_queue(archive)?
        .mail_draft_send_states(
            &owner,
            &mailbox.config.settings.application_id,
            mailbox.config.settings.region_str(),
            &mailbox.account.id,
            local,
            remote,
        )
        .await
        .map_err(|_| json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"))
}

async fn mailbox(
    state: &AppState,
    headers: &HeaderMap,
    uri: &Uri,
    method: &str,
    account: String,
) -> Result<DraftMailbox, Response> {
    let (nylas, config) = guard_mail_request(state, headers, method, uri).await?;
    if !(AccountQuery {
        account: account.clone(),
    })
    .is_valid()
    {
        return Err(json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft"));
    }
    if !config.enabled {
        return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
    }
    let (account, scope) = resolve_scoped_account(state, &nylas, &config, &account).await?;
    Ok(DraftMailbox {
        nylas,
        config,
        account,
        scope,
    })
}

fn valid_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 1024 && s != "." && s != ".." && !s.chars().any(char::is_control)
}

fn valid_contact(c: &MailContact) -> bool {
    c.email.len() <= 320
        && c.email
            .split_once('@')
            .is_some_and(|(left, right)| !left.is_empty() && right.contains('.'))
        && !c
            .email
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control() || matches!(ch, '<' | '>' | ',' | ';'))
        && c.name.len() <= 512
        && !c.name.chars().any(char::is_control)
}

fn field<'a>(v: &'a Value, field: &str) -> Option<&'a str> {
    v.get(field)?.as_str().filter(|v| valid_id(v))
}

fn contacts(v: &Value, field: &str) -> Vec<MailContact> {
    v.get(field)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(100)
        .filter_map(|c| {
            Some(MailContact {
                email: c.get("email")?.as_str()?.to_owned(),
                name: c
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            })
        })
        .collect()
}

fn local_id(v: &Value) -> Option<Uuid> {
    let key = v
        .pointer("/metadata/key1")?
        .as_str()?
        .strip_prefix("getrich-draft:")?;
    Uuid::parse_str(key).ok()
}

fn text_to_provider(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('\n', "<br>")
}

fn provider_to_text(body: &str) -> Option<String> {
    // Only the reversible text subset is safe to re-project with a PUT. Do
    // not flatten provider-authored formatting or attachment references.
    let text = body
        .replace("<br>", "\n")
        .replace("<br/>", "\n")
        .replace("<br />", "\n");
    if text.contains(['<', '>']) {
        return None;
    }
    Some(
        text.replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&"),
    )
}

fn mutable(v: &Value) -> bool {
    local_id(v).is_some()
        && v.get("attachments")
            .is_none_or(|v| v.is_null() || v.as_array().is_some_and(Vec::is_empty))
        && v.get("body")
            .and_then(Value::as_str)
            .and_then(provider_to_text)
            .is_some()
        && ["to", "cc", "bcc"].into_iter().all(|key| {
            v.get(key).is_none_or(|a| {
                a.is_null()
                    || a.as_array().is_some_and(|a| {
                        a.len() <= 100
                            && contacts(v, key).len() == a.len()
                            && contacts(v, key).iter().all(valid_contact)
                    })
            })
        })
}

fn revision(v: &Value) -> String {
    // Nylas create/list/get can include different read-only fields. Compare
    // the logical content plus metadata/attachments, not timestamps/snippets.
    let body = v.get("body").and_then(Value::as_str).unwrap_or_default();
    let body = provider_to_text(body).unwrap_or_else(|| body.to_owned());
    let mut state = json!({
        "body": body, "subject": v.get("subject").and_then(Value::as_str).unwrap_or_default(),
        "to": contacts(v, "to"), "cc": contacts(v, "cc"), "bcc": contacts(v, "bcc"),
        "thread_id": field(v, "thread_id"), "reply_to_message_id": field(v, "reply_to_message_id"),
        "metadata": v.get("metadata"),
    });
    for key in ["attachments", "reply_to", "custom_headers"] {
        state[key] = v
            .get(key)
            .filter(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
            .cloned()
            .unwrap_or(Value::Null);
    }
    hex::encode(Sha256::digest(state.to_string()))
}

fn view(v: &Value, threads: &HashMap<String, String>) -> Option<MailDraft> {
    let id = field(v, "id")?.to_owned();
    let source = field(v, "thread_id")
        .and_then(|provider| threads.get(provider))
        .cloned();
    let metadata = |field: &str| v.get("metadata")?.get(field)?.as_str();
    let thread = metadata("getrich_thread")
        .filter(|id| getrich_core::navigation::is_mail_thread_id(id))
        .map(str::to_owned)
        .or_else(|| field(v, "reply_to_message_id").and(source));
    let reply_message = metadata("getrich_reply_message")
        .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned);
    Some(MailDraft {
        id,
        local_id: local_id(v).map(|id| id.to_string()),
        revision: revision(v),
        thread,
        reply_message,
        read_only: !mutable(v),
        send_state: None,
        has_attachments: v
            .get("attachments")
            .and_then(Value::as_array)
            .is_some_and(|v| !v.is_empty()),
        updated_at: ["updated_at", "date", "created_at"]
            .into_iter()
            .find_map(|k| {
                v.get(k)
                    .and_then(Value::as_i64)
                    .filter(|v| (1..253_402_300_800).contains(v))
            }),
        content: DraftContent {
            subject: v
                .get("subject")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            text: v
                .get("body")
                .and_then(Value::as_str)
                .and_then(provider_to_text)
                .unwrap_or_default(),
            to: contacts(v, "to"),
            cc: contacts(v, "cc"),
            bcc: contacts(v, "bcc"),
        },
    })
}

#[utoipa::path(get, path = "/api/integrations/nylas/mail/drafts", operation_id = "listNylasMailDrafts", params(DraftListQuery),
    responses((status = 200, body = MailDraftList), (status = "4XX", body = getrich_core::contracts::ApiErrorResponse), (status = "5XX", body = getrich_core::contracts::ApiErrorResponse)))]
pub async fn list_drafts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<DraftListQuery>,
) -> Response {
    if q.cursor.as_deref().is_some_and(|v| !valid_id(v)) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft");
    }
    let m = match mailbox(&state, &headers, &uri, "GET", q.account).await {
        Ok(m) => m,
        Err(e) => return e,
    };
    let envelope = match m
        .nylas
        .client
        .mail_drafts(&m.config.settings, &m.account.id, q.cursor.as_deref(), None)
        .await
    {
        Ok(v) => v,
        Err(e) => return nylas_error_response(e),
    };
    let Some(rows) = envelope.get("data").and_then(Value::as_array) else {
        return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
    };
    let threads = match &m.config.pg_store {
        Some(pg) => {
            let ids: Vec<_> = rows
                .iter()
                .filter_map(|v| field(v, "thread_id").map(str::to_owned))
                .collect();
            if ids.is_empty() {
                HashMap::new()
            } else {
                pg.index_threads(&m.account.id, &ids)
                    .await
                    .unwrap_or_default()
            }
        }
        None => HashMap::new(),
    };
    let mut drafts: Vec<_> = rows.iter().filter_map(|v| view(v, &threads)).collect();
    if drafts.len() != rows.len() {
        return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
    }
    let local: Vec<_> = drafts
        .iter()
        .filter_map(|draft| Uuid::parse_str(draft.local_id.as_deref()?).ok())
        .collect();
    let remote: Vec<_> = drafts.iter().map(|draft| draft.id.clone()).collect();
    let states = match draft_send_states(&state, &headers, &m, &local, &remote).await {
        Ok(states) => states,
        Err(response) => return response,
    };
    // A confirmed, unchanged managed copy is no longer an actionable draft
    // here. Nylas's destructive DELETE does not support conditional revision
    // guards, so it is not safe to delete it concurrently with a Gmail editor.
    drafts.retain_mut(|draft| {
        let local_id = draft
            .local_id
            .as_deref()
            .and_then(|id| Uuid::parse_str(id).ok());
        let matching = |claim: &&MailDraftSendState| {
            claim.provider_draft_id.as_deref() == Some(draft.id.as_str())
                || local_id == Some(claim.local_draft_id)
        };
        if states.iter().filter(matching).any(|claim| {
            claim.status == "succeeded"
                && claim.provider_draft_id.as_deref() == Some(draft.id.as_str())
                && claim.provider_revision.as_deref() == Some(draft.revision.as_str())
        }) {
            return false;
        }
        if let Some(claim) = states.iter().find(matching) {
            draft.read_only = true;
            draft.send_state = Some(match claim.status.as_str() {
                "pending" => MailSendState::Pending,
                "running" => MailSendState::Running,
                "succeeded" => MailSendState::Sent,
                _ => MailSendState::Unconfirmed,
            });
        }
        true
    });
    json_ok(
        StatusCode::OK,
        &MailDraftList {
            drafts,
            next_cursor: field(&envelope, "next_cursor").map(str::to_owned),
        },
    )
}

#[utoipa::path(post, path = "/api/integrations/nylas/mail/drafts/save", operation_id = "saveNylasMailDraft", params(AccountQuery), request_body = MailDraftWrite,
    responses((status = 200, body = MailDraft), (status = "4XX", body = getrich_core::contracts::ApiErrorResponse), (status = "5XX", body = getrich_core::contracts::ApiErrorResponse)))]
pub async fn save_draft(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let m = match mailbox(&state, &headers, &uri, "POST", q.account).await {
        Ok(m) => m,
        Err(e) => return e,
    };
    let input: MailDraftWrite =
        match parse_mail_body(&headers, &body, BODY_LIMIT, "invalid_mail_draft") {
            Ok(v) => v,
            Err(e) => return e,
        };
    let Ok(uuid) = Uuid::parse_str(&input.local_id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft");
    };
    if input.id.is_some() != input.revision.is_some()
        || input.id.as_deref().is_some_and(|v| !valid_id(v))
        || input.thread.is_some() != input.reply_message.is_some()
        || input.content.subject.len() > 2048
        || input.content.subject.chars().any(char::is_control)
        || input.content.text.len() > 160_000
        || input.content.text.contains('\0')
        || [&input.content.to, &input.content.cc, &input.content.bcc]
            .iter()
            .any(|a| a.len() > 100 || !a.iter().all(valid_contact))
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft");
    }
    let key = uuid.to_string();
    let lock = draft_lock(&m.scope, &key);
    let _guard = lock.lock().await;
    let remote_ids: Vec<_> = input.id.iter().cloned().collect();
    match draft_send_states(&state, &headers, &m, &[uuid], &remote_ids).await {
        Ok(states) if !states.is_empty() => {
            return json_error(StatusCode::CONFLICT, "mail_draft_send_active");
        }
        Err(response) => return response,
        Ok(_) => {}
    }
    let existing_id = input.id.as_deref();
    if let Some(id) = existing_id {
        let current = match m
            .nylas
            .client
            .mail_draft(&m.config.settings, &m.account.id, id)
            .await
        {
            Ok(v) => v,
            Err(e) => return nylas_error_response(e),
        };
        let Some(v) = current.get("data") else {
            return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
        };
        if field(v, "id") != Some(id)
            || local_id(v) != Some(uuid)
            || !mutable(v)
            || input.revision.as_deref() != Some(revision(v).as_str())
        {
            return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
        }
    }
    let mut metadata = json!({ "key1": format!("getrich-draft:{key}") });
    let mut payload = json!({
        "subject": input.content.subject, "body": text_to_provider(&input.content.text),
        "to": input.content.to, "cc": input.content.cc, "bcc": input.content.bcc,
    });
    if let (Some(thread), Some(message)) = (input.thread.as_deref(), input.reply_message.as_deref())
    {
        let (provider, _) = match resolve_message_ref(
            &m.nylas,
            &m.config,
            &m.scope,
            &m.account.id,
            message,
            thread,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => return nylas_error_response(e),
        };
        metadata["getrich_thread"] = json!(thread);
        metadata["getrich_reply_message"] = json!(message);
        payload["reply_to_message_id"] = json!(provider);
    }
    payload["metadata"] = metadata;
    if existing_id.is_none() {
        let Some(pg) = &m.config.pg_store else {
            return json_error(StatusCode::CONFLICT, "mail_draft_create_unavailable");
        };
        let scope = state.crypto.as_ref().map_or_else(
            || m.scope.clone(),
            |crypto| {
                crypto.stable_id(
                    "mail-draft-create",
                    &[
                        &m.config.settings.application_id,
                        m.config.settings.region_str(),
                        &m.account.id,
                    ],
                )
            },
        );
        match pg.claim_draft_create(&scope, uuid).await {
            Ok(true) => {}
            Ok(false) => {
                match m
                    .nylas
                    .client
                    .mail_drafts(&m.config.settings, &m.account.id, None, Some(&key))
                    .await
                {
                    Ok(value) => {
                        let matches: Vec<_> = value
                            .get("data")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter(|v| local_id(v) == Some(uuid))
                            .collect();
                        if let [v] = matches.as_slice()
                            && let Some(draft) = view(v, &HashMap::new())
                        {
                            return json_ok(StatusCode::OK, &draft);
                        }
                        return json_error(StatusCode::CONFLICT, "mail_draft_create_uncertain");
                    }
                    Err(e) => return nylas_error_response(e),
                }
            }
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
        }
    }
    match m
        .nylas
        .client
        .save_mail_draft(&m.config.settings, &m.account.id, existing_id, &payload)
        .await
    {
        Ok(v) => match v
            .get("data")
            .filter(|v| local_id(v) == Some(uuid))
            .and_then(|v| view(v, &HashMap::new()))
        {
            Some(draft) => json_ok(StatusCode::OK, &draft),
            None => json_error(StatusCode::BAD_GATEWAY, "invalid_response"),
        },
        Err(e) => nylas_error_response(e),
    }
}

pub(super) fn draft_lock(scope: &str, id: &str) -> &'static Mutex<()> {
    let digest = Sha256::digest(format!("{scope}/{id}"));
    &DRAFT_LOCKS[usize::from(digest[0]) % DRAFT_LOCKS.len()]
}

#[utoipa::path(post, path = "/api/integrations/nylas/mail/drafts/discard", operation_id = "discardNylasMailDraft", params(AccountQuery), request_body = MailDraftDiscard,
    responses((status = 200, body = MailDraftDiscarded), (status = "4XX", body = getrich_core::contracts::ApiErrorResponse), (status = "5XX", body = getrich_core::contracts::ApiErrorResponse)))]
pub async fn discard_draft(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let m = match mailbox(&state, &headers, &uri, "POST", q.account).await {
        Ok(m) => m,
        Err(e) => return e,
    };
    let input: MailDraftDiscard = match parse_mail_body(&headers, &body, 8192, "invalid_mail_draft")
    {
        Ok(v) => v,
        Err(e) => return e,
    };
    if !valid_id(&input.id) || input.revision.len() != 64 {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft");
    }
    let read = || {
        m.nylas
            .client
            .mail_draft(&m.config.settings, &m.account.id, &input.id)
    };
    let current = match read().await {
        Ok(v) => v,
        Err(e) if e.code == "provider_not_found" => {
            return json_ok(StatusCode::OK, &MailDraftDiscarded { discarded: true });
        }
        Err(e) => return nylas_error_response(e),
    };
    let Some(key) = current.get("data").and_then(local_id) else {
        return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
    };
    let _guard = draft_lock(&m.scope, &key.to_string()).lock().await;
    match draft_send_states(
        &state,
        &headers,
        &m,
        &[key],
        std::slice::from_ref(&input.id),
    )
    .await
    {
        Ok(states) if !states.is_empty() => {
            return json_error(StatusCode::CONFLICT, "mail_draft_send_active");
        }
        Err(response) => return response,
        Ok(_) => {}
    }
    let current = match read().await {
        Ok(v) => v,
        Err(e) if e.code == "provider_not_found" => {
            return json_ok(StatusCode::OK, &MailDraftDiscarded { discarded: true });
        }
        Err(e) => return nylas_error_response(e),
    };
    if !current.get("data").is_some_and(|v| {
        field(v, "id") == Some(input.id.as_str())
            && mutable(v)
            && local_id(v) == Some(key)
            && revision(v) == input.revision
    }) {
        return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
    }
    match m
        .nylas
        .client
        .discard_mail_draft(&m.config.settings, &m.account.id, &input.id)
        .await
    {
        Ok(()) => json_ok(StatusCode::OK, &MailDraftDiscarded { discarded: true }),
        Err(e) => nylas_error_response(e),
    }
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct DraftVersionQuery {
    account: String,
    id: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DraftVersion {
    revision: String,
    read_only: bool,
}

#[utoipa::path(get, path = "/api/integrations/nylas/mail/drafts/version", operation_id = "readNylasMailDraftVersion", params(DraftVersionQuery),
    responses((status = 200, body = DraftVersion), (status = "4XX", body = getrich_core::contracts::ApiErrorResponse), (status = "5XX", body = getrich_core::contracts::ApiErrorResponse)))]
pub async fn read_draft_version(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<DraftVersionQuery>,
) -> Response {
    if !valid_id(&q.id) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft");
    }
    let m = match mailbox(&state, &headers, &uri, "GET", q.account).await {
        Ok(m) => m,
        Err(e) => return e,
    };
    match m
        .nylas
        .client
        .mail_draft(&m.config.settings, &m.account.id, &q.id)
        .await
    {
        Ok(v) => match v
            .get("data")
            .filter(|value| field(value, "id") == Some(q.id.as_str()))
        {
            Some(value) => json_ok(
                StatusCode::OK,
                &DraftVersion {
                    revision: revision(value),
                    read_only: !mutable(value),
                },
            ),
            None => json_error(StatusCode::BAD_GATEWAY, "invalid_response"),
        },
        Err(e) => nylas_error_response(e),
    }
}
