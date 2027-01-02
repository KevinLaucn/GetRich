use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex as RegistryMutex, Weak},
    time::Duration,
};

use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::contracts::{AccountQuery, MailContact, MailSendState};
use getrich_db::gmail::StoredGmailAccount;
use getrich_db::jobs::MailDraftSendState;
use getrich_integrations::gmail::mime::{
    OutboundMimeSpec, build_outbound_mime_with_headers, parse_gmail_message,
};
use getrich_integrations::gmail::types::DraftResource;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use super::{
    json_error, json_ok,
    mail::{
        LoadedMailConfig, guard_mail_request_with_session, mail_error_response, mail_error_status,
        mail_send_owner_scope, mail_send_queue, parse_mail_body, resolve_message_ref,
        resolve_scoped_account,
    },
};
use crate::state::{AppState, MailRuntime};

const BODY_LIMIT: usize = 256_000;
// Key by the exact mailbox and draft. Weak entries avoid retaining historical
// drafts; prune on admission and bound simultaneous distinct keys.
type DraftLockRegistry = RegistryMutex<HashMap<(String, String), Weak<Mutex<()>>>>;
static DRAFT_LOCKS: LazyLock<DraftLockRegistry> =
    LazyLock::new(|| RegistryMutex::new(HashMap::new()));
const MAX_DRAFT_LOCK_KEYS: usize = 1024;

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct DraftListQuery {
    account: String,
    cursor: Option<String>,
    /// Retry an individual incomplete summary without re-reading its page.
    #[serde(rename = "retryDraftId")]
    retry_draft_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DraftContent {
    subject: String,
    text: String,
    to: Vec<MailContact>,
    cc: Vec<MailContact>,
    bcc: Vec<MailContact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from_email: Option<String>,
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

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MailDraftSummary {
    id: String,
    local_id: Option<String>,
    thread: Option<String>,
    reply_message: Option<String>,
    updated_at: Option<i64>,
    subject: String,
    to: Vec<MailContact>,
    cc: Vec<MailContact>,
    bcc: Vec<MailContact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    send_state: Option<MailSendState>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MailDraftList {
    /// Header-only rows. Obtain full authoritative content/revision before editing.
    drafts: Vec<MailDraftSummary>,
    next_cursor: Option<String>,
    /// Retry these individual IDs using retryDraftId, independently of pagination.
    /// Successful rows can be displayed immediately; nextCursor remains usable.
    incomplete_draft_ids: Vec<String>,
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
    mail: Arc<MailRuntime>,
    config: LoadedMailConfig,
    account: StoredGmailAccount,
    scope: String,
    session: Option<crate::auth::SessionEntry>,
}

fn gmail_draft_header(draft: &DraftResource, name: &str) -> Option<String> {
    draft
        .message
        .as_ref()?
        .payload
        .as_ref()?
        .headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case(name))
        .map(|h| h.value.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub(crate) fn gmail_draft_local_id(draft: &DraftResource) -> Option<Uuid> {
    gmail_draft_to_value(draft).and_then(|v| local_id(&v))
}

pub(crate) fn gmail_draft_revision(draft: &DraftResource) -> Option<String> {
    gmail_draft_to_value(draft).map(|v| revision(&v))
}

fn gmail_draft_to_value(draft: &DraftResource) -> Option<Value> {
    let msg = draft.message.as_ref()?;
    let parsed = parse_gmail_message(msg);
    if parsed.body_parse_error || !parsed.external_body_parts.is_empty() {
        return None;
    }
    let mut metadata = serde_json::Map::new();
    if let Some(key) = gmail_draft_header(draft, "X-GetRich-Draft-Id") {
        metadata.insert("key1".to_string(), json!(format!("getrich-draft:{key}")));
    }
    if let Some(th) = gmail_draft_header(draft, "X-GetRich-Thread") {
        metadata.insert("getrich_thread".to_string(), json!(th));
    }
    if let Some(rm) = gmail_draft_header(draft, "X-GetRich-Reply-Message") {
        metadata.insert("getrich_reply_message".to_string(), json!(rm));
    }
    let body = parsed
        .body_html
        .clone()
        .or_else(|| parsed.body_text.clone())
        .unwrap_or_default();
    Some(json!({
        "id": draft.id,
        "thread_id": parsed.thread_id,
        "subject": parsed.subject,
        "body": body,
        "from": parsed.from,
        "to": parsed.to,
        "cc": parsed.cc,
        "bcc": parsed.bcc,
        "reply_to_message_id": parsed.in_reply_to,
        "updated_at": parsed.internal_date_ms / 1000,
        "attachments": parsed.attachments.iter().map(|a| json!({ "id": a.attachment_id })).collect::<Vec<_>>(),
        "metadata": Value::Object(metadata),
    }))
}

async fn draft_send_states(
    state: &AppState,
    mailbox: &DraftMailbox,
    local: &[Uuid],
    remote: &[String],
) -> Result<Vec<MailDraftSendState>, Response> {
    let Some(ref archive) = mailbox.mail.archive else {
        return Ok(Vec::new());
    };
    let owner = mail_send_owner_scope(state, mailbox.session.as_ref())?;
    mail_send_queue(archive)?
        .mail_draft_send_states(
            &owner,
            &mailbox.config.app_id,
            mailbox.config.region,
            &mailbox.account.grant_id,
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
    let (mail, config, session) =
        guard_mail_request_with_session(state, headers, method, uri).await?;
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
    let (account, scope) = resolve_scoped_account(state, &mail, &config, &account).await?;
    Ok(DraftMailbox {
        mail,
        config,
        account,
        scope,
        session,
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

pub(crate) fn text_to_provider(text: &str) -> String {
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
    // Provider create/list/get can include different read-only fields. Compare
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
            from_email: contacts(v, "from").into_iter().next().map(|c| c.email),
        },
    })
}

fn draft_summary(draft: &DraftResource, requested_id: &str) -> Option<MailDraftSummary> {
    if draft.id != requested_id || !valid_id(&draft.id) {
        return None;
    }
    let msg = draft.message.as_ref()?;
    msg.payload.as_ref()?;
    let parsed = parse_gmail_message(msg);
    let local_id = gmail_draft_header(draft, "X-GetRich-Draft-Id")
        .and_then(|id| Uuid::parse_str(&id).ok())
        .map(|id| id.to_string());
    let thread = gmail_draft_header(draft, "X-GetRich-Thread")
        .filter(|id| getrich_core::navigation::is_mail_thread_id(id));
    let reply_message = gmail_draft_header(draft, "X-GetRich-Reply-Message")
        .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    let contacts = |rows: Vec<getrich_integrations::gmail::ParsedAddress>| {
        rows.into_iter()
            .take(100)
            .map(|r| MailContact {
                name: r.name,
                email: r.email,
            })
            .collect()
    };
    Some(MailDraftSummary {
        id: draft.id.clone(),
        local_id,
        thread,
        reply_message,
        updated_at: (parsed.internal_date_ms / 1000 > 0).then_some(parsed.internal_date_ms / 1000),
        subject: parsed.subject,
        to: contacts(parsed.to),
        cc: contacts(parsed.cc),
        bcc: contacts(parsed.bcc),
        send_state: None,
    })
}

fn draft_claim_state(claim: &MailDraftSendState) -> MailSendState {
    match claim.status.as_str() {
        "pending" => MailSendState::Pending,
        "running" => MailSendState::Running,
        "succeeded" => MailSendState::Sent,
        _ => MailSendState::Unconfirmed,
    }
}

enum DraftSummaryLoadError {
    Provider(getrich_integrations::gmail::types::GmailError),
    /// Draft was replaced between a fresh list and its metadata get. The
    /// newer result may be displayed but cannot populate the old cache key.
    Superseded(Box<MailDraftSummary>),
}

fn validate_draft_metadata(
    draft: &DraftResource,
    draft_id: &str,
    expected_message_id: Option<&str>,
) -> Result<MailDraftSummary, DraftSummaryLoadError> {
    let summary = draft_summary(draft, draft_id).ok_or_else(|| {
        DraftSummaryLoadError::Provider(getrich_integrations::gmail::types::GmailError::new(
            getrich_integrations::gmail::types::GmailErrorKind::InvalidResponse,
            "invalid_response",
            "Draft summary unavailable",
        ))
    })?;
    if expected_message_id
        .is_some_and(|expected| draft.message.as_ref().map(|m| m.id.as_str()) != Some(expected))
    {
        return Err(DraftSummaryLoadError::Superseded(Box::new(summary)));
    }
    Ok(summary)
}

fn collect_draft_summaries(
    fetched: Vec<(String, Result<MailDraftSummary, DraftSummaryLoadError>)>,
    next_cursor: Option<String>,
) -> MailDraftList {
    let mut drafts = Vec::new();
    let mut incomplete_draft_ids = Vec::new();
    for (id, res) in fetched {
        match res {
            Ok(summary) => drafts.push(summary),
            Err(DraftSummaryLoadError::Superseded(summary)) => drafts.push(*summary),
            Err(DraftSummaryLoadError::Provider(e))
                if e.kind == getrich_integrations::gmail::types::GmailErrorKind::NotFound => {}
            Err(DraftSummaryLoadError::Provider(e)) => {
                tracing::debug!(
                    code = e.code,
                    "Incomplete draft detail fetch in list_drafts"
                );
                incomplete_draft_ids.push(id);
            }
        }
    }
    MailDraftList {
        drafts,
        next_cursor,
        incomplete_draft_ids,
    }
}

#[utoipa::path(get, path = "/api/mail/drafts", operation_id = "listMailDrafts", params(DraftListQuery),
    responses((status = 200, body = MailDraftList), (status = "4XX", body = getrich_core::contracts::ApiErrorResponse), (status = "5XX", body = getrich_core::contracts::ApiErrorResponse)))]
pub async fn list_drafts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<DraftListQuery>,
) -> Response {
    if q.cursor.as_deref().is_some_and(|v| !valid_id(v))
        || q.retry_draft_id.as_deref().is_some_and(|v| !valid_id(v))
        || (q.cursor.is_some() && q.retry_draft_id.is_some())
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft");
    }
    let m = match mailbox(&state, &headers, &uri, "GET", q.account).await {
        Ok(m) => m,
        Err(e) => return e,
    };
    let (_, gmail_settings) = match crate::gmail_mail_ops::load_gmail_settings(&state) {
        Ok(v) => v,
        Err(code) => return json_error(mail_error_status(code), code),
    };
    let Some(ref gs) = m.config.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let (ws, account_uuid, _, auth_status, _, auth_generation) =
        match gs.resolve_account_identity(&m.account.grant_id).await {
            Ok(Some(quad)) => quad,
            Ok(None) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
        };
    if auth_status != "active"
        || account_uuid != m.account.account_id
        || gmail_settings.client_id != m.config.app_id
    {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    }
    match state
        .gmail_token_manager
        .get_valid_credentials(
            gs,
            &state.gmail_client,
            &gmail_settings,
            ws,
            account_uuid,
            false,
        )
        .await
    {
        Ok(c) if c.auth_generation == auth_generation => (),
        Ok(_) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(e) => return json_error(mail_error_status(e.code), e.code),
    };
    let owner_scope = match mail_send_owner_scope(&state, m.session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    // Hash the authorization scope; never put email or raw provider IDs in a
    // shared cache scope. Generation distinguishes reauthorizations.
    let cache_scope = hex::encode(Sha256::digest(
        json!([
            m.config.app_id,
            ws,
            account_uuid,
            auth_generation,
            owner_scope
        ])
        .to_string()
        .as_bytes(),
    ));
    let (draft_entries, next_cursor) = if let Some(id) = q.retry_draft_id {
        (vec![(id, None)], None)
    } else {
        let listed = match crate::gmail_mail_ops::authorized_request(
            &state,
            &gmail_settings,
            ws,
            account_uuid,
            &m.account.grant_id,
            Some(auth_generation),
            |token| {
                let state = &state;
                let settings = &gmail_settings;
                let grant = &m.account.grant_id;
                let cursor = q.cursor.as_deref();
                async move {
                    state
                        .gmail_client
                        .list_drafts(settings, grant, &token, cursor, None, Some(25))
                        .await
                }
            },
        )
        .await
        {
            Ok(v) => v,
            Err(e) => return json_error(mail_error_status(e.code), e.code),
        };
        let mut seen = std::collections::HashSet::new();
        let entries = listed
            .drafts
            .into_iter()
            .filter(|item| seen.insert(item.id.clone()))
            .map(|item| {
                (
                    item.id,
                    item.message.map(|m| m.id).filter(|id| valid_id(id)),
                )
            })
            .collect::<Vec<_>>();
        (entries, listed.next_page_token)
    };
    use futures::stream::{self, StreamExt};
    let fetched: Vec<_> = stream::iter(draft_entries.into_iter().map(|(draft_id, message_id)| {
        let state = &state;
        let gmail_settings = &gmail_settings;
        let grant_id = &m.account.grant_id;
        let cache_scope = &cache_scope;
        async move {
            let load = || async {
                let id = &draft_id;
                let draft = crate::gmail_mail_ops::authorized_request(
                    state,
                    gmail_settings,
                    ws,
                    account_uuid,
                    grant_id,
                    Some(auth_generation),
                    |token| async move {
                        state
                            .gmail_client
                            .get_draft_metadata(gmail_settings, grant_id, &token, id)
                            .await
                    },
                )
                .await
                .map_err(DraftSummaryLoadError::Provider)?;
                validate_draft_metadata(&draft, &draft_id, message_id.as_deref())
            };
            let result = if let Some(ref mid) = message_id {
                state
                    .infra
                    .cache
                    .get_or_load(
                        getrich_infra::CachePolicyId::MailDraftSummary,
                        cache_scope,
                        &hex::encode(Sha256::digest(draft_id.as_bytes())),
                        &hex::encode(Sha256::digest(mid.as_bytes())),
                        load,
                    )
                    .await
            } else {
                load().await
            };
            (draft_id, result)
        }
    }))
    .buffered(4)
    .collect()
    .await;
    let mut page = collect_draft_summaries(fetched, next_cursor);
    // The scope must still represent the authorized mailbox after any long
    // request/cache wait. Never return headers from a superseded authorization.
    match gs.resolve_account_identity(&m.account.grant_id).await {
        Ok(Some((w, a, _, status, _, current_generation)))
            if w == ws
                && a == account_uuid
                && status == "active"
                && current_generation == auth_generation => {}
        Ok(_) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
    let local: Vec<_> = page
        .drafts
        .iter()
        .filter_map(|draft| Uuid::parse_str(draft.local_id.as_deref()?).ok())
        .collect();
    let remote: Vec<_> = page.drafts.iter().map(|draft| draft.id.clone()).collect();
    let states = match draft_send_states(&state, &m, &local, &remote).await {
        Ok(states) => states,
        Err(response) => return response,
    };
    for draft in &mut page.drafts {
        let local_id = draft
            .local_id
            .as_deref()
            .and_then(|id| Uuid::parse_str(id).ok());
        let matching = |claim: &&MailDraftSendState| {
            claim.provider_draft_id.as_deref() == Some(draft.id.as_str())
                || local_id == Some(claim.local_draft_id)
        };
        // Metadata cannot prove the full-content revision previously sent.
        // Keep the row but expose its send state; exact decisions require detail.
        if let Some(claim) = states.iter().find(matching) {
            draft.send_state = Some(draft_claim_state(claim));
        }
    }
    json_ok(StatusCode::OK, &page)
}

#[utoipa::path(post, path = "/api/mail/drafts/save", operation_id = "saveMailDraft", params(AccountQuery), request_body = MailDraftWrite,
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
    let _guard = match draft_lock(&m.scope, &key).await {
        Ok(guard) => guard,
        Err(response) => return response,
    };
    let remote_ids: Vec<_> = input.id.iter().cloned().collect();
    match draft_send_states(&state, &m, &[uuid], &remote_ids).await {
        Ok(states) if !states.is_empty() => {
            return json_error(StatusCode::CONFLICT, "mail_draft_send_active");
        }
        Err(response) => return response,
        Ok(_) => {}
    }
    let (_, gmail_settings) = match crate::gmail_mail_ops::load_gmail_settings(&state) {
        Ok(v) => v,
        Err(code) => return json_error(mail_error_status(code), code),
    };
    let Some(ref gs) = m.config.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let (ws, account_uuid, _, _) = match gs.resolve_account_scope(&m.account.grant_id).await {
        Ok(Some(quad)) => quad,
        Ok(None) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    let token = match crate::gmail_mail_ops::access_token_for_account(
        &state,
        &gmail_settings,
        ws,
        account_uuid,
    )
    .await
    {
        Ok(t) => t,
        Err(e) => return json_error(mail_error_status(e.code), e.code),
    };
    let existing_id = input.id.as_deref();
    if let Some(id) = existing_id {
        let current = match state
            .gmail_client
            .get_draft(&gmail_settings, &m.account.grant_id, &token, id)
            .await
        {
            Ok(v) => v,
            Err(e) => return json_error(mail_error_status(e.code), e.code),
        };
        let Some(v) = gmail_draft_to_value(&current) else {
            return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
        };
        if field(&v, "id") != Some(id)
            || local_id(&v) != Some(uuid)
            || !mutable(&v)
            || input.revision.as_deref() != Some(revision(&v).as_str())
        {
            return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
        }
    }
    let mut provider_thread_id: Option<String> = None;
    let mut in_reply_to_hdr: Option<String> = None;
    let mut references_hdr: Option<String> = None;
    let mut extra_headers = vec![("X-GetRich-Draft-Id".to_string(), key.clone())];
    if let (Some(thread), Some(message)) = (input.thread.as_deref(), input.reply_message.as_deref())
    {
        let (provider, pthread) = match resolve_message_ref(
            &m.mail,
            &m.config,
            &m.scope,
            &m.account.grant_id,
            message,
            thread,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => return mail_error_response(e),
        };
        provider_thread_id = Some(pthread);
        extra_headers.push(("X-GetRich-Thread".to_string(), thread.to_string()));
        extra_headers.push(("X-GetRich-Reply-Message".to_string(), message.to_string()));
        let replied_msg = match state
            .gmail_client
            .get_message(
                &gmail_settings,
                &m.account.grant_id,
                &token,
                &provider,
                "metadata",
                getrich_integrations::gmail::RequestPriority::Interactive,
            )
            .await
        {
            Ok(msg) => msg,
            Err(e) => return json_error(mail_error_status(e.code), e.code),
        };
        if let Some(payload) = replied_msg.payload {
            let msg_id_val = payload
                .headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case("Message-ID"))
                .map(|h| h.value.trim().to_string())
                .filter(|s| !s.is_empty());
            let refs_val = payload
                .headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case("References"))
                .map(|h| h.value.trim().to_string())
                .filter(|s| !s.is_empty());
            if let Some(mid_val) = msg_id_val {
                references_hdr = Some(match refs_val {
                    Some(prev) => format!("{prev} {mid_val}"),
                    None => mid_val.clone(),
                });
                in_reply_to_hdr = Some(mid_val);
            }
        }
    }
    let to_contacts = |list: &[MailContact]| -> Vec<(Option<String>, String)> {
        list.iter()
            .map(|c| {
                let name = c.name.trim();
                (
                    (!name.is_empty()).then(|| name.to_string()),
                    c.email.clone(),
                )
            })
            .collect()
    };
    let draft_from_email = input
        .content
        .from_email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&m.account.email)
        .to_string();
    let (mut draft_from_name, mut draft_reply_to) = crate::gmail_mail_ops::sender_identity_headers(
        None,
        &m.account.sender_name,
        &m.account.reply_to,
    );
    if !draft_from_email.eq_ignore_ascii_case(&m.account.email) {
        let Some(gmail_store) = state.gmail_store.as_ref() else {
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_not_connected");
        };
        let Some((ws, account_uuid, _, _, _, _)) = gmail_store
            .resolve_account_identity(&m.account.grant_id)
            .await
            .ok()
            .flatten()
        else {
            return json_error(StatusCode::BAD_REQUEST, "mail_not_connected");
        };
        let aliases =
            match crate::gmail_mail_ops::fetch_gmail_aliases(&state, &m.account, ws, account_uuid)
                .await
            {
                Ok(res) => res,
                Err(err) => return json_error(mail_error_status(err.code), err.code),
            };
        let Some(profile) = aliases
            .send_as_profiles
            .into_iter()
            .find(|p| !p.is_primary && p.email.eq_ignore_ascii_case(&draft_from_email))
        else {
            return json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft");
        };
        (draft_from_name, draft_reply_to) = crate::gmail_mail_ops::sender_identity_headers(
            Some(&profile),
            &m.account.sender_name,
            &m.account.reply_to,
        );
    }
    let draft_rfc_msgid = format!("draft-{}@getrich.local", uuid.simple());
    let (_raw_bytes, raw_base64url) = match build_outbound_mime_with_headers(
        &OutboundMimeSpec {
            from_name: draft_from_name,
            from_email: draft_from_email.clone(),
            reply_to: draft_reply_to,
            to: to_contacts(&input.content.to),
            cc: to_contacts(&input.content.cc),
            bcc: to_contacts(&input.content.bcc),
            subject: input.content.subject.clone(),
            body_html: text_to_provider(&input.content.text),
            body_text: Some(input.content.text.clone()),
            rfc_message_id: draft_rfc_msgid.clone(),
            in_reply_to: in_reply_to_hdr,
            references: references_hdr,
            attachments: Vec::new(),
        },
        &extra_headers,
    ) {
        Ok(m) => m,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft"),
    };
    let content_digest = {
        let canonical = serde_json::json!({
            "fromEmail": &draft_from_email,
            "to": &input.content.to,
            "cc": &input.content.cc,
            "bcc": &input.content.bcc,
            "subject": &input.content.subject,
            "text": &input.content.text,
            "thread": &input.thread,
            "replyMessage": &input.reply_message,
        });
        hex::encode(Sha256::digest(canonical.to_string().as_bytes()))
    };
    let mut target_existing_id = existing_id.map(str::to_string);
    if target_existing_id.is_none()
        && let Ok(Some((mapped_id, _mapped_digest, mapped_rev))) =
            gs.get_draft_mapping(ws, account_uuid, uuid).await
    {
        match state
            .gmail_client
            .get_draft(&gmail_settings, &m.account.grant_id, &token, &mapped_id)
            .await
        {
            Ok(remote) => {
                let remote_rev = gmail_draft_revision(&remote);
                if remote_rev.as_deref() != Some(mapped_rev.as_str()) {
                    return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
                }
                target_existing_id = Some(mapped_id);
            }
            Err(e) if e.kind == getrich_integrations::gmail::types::GmailErrorKind::NotFound => {
                let _ = gs.delete_draft_mapping(ws, account_uuid, uuid).await;
            }
            Err(e) => return json_error(mail_error_status(e.code), e.code),
        }
    }
    if target_existing_id.is_none() {
        let listed = match state
            .gmail_client
            .list_drafts(
                &gmail_settings,
                &m.account.grant_id,
                &token,
                None,
                Some(&format!("rfc822msgid:<{draft_rfc_msgid}>")),
                Some(5),
            )
            .await
        {
            Ok(l) => l,
            Err(e) => return json_error(mail_error_status(e.code), e.code),
        };
        if listed.drafts.len() > 1 {
            return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
        }
        if let Some(found) = listed.drafts.into_iter().next() {
            let remote = match state
                .gmail_client
                .get_draft(&gmail_settings, &m.account.grant_id, &token, &found.id)
                .await
            {
                Ok(r) => r,
                Err(e) => return json_error(mail_error_status(e.code), e.code),
            };
            let Some(rv) = gmail_draft_to_value(&remote) else {
                return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
            };
            if local_id(&rv) != Some(uuid) || !mutable(&rv) {
                return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
            }
            // Do not blindly overwrite a remote draft whose attachments/content were edited externally.
            let remote_has_attachments = remote
                .message
                .as_ref()
                .map(|msg| {
                    !getrich_integrations::gmail::parse_gmail_message(msg)
                        .attachments
                        .is_empty()
                })
                .unwrap_or(false);
            if remote_has_attachments {
                return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
            }
            let rev_str = revision(&rv);
            let _ = gs
                .upsert_draft_mapping(ws, account_uuid, uuid, &found.id, &content_digest, &rev_str)
                .await;
            if let Some(draft) = view(&rv, &HashMap::new()) {
                return json_ok(StatusCode::OK, &draft);
            }
            return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
        }
    }
    let saved = match target_existing_id.as_deref() {
        Some(id) => {
            state
                .gmail_client
                .update_draft(
                    &gmail_settings,
                    &m.account.grant_id,
                    &token,
                    id,
                    &raw_base64url,
                    provider_thread_id.as_deref(),
                )
                .await
        }
        None => {
            state
                .gmail_client
                .create_draft(
                    &gmail_settings,
                    &m.account.grant_id,
                    &token,
                    &raw_base64url,
                    provider_thread_id.as_deref(),
                )
                .await
        }
    };
    match saved {
        Ok(d) => {
            let hydrated = if d
                .message
                .as_ref()
                .and_then(|msg| msg.payload.as_ref())
                .is_some()
            {
                d
            } else {
                match state
                    .gmail_client
                    .get_draft(&gmail_settings, &m.account.grant_id, &token, &d.id)
                    .await
                {
                    Ok(full) => full,
                    Err(e) => return json_error(mail_error_status(e.code), e.code),
                }
            };
            match gmail_draft_to_value(&hydrated).filter(|v| local_id(v) == Some(uuid)) {
                Some(v) => {
                    let rev_str = revision(&v);
                    let _ = gs
                        .upsert_draft_mapping(
                            ws,
                            account_uuid,
                            uuid,
                            &hydrated.id,
                            &content_digest,
                            &rev_str,
                        )
                        .await;
                    match view(&v, &HashMap::new()) {
                        Some(draft) => json_ok(StatusCode::OK, &draft),
                        None => json_error(StatusCode::BAD_GATEWAY, "invalid_response"),
                    }
                }
                None => json_error(StatusCode::BAD_GATEWAY, "invalid_response"),
            }
        }
        Err(e) => json_error(mail_error_status(e.code), e.code),
    }
}

pub(crate) async fn draft_lock(
    scope: &str,
    id: &str,
) -> Result<tokio::sync::OwnedMutexGuard<()>, Response> {
    let lock = {
        let mut locks = DRAFT_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        locks.retain(|_, weak| weak.strong_count() > 0);
        let key = (scope.to_owned(), id.to_owned());
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            lock
        } else {
            if locks.len() >= MAX_DRAFT_LOCK_KEYS {
                return Err(json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "mail_draft_busy",
                ));
            }
            let lock = Arc::new(Mutex::new(()));
            locks.insert(key, Arc::downgrade(&lock));
            lock
        }
    };
    tokio::time::timeout(Duration::from_secs(5), lock.lock_owned())
        .await
        .map_err(|_| json_error(StatusCode::CONFLICT, "mail_draft_busy"))
}

#[utoipa::path(post, path = "/api/mail/drafts/discard", operation_id = "discardMailDraft", params(AccountQuery), request_body = MailDraftDiscard,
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
    let (_, gmail_settings) = match crate::gmail_mail_ops::load_gmail_settings(&state) {
        Ok(v) => v,
        Err(code) => return json_error(mail_error_status(code), code),
    };
    let Some(ref gs) = m.config.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let (ws, account_uuid, _, _) = match gs.resolve_account_scope(&m.account.grant_id).await {
        Ok(Some(quad)) => quad,
        Ok(None) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    let generation = match crate::gmail_mail_ops::mutation_generation(&state, &m.account).await {
        Ok(value) => value,
        Err(error) => return json_error(mail_error_status(error.code), error.code),
    };
    let read_current = || {
        let state = &state;
        let settings = &gmail_settings;
        let grant = &m.account.grant_id;
        let id = &input.id;
        crate::gmail_mail_ops::authorized_request(
            state,
            settings,
            ws,
            account_uuid,
            grant,
            Some(generation),
            move |token| async move {
                state
                    .gmail_client
                    .get_draft(settings, grant, &token, id)
                    .await
            },
        )
    };
    let current = match read_current().await {
        Ok(v) => v,
        Err(e) if e.code == "provider_not_found" => {
            return json_ok(StatusCode::OK, &MailDraftDiscarded { discarded: true });
        }
        Err(e) => return json_error(mail_error_status(e.code), e.code),
    };
    let Some(current_val) = gmail_draft_to_value(&current) else {
        return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
    };
    let Some(key) = local_id(&current_val) else {
        return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
    };
    let _guard = match draft_lock(&m.scope, &key.to_string()).await {
        Ok(guard) => guard,
        Err(response) => return response,
    };
    // Initial provider read is only used to identify the lock. Re-read
    // after admission because autosave could have committed a newer revision.
    let current = match read_current().await {
        Ok(v) => v,
        Err(e) if e.code == "provider_not_found" => {
            return json_ok(StatusCode::OK, &MailDraftDiscarded { discarded: true });
        }
        Err(e) => return json_error(mail_error_status(e.code), e.code),
    };
    let Some(current_val) = gmail_draft_to_value(&current) else {
        return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
    };
    if local_id(&current_val) != Some(key) {
        return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
    }
    match draft_send_states(&state, &m, &[key], std::slice::from_ref(&input.id)).await {
        Ok(states) if !states.is_empty() => {
            return json_error(StatusCode::CONFLICT, "mail_draft_send_active");
        }
        Err(response) => return response,
        Ok(_) => {}
    }
    if field(&current_val, "id") != Some(input.id.as_str())
        || !mutable(&current_val)
        || revision(&current_val) != input.revision
    {
        return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
    }
    let owner_scope = match mail_send_owner_scope(&state, m.session.as_ref()) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    // Worker obtains the exact same lock independently and checks revision
    // again. Leaving the request cannot cancel the durable intent.
    drop(_guard);
    match crate::gmail_mail_ops::submit_mutation(
        &state,
        &m.account,
        &gmail_settings,
        generation,
        &owner_scope,
        None,
        vec![crate::gmail_mail_ops::MutationStep::DiscardDraft {
            id: input.id,
            local_id: key,
            revision: input.revision,
            owner_scope: owner_scope.clone(),
        }],
    )
    .await
    {
        Ok(()) => json_ok(StatusCode::OK, &MailDraftDiscarded { discarded: true }),
        Err(e) => json_error(mail_error_status(e.code), e.code),
    }
}

fn discard_revision_matches(value: &Value, id: &str, key: Uuid, expected_revision: &str) -> bool {
    field(value, "id") == Some(id)
        && local_id(value) == Some(key)
        && mutable(value)
        && revision(value) == expected_revision
}

/// Revalidate the immutable intent against the current provider draft on every
/// attempt, even after a timeout. Never delete a newer externally edited draft.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn perform_durable_discard(
    state: &AppState,
    settings: &getrich_integrations::gmail::types::GmailSettings,
    grant_id: &str,
    token: &str,
    id: &str,
    key: Uuid,
    expected_revision: &str,
    owner_scope: &str,
) -> Result<(), getrich_integrations::gmail::types::GmailError> {
    use getrich_integrations::gmail::types::{GmailError, GmailErrorKind};
    let fail = |code| {
        GmailError::new(
            GmailErrorKind::Unavailable,
            code,
            "Draft discard could not be confirmed",
        )
    };
    let mail = state.mail.as_ref().ok_or_else(|| fail("storage_error"))?;
    let scope = mail.opaque_handle(&["scope", &settings.client_id, grant_id]);
    let _guard = draft_lock(&scope, &key.to_string())
        .await
        .map_err(|_| fail("mail_draft_busy"))?;
    let queue = mail_send_queue(mail.archive.as_ref().ok_or_else(|| fail("storage_error"))?)
        .map_err(|_| fail("storage_error"))?;
    let states = queue
        .mail_draft_send_states(
            owner_scope,
            &settings.client_id,
            "google",
            grant_id,
            &[key],
            &[id.to_owned()],
        )
        .await
        .map_err(|_| fail("storage_error"))?;
    if !states.is_empty() {
        return Err(fail("mail_draft_conflict"));
    }
    let current = match state
        .gmail_client
        .get_draft(settings, grant_id, token, id)
        .await
    {
        Ok(value) => value,
        Err(error) if error.code == "provider_not_found" => return Ok(()),
        Err(error) => return Err(error),
    };
    let value = gmail_draft_to_value(&current).ok_or_else(|| fail("mail_draft_conflict"))?;
    if !discard_revision_matches(&value, id, key, expected_revision) {
        return Err(fail("mail_draft_conflict"));
    }
    match state
        .gmail_client
        .delete_draft(settings, grant_id, token, id)
        .await
    {
        Err(error) if error.code == "provider_not_found" => Ok(()),
        other => other,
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

#[utoipa::path(get, path = "/api/mail/drafts/version", operation_id = "readMailDraftVersion", params(DraftVersionQuery),
    responses((status = 200, body = DraftVersion), (status = "4XX", body = getrich_core::contracts::ApiErrorResponse), (status = "5XX", body = getrich_core::contracts::ApiErrorResponse)))]
pub async fn read_draft_version(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<DraftVersionQuery>,
) -> Response {
    match read_authoritative_draft(&state, &headers, &uri, q).await {
        Ok((_, value)) => json_ok(
            StatusCode::OK,
            &DraftVersion {
                revision: revision(&value),
                read_only: !mutable(&value),
            },
        ),
        Err(response) => response,
    }
}

#[utoipa::path(get, path = "/api/mail/drafts/detail", operation_id = "getMailDraft", params(DraftVersionQuery),
    responses((status = 200, body = MailDraft), (status = "4XX", body = getrich_core::contracts::ApiErrorResponse), (status = "5XX", body = getrich_core::contracts::ApiErrorResponse)))]
pub async fn read_draft(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<DraftVersionQuery>,
) -> Response {
    let (m, value) = match read_authoritative_draft(&state, &headers, &uri, q).await {
        Ok(v) => v,
        Err(response) => return response,
    };
    let Some(mut draft) = view(&value, &HashMap::new()) else {
        return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
    };
    let local = local_id(&value).into_iter().collect::<Vec<_>>();
    let states = match draft_send_states(&state, &m, &local, std::slice::from_ref(&draft.id)).await
    {
        Ok(states) => states,
        Err(response) => return response,
    };
    if let Some(claim) = states.iter().find(|claim| {
        claim.provider_draft_id.as_deref() == Some(draft.id.as_str())
            || local.first() == Some(&claim.local_draft_id)
    }) {
        draft.read_only = true;
        draft.send_state = Some(draft_claim_state(claim));
    }
    json_ok(StatusCode::OK, &draft)
}

async fn read_authoritative_draft(
    state: &AppState,
    headers: &HeaderMap,
    uri: &Uri,
    q: DraftVersionQuery,
) -> Result<(DraftMailbox, Value), Response> {
    if !valid_id(&q.id) {
        return Err(json_error(StatusCode::BAD_REQUEST, "invalid_mail_draft"));
    }
    let m = mailbox(state, headers, uri, "GET", q.account).await?;
    let (_, gmail_settings) = crate::gmail_mail_ops::load_gmail_settings(state)
        .map_err(|code| json_error(mail_error_status(code), code))?;
    let gs = m
        .config
        .gmail_store
        .as_ref()
        .ok_or_else(|| json_error(StatusCode::CONFLICT, "mail_not_connected"))?;
    let (ws, account_uuid, _, _) = gs
        .resolve_account_scope(&m.account.grant_id)
        .await
        .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"))?
        .ok_or_else(|| json_error(StatusCode::CONFLICT, "mail_not_connected"))?;
    let draft = crate::gmail_mail_ops::authenticated_read(
        state,
        &gmail_settings,
        ws,
        account_uuid,
        &m.account.grant_id,
        |token| {
            let settings = &gmail_settings;
            let grant = &m.account.grant_id;
            let id = &q.id;
            async move {
                state
                    .gmail_client
                    .get_draft(settings, grant, &token, id)
                    .await
            }
        },
    )
    .await
    .map_err(|e| json_error(mail_error_status(e.code), e.code))?;
    let value = gmail_draft_to_value(&draft)
        .filter(|value| field(value, "id") == Some(q.id.as_str()))
        .ok_or_else(|| json_error(StatusCode::BAD_GATEWAY, "invalid_response"))?;
    Ok((m, value))
}

#[cfg(test)]
mod draft_lock_regression {
    use super::*;

    #[test]
    fn metadata_summary_carries_no_content_revision_or_attachment_claim() {
        let draft: DraftResource = serde_json::from_value(json!({
            "id":"draft-1",
            "message":{"id":"msg-1","labelIds":["DRAFT"],"payload":{
                "headers":[{"name":"Subject","value":"Preview"},
                {"name":"To","value":"Recipient <recipient@example.test>"}]
            }}
        }))
        .unwrap();
        let row = draft_summary(&draft, "draft-1").unwrap();
        let json = serde_json::to_value(row).unwrap();
        assert_eq!(json["subject"], "Preview");
        assert_eq!(json["to"][0]["email"], "recipient@example.test");
        assert!(!json.as_object().unwrap().contains_key("revision"));
        assert!(!json.as_object().unwrap().contains_key("content"));
        assert!(!json.as_object().unwrap().contains_key("hasAttachments"));
        assert!(draft_summary(&draft, "different-draft").is_none());
    }

    #[test]
    fn draft_metadata_replacement_and_partial_page_do_not_poison_other_versions() {
        use getrich_integrations::gmail::types::{GmailError, GmailErrorKind};
        let draft = |id: &str, message_id: &str, subject: &str| -> DraftResource {
            serde_json::from_value(json!({
                "id":id,
                "message":{"id":message_id,"labelIds":["DRAFT"],"payload":{
                    "headers":[{"name":"Subject","value":subject}]
                }}
            }))
            .unwrap()
        };
        let unchanged = validate_draft_metadata(&draft("a", "m1", "first"), "a", Some("m1"));
        let replaced = validate_draft_metadata(&draft("b", "m3", "new"), "b", Some("m2"));
        assert!(unchanged.is_ok());
        assert!(matches!(
            replaced,
            Err(DraftSummaryLoadError::Superseded(_))
        ));
        let unavailable = Err(DraftSummaryLoadError::Provider(GmailError::new(
            GmailErrorKind::RateLimited,
            "provider_limit",
            "fixture",
        )));
        let removed = Err(DraftSummaryLoadError::Provider(GmailError::new(
            GmailErrorKind::NotFound,
            "provider_not_found",
            "fixture",
        )));
        let page = collect_draft_summaries(
            vec![
                ("a".into(), unchanged),
                ("b".into(), replaced),
                ("c".into(), unavailable),
                ("d".into(), removed),
            ],
            Some("next-page".into()),
        );
        assert_eq!(page.next_cursor.as_deref(), Some("next-page"));
        assert_eq!(page.incomplete_draft_ids, vec!["c"]);
        assert_eq!(
            page.drafts
                .iter()
                .map(|r| r.subject.as_str())
                .collect::<Vec<_>>(),
            vec!["first", "new"]
        );
        let retry = collect_draft_summaries(
            vec![(
                "c".into(),
                validate_draft_metadata(&draft("c", "m4", "recovered"), "c", None),
            )],
            None,
        );
        assert!(retry.incomplete_draft_ids.is_empty());
        assert_eq!(retry.drafts[0].subject, "recovered");
    }

    #[tokio::test]
    async fn draft_cache_reuses_only_same_observed_version_and_scope() {
        use getrich_infra::{CachePolicyId, InfraRuntime, RedisConfig, RedisMode};
        let Ok(url) = std::env::var("GETRICH_TEST_REDIS_URL") else {
            assert_ne!(
                std::env::var("GETRICH_REQUIRE_LIVE_REDIS").ok().as_deref(),
                Some("1")
            );
            return;
        };
        let infra = InfraRuntime::from_config(RedisConfig {
            mode: RedisMode::Hybrid,
            url: Some(url),
            environment: format!("draft_test_{}", Uuid::new_v4().simple()),
            ..Default::default()
        })
        .await;
        assert!(infra.client.ping().await);
        let draft = |mid: &str, subject: &str| -> DraftResource {
            serde_json::from_value(json!({"id":"draft1","message":{
                "id":mid,"labelIds":["DRAFT"],"payload":{"headers":[{"name":"Subject","value":subject}]}
            }})).unwrap()
        };
        let load = |scope: &'static str, version: &'static str, label: &'static str| {
            let cache = &infra.cache;
            async move {
                cache
                    .get_or_load(
                        CachePolicyId::MailDraftSummary,
                        scope,
                        "draft1",
                        version,
                        || async {
                            validate_draft_metadata(&draft(version, label), "draft1", Some(version))
                        },
                    )
                    .await
                    .ok()
                    .unwrap()
                    .subject
            }
        };
        assert_eq!(load("owner-a-gen1", "m1", "original").await, "original");
        // Cache writes occur independently; wait only for the disposable test
        // observation, not production reads. Poll until its writeback completes.
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(
            load("owner-a-gen1", "m1", "must-not-refetch").await,
            "original"
        );
        assert_eq!(
            load("owner-a-gen1", "m2", "replacement").await,
            "replacement"
        );
        assert_eq!(
            load("owner-b-gen1", "m1", "other owner").await,
            "other owner"
        );
        assert_eq!(
            load("owner-a-gen2", "m1", "new authorization").await,
            "new authorization"
        );
        let replaced = infra
            .cache
            .get_or_load(
                CachePolicyId::MailDraftSummary,
                "owner-a-gen1",
                "draft1",
                "old-version",
                || async {
                    validate_draft_metadata(&draft("m3", "raced"), "draft1", Some("old-version"))
                },
            )
            .await;
        assert!(matches!(
            replaced,
            Err(DraftSummaryLoadError::Superseded(_))
        ));
        assert_eq!(
            load("owner-a-gen1", "old-version", "correct immutable version").await,
            "correct immutable version"
        );
    }

    #[tokio::test]
    async fn discard_rejects_newer_revision_saved_while_waiting_for_lock() {
        let scope = Uuid::new_v4().to_string();
        let key = Uuid::new_v4();
        let original =
            json!({"id":"remote","body":"old","metadata":{"key1":format!("getrich-draft:{key}")}});
        let expected = revision(&original);
        let shared = Arc::new(tokio::sync::Mutex::new(original));
        let saving = draft_lock(&scope, &key.to_string())
            .await
            .unwrap_or_else(|_| panic!("save lock"));
        let worker = {
            let scope = scope.clone();
            let shared = Arc::clone(&shared);
            tokio::spawn(async move {
                let _discard = draft_lock(&scope, &key.to_string())
                    .await
                    .unwrap_or_else(|_| panic!("discard lock"));
                let latest = shared.lock().await;
                discard_revision_matches(&latest, "remote", key, &expected)
            })
        };
        shared.lock().await["body"] = json!("newer content");
        drop(saving);
        assert!(
            !worker.await.unwrap(),
            "discard of stale revision must conflict"
        );
    }

    #[tokio::test]
    async fn unrelated_drafts_do_not_share_locks_and_same_draft_is_serialized() {
        let scope = Uuid::new_v4().to_string();
        let first = draft_lock(&scope, "first")
            .await
            .unwrap_or_else(|_| panic!("first lock"));
        let unrelated =
            tokio::time::timeout(Duration::from_millis(100), draft_lock(&scope, "second"))
                .await
                .expect("different draft must not wait")
                .unwrap_or_else(|_| panic!("second lock"));
        assert!(
            tokio::time::timeout(Duration::from_millis(30), draft_lock(&scope, "first"))
                .await
                .is_err()
        );
        drop(first);
        let same = draft_lock(&scope, "first")
            .await
            .unwrap_or_else(|_| panic!("reopen lock"));
        drop((unrelated, same));
    }
}
