use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::Response;
use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};
use chrono::Utc;
use getrich_core::contracts::{
    AccountQuery, BaseThread, DesktopMailSyncItem, DesktopMailSyncQuery, DesktopMailSyncResponse,
    MailAccountsResponse, MailArchivedResponse, MailAttachmentMeta, MailAttachmentQuery,
    MailConnectionCheckResponse, MailConnectionTestResponse, MailContact, MailContactPictureQuery,
    MailContactPictureResponse, MailDisconnectRequest, MailDisconnectedResponse, MailHealthState,
    MailInboxQuery, MailInboxResponse, MailInlineImageQuery, MailInlineImageResponse,
    MailMessageDetail, MailMessageQuery, MailMessageReadQuery, MailMessageResponse,
    MailNotificationPreviewResponse, MailPreviewItem, MailSendRequest, MailSenderDefaults,
    MailSenderDefaultsPatch, MailSenderNameRequest, MailSenderNameResponse, MailSentResponse,
    MailSidebarCountsResponse, MailSignatureRequest, MailSignatureResponse, MailSpammedResponse,
    MailStarRequest, MailStarResponse, MailSyncBatchItem, MailSyncBatchQuery,
    MailSyncBatchResponse, MailSyncStatus, MailThread, MailThreadActionRequest,
    MailThreadCacheMode, MailThreadQuery, MailThreadResponse, MailThreadRouteQuery,
    MailThreadRouteResponse, MailTotalCountResponse, MailTrackingQuery, MailTrackingResponse,
    MailTrackingState, MailTrashRequest, MailTrashResponse, MailUnreadCountResponse,
    MailUnreadRequest, MailUnreadResponse, MailView, MailWebhookStatusResponse,
};
use getrich_core::crypto::CredentialCrypto;
use getrich_core::navigation::is_mail_thread_id;
use getrich_core::validation::{is_inline_only_mail_part_with_mime, is_valid_content_id};
use getrich_db::gmail::{PostgresGmailStore, StoredGmailAccount};
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};

use crate::auth::{check_same_origin, resolve_allowed_origin};
use crate::routes::{apply_api_headers, is_json_content_type, json_error, json_ok};
use crate::state::{AppState, HandleEntry, MailRuntime};

pub(crate) const MAX_MAIL_SEND_BYTES: usize = 2_900_000;
const MAX_BODY_BYTES: usize = 8192;
const MAX_MAIL_SIGNATURE_BYTES: usize = 4096;
const MAX_MAIL_SIGNATURE_JSON_BYTES: usize = MAX_MAIL_SIGNATURE_BYTES * 6 + 64;
const HANDLE_TTL_MS: i64 = 15 * 60_000;
const INBOX_PAGE_SIZE: usize = 50;

static REQUEST_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{8,128}$").unwrap());
static EMAIL_ADDR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;.]+$").unwrap());
static MIME_TYPE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\w.+-]+\/[\w.+-]+$").unwrap());

fn valid_mailbox_sender_name(name: &str) -> bool {
    name.chars().count() <= 100 && !name.chars().any(char::is_control)
}

fn valid_mailbox_address(email: &str) -> bool {
    email.len() <= 320 && !email.chars().any(char::is_control) && EMAIL_ADDR_RE.is_match(email)
}

#[derive(Debug, Clone)]
pub struct MailError {
    pub code: &'static str,
    pub retry_after: Option<u64>,
}

impl MailError {
    pub fn new(code: &'static str, retry_after: Option<u64>) -> Self {
        Self { code, retry_after }
    }
}

pub fn mail_error_status(code: &'static str) -> StatusCode {
    match code {
        "invalid_input"
        | "invalid_mail_input"
        | "invalid_mail_draft"
        | "mail_recipient_visibility_conflict" => StatusCode::BAD_REQUEST,
        "provider_not_found" | "mail_draft_not_found" | "missing_route" => StatusCode::NOT_FOUND,
        "mail_cursor_expired" => StatusCode::GONE,
        "mail_not_connected"
        | "integration_disabled"
        | "mail_reauth_required"
        | "mail_send_blocked"
        | "mail_send_conflict"
        | "mail_tracking_unavailable"
        | "mail_draft_conflict"
        | "identity_changed_reauth_required"
        | "mail_draft_send_active"
        | "mail_draft_busy"
        | "mail_mutation_busy"
        | "mail_mutation_pending"
        | "mail_mutation_partial"
        | "mail_body_changed" => StatusCode::CONFLICT,
        "provider_limit" | "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "provider_auth" => StatusCode::UNAUTHORIZED,
        "mail_size_limit" => StatusCode::PAYLOAD_TOO_LARGE,
        "attachment_preview_unavailable" => StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "attachment_preview_timeout" => StatusCode::GATEWAY_TIMEOUT,
        "attachment_preview_busy" | "attachment_preview_failed" => StatusCode::SERVICE_UNAVAILABLE,
        "invalid_response" => StatusCode::BAD_GATEWAY,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

pub fn mail_error_response(error: MailError) -> Response {
    let mut res = json_error(mail_error_status(error.code), error.code);
    if let Some(secs) = error.retry_after
        && let Ok(val) = HeaderValue::from_str(&secs.to_string())
    {
        res.headers_mut().insert(header::RETRY_AFTER, val);
    }
    res
}

#[derive(Clone)]
pub struct LoadedMailConfig {
    pub app_id: String,
    pub region: &'static str,
    pub enabled: bool,
    pub sync_enabled: bool,
    pub tracking_enabled: bool,
    pub gmail_store: Option<PostgresGmailStore>,
    pub accounts: Vec<StoredGmailAccount>,
}

pub(super) fn account_opaque_id(
    crypto: Option<&CredentialCrypto>,
    _mail: &MailRuntime,
    _app_id: &str,
    grant_id: &str,
) -> String {
    crate::gmail_mail_ops::gmail_account_opaque_id(crypto, grant_id)
}

async fn load_current_mail_config(state: &AppState) -> Result<Option<LoadedMailConfig>, Response> {
    let Some(admin) = state.integrations.as_ref() else {
        return Ok(None);
    };
    let Some(saved) = admin.gmail.borrow().clone() else {
        return Ok(None);
    };
    let accounts = if let Some(ref gs) = state.gmail_store {
        gs.list_accounts()
            .await
            .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"))?
    } else {
        Vec::new()
    };
    Ok(Some(LoadedMailConfig {
        app_id: saved.client_id,
        region: "google",
        enabled: saved.enabled,
        sync_enabled: saved.sync_enabled,
        tracking_enabled: saved.tracking_enabled,
        gmail_store: state.gmail_store.clone(),
        accounts,
    }))
}

pub(super) async fn guard_mail_request(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<(Arc<MailRuntime>, LoadedMailConfig), Response> {
    guard_mail_request_with_session(state, headers, method, uri)
        .await
        .map(|(mail, cfg, _)| (mail, cfg))
}

pub(super) async fn guard_mail_request_with_session(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<
    (
        Arc<MailRuntime>,
        LoadedMailConfig,
        Option<crate::auth::SessionEntry>,
    ),
    Response,
> {
    let Some(origin) = resolve_allowed_origin(headers, &state.config) else {
        return Err(json_error(StatusCode::FORBIDDEN, "forbidden"));
    };
    let session = if method != "GET" || state.sessions.as_ref().is_some_and(|s| s.is_configured()) {
        let tok = state
            .sessions
            .as_ref()
            .and_then(|s| s.read_session_cookie(headers));
        Some(super::account::require_admin_access_session(state, tok.as_deref()).await?)
    } else {
        None
    };
    if !check_same_origin(headers, method, &origin) {
        return Err(json_error(StatusCode::FORBIDDEN, "forbidden"));
    }
    if headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) != Some("same-origin") {
        return Err(json_error(StatusCode::FORBIDDEN, "forbidden"));
    }
    let Some(mail) = state.mail.as_ref() else {
        return Err(json_error(StatusCode::NOT_FOUND, "missing_route"));
    };
    // Check no duplicate query keys
    if let Some(q) = uri.query() {
        let mut keys = HashSet::new();
        for pair in q.split('&').filter(|s| !s.is_empty()) {
            let k = pair.split('=').next().unwrap_or("");
            if !keys.insert(k) {
                return Err(json_error(StatusCode::BAD_REQUEST, "invalid_input"));
            }
        }
    }
    let cfg = match load_current_mail_config(state).await {
        Ok(Some(c)) => c,
        Ok(None) => return Err(json_error(StatusCode::CONFLICT, "mail_not_connected")),
        Err(err) => return Err(err),
    };
    Ok((mail.clone(), cfg, session))
}

async fn load_accounts_full(cfg: &LoadedMailConfig) -> Result<Vec<StoredGmailAccount>, Response> {
    if let Some(ref gs) = cfg.gmail_store {
        gs.list_accounts()
            .await
            .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"))
    } else {
        Ok(cfg.accounts.clone())
    }
}

pub(super) async fn resolve_scoped_account(
    state: &AppState,
    mail: &MailRuntime,
    cfg: &LoadedMailConfig,
    account_id: &str,
) -> Result<(StoredGmailAccount, String), Response> {
    let accounts = load_accounts_full(cfg).await?;
    for acc in accounts {
        let local_id = account_opaque_id(state.crypto.as_ref(), mail, &cfg.app_id, &acc.grant_id);
        if local_id == account_id {
            let scope = mail.opaque_handle(&["scope", &cfg.app_id, &acc.grant_id]);
            return Ok((acc, scope));
        }
    }
    Err(json_error(StatusCode::CONFLICT, "mail_not_connected"))
}

pub(super) async fn resolve_crm_mail_account_id(
    state: &AppState,
    account_id: &str,
) -> Option<String> {
    let mail = state.mail.as_ref()?;
    let cfg = load_current_mail_config(state).await.ok().flatten()?;
    if !cfg.enabled {
        return None;
    }
    if let Ok((acc, _)) = resolve_scoped_account(state, mail, &cfg, account_id).await {
        return Some(acc.grant_id);
    }
    let accounts = load_accounts_full(&cfg).await.ok()?;
    accounts
        .into_iter()
        .find(|acc| acc.grant_id == account_id)
        .map(|acc| acc.grant_id)
}

pub(super) fn rewrite_crm_mail_threads(
    crypto: Option<&CredentialCrypto>,
    threads: &mut [getrich_core::crm_contracts::CrmMailThreadItem],
) {
    for item in threads {
        item.account_id = crate::gmail_mail_ops::gmail_account_opaque_id(crypto, &item.account_id);
    }
}

pub(super) async fn rewrite_crm_mail_files(
    state: &AppState,
    files: &mut [getrich_core::crm_contracts::CrmFileDto],
) {
    let Some(mail) = state.mail.as_ref() else {
        return;
    };
    let Ok(Some(cfg)) = load_current_mail_config(state).await else {
        return;
    };
    let app_id = &cfg.app_id;
    let encode =
        |raw: &str| url::form_urlencoded::byte_serialize(raw.as_bytes()).collect::<String>();
    for file in files {
        if file.source_channel != "email" {
            continue;
        }
        let (Some(raw_account), Some(raw_thread), Some(raw_msg)) = (
            file.account_id.as_deref(),
            file.source_ref.as_deref(),
            file.message_id.as_deref(),
        ) else {
            continue;
        };
        let Some(raw_att) = file
            .id
            .strip_prefix("mail:")
            .and_then(|rest| rest.strip_prefix(raw_msg))
            .and_then(|rest| rest.strip_prefix(':'))
        else {
            continue;
        };
        let opaque_account = account_opaque_id(state.crypto.as_ref(), mail, app_id, raw_account);
        let scope = mail.opaque_handle(&["scope", app_id, raw_account]);
        let opaque_msg = mail.opaque_handle(&["message", &scope, raw_msg]);
        let opaque_att = mail.opaque_handle(&["attachment", &scope, raw_msg, raw_att]);
        file.download_url = format!(
            "/api/mail/attachment?account={}&thread={}&message={}&attachment={}",
            encode(&opaque_account),
            encode(raw_thread),
            encode(&opaque_msg),
            encode(&opaque_att),
        );
    }
}

pub(super) fn parse_mail_body<T: serde::de::DeserializeOwned>(
    headers: &HeaderMap,
    body: &Bytes,
    limit: usize,
    error_code: &str,
) -> Result<T, Response> {
    if !is_json_content_type(headers) {
        return Err(json_error(StatusCode::BAD_REQUEST, error_code));
    }
    if body.len() > limit {
        let code = if limit == MAX_MAIL_SEND_BYTES {
            "mail_size_limit"
        } else {
            error_code
        };
        let status = if code == "mail_size_limit" {
            StatusCode::PAYLOAD_TOO_LARGE
        } else {
            StatusCode::BAD_REQUEST
        };
        return Err(json_error(status, code));
    }
    serde_json::from_slice::<T>(body).map_err(|_| json_error(StatusCode::BAD_REQUEST, error_code))
}

pub(super) fn trunc_text(val: Option<&Value>, max_chars: usize) -> String {
    val.and_then(|v| v.as_str())
        .map(|s| s.chars().take(max_chars).collect())
        .unwrap_or_default()
}

pub(super) fn valid_ts(val: Option<&Value>) -> Option<u64> {
    val.and_then(|v| v.as_u64())
        .filter(|&v| v > 0 && v < 253_402_300_800)
}

pub(super) fn parse_contacts(val: Option<&Value>, max: usize) -> Vec<MailContact> {
    val.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(max)
                .filter_map(|item| {
                    let name = trunc_text(item.get("name"), 400);
                    let email = trunc_text(item.get("email"), 320);
                    if name.is_empty() && email.is_empty() {
                        None
                    } else {
                        Some(MailContact { name, email })
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn parse_participant_lists(val: Option<&Value>, max: usize) -> Vec<MailContact> {
    let Some(lists) = val.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for list in lists {
        for contact in parse_contacts(Some(list), max) {
            let key = if !contact.email.is_empty() {
                contact.email.to_ascii_lowercase()
            } else {
                contact.name.to_ascii_lowercase()
            };
            if seen.insert(key) {
                out.push(contact);
                if out.len() >= max {
                    return out;
                }
            }
        }
    }
    out
}

// Only use a message in the thread's message_ids, never a newer draft. Its
fn parse_sort_at_ms(val: Option<&Value>) -> Option<i64> {
    let v = val?;
    if let Some(ms) = v.as_i64() {
        return Some(ms);
    }
    v.as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.timestamp_millis())
}

async fn load_tracking_map(
    mail: &MailRuntime,
    cfg: &LoadedMailConfig,
    grant_id: &str,
    refs: &[String],
    by_thread: bool,
) -> HashMap<String, (MailTrackingState, Option<String>)> {
    let Some(ref archive) = mail.archive else {
        return HashMap::new();
    };
    if refs.is_empty() {
        return HashMap::new();
    }
    archive
        .list_receipt_details(&cfg.app_id, cfg.region, grant_id, refs, by_thread)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|(k, (opened, opened_at))| {
            (
                k,
                (
                    if opened {
                        MailTrackingState::Opened
                    } else {
                        MailTrackingState::Pending
                    },
                    opened_at.map(|ts| ts.to_rfc3339()),
                ),
            )
        })
        .collect()
}

fn require_mail_enabled(cfg: &LoadedMailConfig) -> Result<(), Response> {
    if !cfg.enabled {
        return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
    }
    Ok(())
}

async fn resolve_thread_ref(
    mail: &MailRuntime,
    cfg: &LoadedMailConfig,
    scope: &str,
    account_grant: &str,
    thread_id: &str,
) -> Result<String, MailError> {
    if is_mail_thread_id(thread_id)
        && let Some(ref archive) = mail.archive
    {
        let thread_uuid =
            uuid::Uuid::parse_str(thread_id).map_err(|_| MailError::new("invalid_input", None))?;
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT grant_ref, external_id
             FROM facai.resolve_local_mail_thread($1, $2, $3)",
        )
        .bind(&cfg.app_id)
        .bind(cfg.region)
        .bind(thread_uuid)
        .fetch_optional(archive.pool())
        .await
        .map_err(|_| MailError::new("mail_cursor_expired", None))?;
        if let Some((_grant_id, external_id)) = row.filter(|(g, _)| g == account_grant) {
            return Ok(external_id);
        }
        return Err(MailError::new("provider_not_found", None));
    }
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(HandleEntry::Thread {
        scope: h_scope,
        provider_id,
        ..
    }) = mail.handles.get(thread_id, now)
        && h_scope == scope
    {
        return Ok(provider_id);
    }
    Err(MailError::new("mail_cursor_expired", None))
}

// A durable archive reference fits the existing 64-hex wire contract, but is
// not an authorization token. Only an authenticated mailbox/thread lookup can
// turn it into a provider reference. Legacy live handles remain accepted.
const ARCHIVED_MESSAGE_PREFIX: &str = "676574726963682d6172636869766501";

fn archived_message_ref(id: uuid::Uuid) -> String {
    format!("{ARCHIVED_MESSAGE_PREFIX}{}", id.simple())
}

fn archived_message_id(reference: &str) -> Option<uuid::Uuid> {
    let id = reference.strip_prefix(ARCHIVED_MESSAGE_PREFIX)?;
    if id.len() != 32 {
        return None;
    }
    uuid::Uuid::parse_str(id).ok()
}

fn archived_attachment_ref(message_ref: &str, attachment_provider_id: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"getrich-archived-attachment-v1\0");
    digest.update(message_ref.as_bytes());
    digest.update(attachment_provider_id.as_bytes());
    format!("{:x}", digest.finalize())
}

#[cfg(test)]
#[test]
fn archived_references_fit_the_existing_wire_contract() {
    let id = uuid::Uuid::from_u128(5);
    let other_id = uuid::Uuid::from_u128(6);
    let reference = archived_message_ref(id);
    assert!(getrich_core::validation::is_opaque_id(&reference));
    assert_eq!(archived_message_id(&reference), Some(id));
    assert_eq!(archived_message_id(&"0".repeat(64)), None);
    let attachment = archived_attachment_ref(&reference, "fixture-file");
    assert!(getrich_core::validation::is_opaque_id(&attachment));
    assert_ne!(
        attachment,
        archived_attachment_ref(&archived_message_ref(other_id), "fixture-file"),
    );
    assert_ne!(
        attachment,
        archived_attachment_ref(&reference, "other-file")
    );
}

pub(super) async fn resolve_message_ref(
    mail: &MailRuntime,
    cfg: &LoadedMailConfig,
    scope: &str,
    account_grant: &str,
    message_id: &str,
    thread_id: &str,
) -> Result<(String, String), MailError> {
    let provider_thread = resolve_thread_ref(mail, cfg, scope, account_grant, thread_id).await?;
    if let Some(id) = archived_message_id(message_id) {
        let Some(archive) = mail.archive.as_ref() else {
            return Err(MailError::new("provider_not_found", None));
        };
        return archive
            .resolve_message_id(&cfg.app_id, cfg.region, account_grant, &provider_thread, id)
            .await
            .map_err(|_| MailError::new("storage_error", None))?
            .map(|provider_id| (provider_id, provider_thread))
            .ok_or_else(|| MailError::new("provider_not_found", None));
    }
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(HandleEntry::Message {
        scope: h_scope,
        provider_id,
        provider_thread: h_thread,
        ..
    }) = mail.handles.get(message_id, now)
        && h_scope == scope
        && h_thread == provider_thread
    {
        return Ok((provider_id, h_thread));
    }
    Err(MailError::new("mail_cursor_expired", None))
}

/// The same attachment policy drives reader metadata, download authorization and
/// desktop snapshots. A Content-ID is an address, not a disposition.
struct ReaderAttachment<'a> {
    entry: &'a Value,
    id: &'a str,
    cid: Option<&'a str>,
    inline_only: bool,
    content_type: String,
    byte_size: Option<u64>,
}

fn attachment_header(value: &str) -> &str {
    value.split(';').next().unwrap_or_default().trim()
}

impl<'a> ReaderAttachment<'a> {
    fn parse(entry: &'a Value, desktop: bool) -> Option<Self> {
        let id = entry.get("id")?.as_str()?;
        if id.is_empty() || id.len() > 1024 {
            return None;
        }
        let field = |live, cached| entry.get(if desktop { cached } else { live });
        let cid = field("content_id", "contentId")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('<').trim_end_matches('>'))
            .filter(|s| is_valid_content_id(s));
        let disposition =
            field("content_disposition", "contentDisposition").and_then(Value::as_str);
        let inline_flag = field("is_inline", "isInline").and_then(Value::as_bool);
        let content_type = field("content_type", "contentType")
            .and_then(Value::as_str)
            .map(attachment_header)
            .filter(|mime| mime.len() <= 128 && MIME_TYPE_RE.is_match(mime))
            .unwrap_or_default()
            .to_ascii_lowercase();
        let inline_only = is_inline_only_mail_part_with_mime(
            disposition,
            inline_flag,
            cid,
            (!content_type.is_empty()).then_some(content_type.as_str()),
        );
        Some(Self {
            entry,
            id,
            cid,
            inline_only,
            content_type,
            byte_size: field("size", "byteSize").and_then(Value::as_u64),
        })
    }

    fn filename(&self) -> String {
        let filename = trunc_text(self.entry.get("filename"), 255);
        if filename.is_empty() {
            "attachment".into()
        } else {
            filename
        }
    }
}

fn reader_attachments(row: &Value, desktop: bool) -> impl Iterator<Item = ReaderAttachment<'_>> {
    row.get("attachments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(move |entry| ReaderAttachment::parse(entry, desktop))
}

fn project_reader_attachments(
    mail: &MailRuntime,
    scope: &str,
    message: &str,
    row: &Value,
    desktop: bool,
) -> (Vec<String>, Vec<MailAttachmentMeta>, Vec<String>) {
    project_attachments(row, desktop, |id| {
        mail.opaque_handle(&["attachment", scope, message, id])
    })
}

fn project_attachments(
    row: &Value,
    desktop: bool,
    reference: impl Fn(&str) -> String,
) -> (Vec<String>, Vec<MailAttachmentMeta>, Vec<String>) {
    let mut inline_ids = Vec::new();
    let mut attachments = Vec::new();
    let mut files = Vec::new();

    for att in reader_attachments(row, desktop) {
        if let Some(cid) = att.cid {
            inline_ids.push(cid.to_string());
        }
        if !att.inline_only {
            let filename = att.filename();
            files.push(filename.clone());
            attachments.push(MailAttachmentMeta {
                id: reference(att.id),
                filename,
                content_type: att.content_type.clone(),
                byte_size: att.byte_size,
                asset_ref: None,
                source_revision: Some(crate::mail_asset_reader::compute_part_source_revision(
                    att.id,
                    &att.content_type,
                    att.byte_size,
                    att.cid,
                )),
                auth_generation: None,
            });
        }
    }
    (inline_ids, attachments, files)
}

async fn hydrate_message_asset_refs(
    mail: &MailRuntime,
    row: &Value,
    local_uuid_override: Option<uuid::Uuid>,
    attachments: &mut [MailAttachmentMeta],
    archived_ref: Option<&str>,
    desktop: bool,
) -> Option<Vec<getrich_core::contracts::MailInlineAssetRef>> {
    let archive = mail.archive.as_ref()?;
    let local_uuid = local_uuid_override.or_else(|| {
        row.get("localId")
            .and_then(Value::as_str)
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
    })?;
    // Desktop delta rows use camelCase keys; web rows use provider-shaped
    // snake_case. Never freeze a fabricated zero-size/empty-MIME revision.
    let parts: Vec<ReaderAttachment<'_>> = reader_attachments(row, desktop).collect();
    if parts.is_empty() {
        return None;
    }
    let mut part_refs = Vec::with_capacity(parts.len());
    let mut cids = Vec::with_capacity(parts.len());
    let mut part_kinds = Vec::with_capacity(parts.len());
    let mut mime_types = Vec::with_capacity(parts.len());
    let mut byte_sizes = Vec::with_capacity(parts.len());
    let mut revisions = Vec::with_capacity(parts.len());
    for part in &parts {
        part_refs.push(part.id.to_string());
        cids.push(part.cid.unwrap_or("").to_string());
        part_kinds.push(if part.inline_only { "cid" } else { "att" }.to_string());
        mime_types.push(part.content_type.clone());
        byte_sizes.push(part.byte_size.unwrap_or(0) as i64);
        revisions.push(crate::mail_asset_reader::compute_part_source_revision(
            part.id,
            &part.content_type,
            part.byte_size,
            part.cid,
        ));
    }

    let rows: Vec<(String, Option<String>, String, uuid::Uuid, String, i64)> = match sqlx::query_as(
        "SELECT part_ref, cid, part_kind, asset_id, source_revision, auth_generation
         FROM facai.ensure_mail_asset_refs_for_message_uuid($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(local_uuid)
    .bind(&part_refs)
    .bind(&cids)
    .bind(&part_kinds)
    .bind(&mime_types)
    .bind(&byte_sizes)
    .bind(&revisions)
    .fetch_all(archive.pool())
    .await
    {
        Ok(r) => r,
        Err(err) => {
            tracing::warn!(error = %err, "ensure_mail_asset_refs_for_message_uuid failed");
            return None;
        }
    };

    let mut by_part_ref: std::collections::HashMap<String, (uuid::Uuid, String, i64)> =
        std::collections::HashMap::with_capacity(rows.len());
    let mut inline_refs = Vec::new();
    for (part_ref, cid_opt, _kind, asset_id, rev, auth_gen) in rows {
        let asset_str = asset_id.to_string();
        if let Some(cid) = cid_opt.filter(|c| !c.is_empty()) {
            inline_refs.push(getrich_core::contracts::MailInlineAssetRef {
                cid,
                asset_ref: asset_str.clone(),
                source_revision: rev.clone(),
                auth_generation: Some(auth_gen),
            });
        }
        by_part_ref.insert(part_ref, (asset_id, rev, auth_gen));
    }

    if let Some(reference) = archived_ref {
        for part in &parts {
            if !part.inline_only
                && let Some((asset_id, rev, auth_gen)) = by_part_ref.get(part.id)
            {
                let expected_att_id = archived_attachment_ref(reference, part.id);
                if let Some(meta) = attachments.iter_mut().find(|a| a.id == expected_att_id) {
                    meta.asset_ref = Some(asset_id.to_string());
                    meta.source_revision = Some(rev.clone());
                    meta.auth_generation = Some(*auth_gen);
                }
            }
        }
    }

    if inline_refs.is_empty() {
        None
    } else {
        Some(inline_refs)
    }
}

fn supports_mail_assets(headers: &HeaderMap) -> bool {
    headers
        .get("x-getrich-mail-assets")
        .is_some_and(|value| value == "1")
}

fn strip_asset_metadata(attachments: &mut [MailAttachmentMeta]) {
    for attachment in attachments {
        attachment.asset_ref = None;
        attachment.source_revision = None;
        attachment.auth_generation = None;
    }
}

fn preserve_desktop_message_ref(message: &mut MailMessageDetail, reference: &str, row: &Value) {
    if archived_message_id(reference).is_some() {
        let previous = std::mem::take(&mut message.attachments);
        let mut projected =
            project_attachments(row, false, |id| archived_attachment_ref(reference, id)).1;
        for (dst, prev) in projected.iter_mut().zip(previous) {
            dst.asset_ref = prev.asset_ref;
            dst.source_revision = prev.source_revision;
            dst.auth_generation = prev.auth_generation;
        }
        message.id = reference.to_owned();
        message.attachments = projected;
    }
}

async fn project_message(
    mail: &MailRuntime,
    scope: &str,
    row: &Value,
    provider_thread: &str,
    tracking: Option<MailTrackingState>,
    gmail: bool,
) -> MailMessageDetail {
    let body = row.get("body").and_then(Value::as_str);
    let preview = body.map(|text| {
        text.char_indices()
            .nth(64_000)
            .map_or(text, |(end, _)| &text[..end])
    });
    project_message_with_body(mail, scope, row, provider_thread, tracking, gmail, preview).await
}

// Reader previews are deliberately small. Compose explicitly requests a larger
// bounded original without changing the pagination/desktop snapshot contract.
fn utf8_mail_prefix(text: &str, max_bytes: usize) -> &str {
    let mut end = text.len().min(max_bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[test]
fn mail_compose_original_keeps_utf8_boundaries() {
    let text = format!("{}完成", "a".repeat(512 * 1024 - 1));
    let prefix = utf8_mail_prefix(&text, 512 * 1024);
    assert_eq!(prefix.len(), 512 * 1024 - 1);
    assert_eq!(utf8_mail_prefix("完整正文", 1024), "完整正文");
}

async fn project_message_with_body(
    mail: &MailRuntime,
    scope: &str,
    row: &Value,
    provider_thread: &str,
    tracking: Option<MailTrackingState>,
    gmail: bool,
    body: Option<&str>,
) -> MailMessageDetail {
    let msg_provider_id = row.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let archived_ref = row
        .get("localId")
        .and_then(Value::as_str)
        .and_then(|id| uuid::Uuid::parse_str(id).ok())
        .map(archived_message_ref);
    let opaque_msg_id = if let Some(reference) = &archived_ref {
        reference.clone()
    } else {
        let now = chrono::Utc::now().timestamp_millis();
        let id = mail.opaque_handle(&["message", scope, provider_thread, msg_provider_id]);
        mail.keep_handle(
            id,
            HandleEntry::Message {
                scope: scope.to_string(),
                provider_id: msg_provider_id.to_string(),
                provider_thread: provider_thread.to_string(),
                expires_ms: now + HANDLE_TTL_MS,
            },
        )
        .await
    };

    let raw_body = row.get("body").and_then(Value::as_str);
    let body_missing = raw_body.is_none();
    let truncated = body
        .zip(raw_body)
        .is_some_and(|(prefix, full)| prefix.len() < full.len());
    let body = body.unwrap_or_default().to_string();

    let (inline_ids, mut attachments, files) = if let Some(ref reference) = archived_ref {
        project_attachments(row, false, |id| archived_attachment_ref(reference, id))
    } else {
        project_reader_attachments(mail, scope, msg_provider_id, row, false)
    };
    let inline_asset_refs = hydrate_message_asset_refs(
        mail,
        row,
        None,
        &mut attachments,
        archived_ref.as_deref(),
        false,
    )
    .await;

    MailMessageDetail {
        id: opaque_msg_id,
        from: parse_contacts(row.get("from"), 50),
        to: parse_contacts(row.get("to"), 50),
        cc: parse_contacts(row.get("cc"), 50),
        reply_to: parse_contacts(row.get("reply_to"), 50),
        subject: trunc_text(row.get("subject"), 2048),
        timestamp: valid_ts(row.get("date")),
        snippet: trunc_text(row.get("snippet"), 512),
        body,
        body_missing,
        truncated,
        unread: row.get("unread").and_then(Value::as_bool),
        sent: row.get("sent").and_then(Value::as_bool).or_else(|| {
            gmail.then(|| {
                row.get("folders")
                    .and_then(Value::as_array)
                    .is_some_and(|folders| {
                        folders.iter().any(|folder| folder.as_str() == Some("SENT"))
                    })
            })
        }),
        tracking,
        tracking_opened_at: None,
        inline_ids,
        inline_asset_refs,
        attachments,
        files,
        original_thread_id: row
            .get("originalThreadId")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        conversation_id: row
            .get("conversationId")
            .and_then(Value::as_str)
            .map(ToString::to_string),
    }
}

#[cfg(test)]
#[tokio::test]
async fn projects_message_with_inline_content_ids_and_regular_attachment() {
    let mail = MailRuntime {
        archive: None,
        handles: Default::default(),
        handle_secret: [0; 32],
        picture_cache: Default::default(),
    };
    let row = serde_json::json!({
        "id": "fixture-message",
        "body": "<p>Fixture message</p><img src=\"cid:image.1@example.test\">",
        "attachments": [
            {"id": "inline-1", "content_id": "<image.1@example.test>", "content_type": "image/png", "is_inline": true},
            {"id": "invalid", "content_id": "<image with spaces>"},
            {"id": "over-limit", "content_id": "a".repeat(257)},
            {"id": "regular", "filename": "fixture.pdf", "content_type": "application/pdf"},
            {"id": "unverified", "filename": "unknown.bin", "content_id": "<unknown@example.test>", "is_inline": true},
            {"id": "cdr", "filename": "fixture.cdr", "content_id": "<cdr@example.test>", "content_type": "application/x-coreldraw", "is_inline": true},
        ],
    });
    let projected = project_message(&mail, "scope", &row, "fixture-thread", None, true).await;
    assert!(!projected.body_missing);
    assert_eq!(projected.body, row["body"].as_str().unwrap());
    assert_eq!(
        projected.inline_ids,
        [
            "image.1@example.test",
            "unknown@example.test",
            "cdr@example.test"
        ]
    );
    // Invalid CIDs cannot be loaded in the body, but must not hide the file.
    assert_eq!(
        projected.files,
        [
            "attachment",
            "attachment",
            "fixture.pdf",
            "unknown.bin",
            "fixture.cdr"
        ]
    );
    assert_eq!(projected.sent, Some(false));
    let mut sent = row;
    sent["folders"] = serde_json::json!(["SENT", "INBOX"]);
    let gmail = project_message(&mail, "scope", &sent, "fixture-thread", None, true).await;
    assert_eq!(gmail.sent, Some(true));
    let unknown = project_message(&mail, "scope", &sent, "fixture-thread", None, false).await;
    assert_eq!(unknown.sent, None);
    sent["sent"] = serde_json::json!(true);
    let normalized = project_message(&mail, "scope", &sent, "fixture-thread", None, false).await;
    assert_eq!(normalized.sent, Some(true));
}

#[test]
fn attachment_content_ids_do_not_override_mime_disposition() {
    let message = serde_json::json!({"attachments": [
        {"id": "logo", "content_id": "<logo@example.test>", "is_inline": true,
            "content_disposition": "  Attachment; filename=logo.svg", "content_type": "image/svg+xml"},
        {"id": "qr", "content_id": "<qr@example.test>", "is_inline": false,
            "content_disposition": "attachment", "content_type": " IMAGE/PNG ; name=qr.png", "size": 68},
        {"id": "signature", "content_id": "<signature@example.test>",
            "content_disposition": "Inline; filename=sign.png", "content_type": "image/png"},
        {"id": "explicit-file", "content_id": "<file@example.test>", "is_inline": false},
        {"id": "unknown-cid", "is_inline": true, "content_type": "application/pdf; name=proof.pdf"}
    ]});
    let parts: Vec<_> = reader_attachments(&message, false).collect();
    let downloadable: Vec<_> = parts
        .iter()
        .filter(|part| !part.inline_only)
        .map(|part| part.id)
        .collect();
    assert_eq!(downloadable, ["logo", "qr", "explicit-file", "unknown-cid"]);
    assert_eq!(parts[1].content_type, "image/png");
    assert_eq!(parts[1].byte_size, Some(68));
    assert_eq!(parts[2].cid, Some("signature@example.test"));
    assert_eq!(parts[4].content_type, "application/pdf");

    // The desktop archive serializes the normalized inline flag and camelCase fields.
    let desktop = serde_json::json!({"attachments": [
        {"id": "logo", "contentId": "<logo@example.test>", "isInline": false, "contentType": "image/svg+xml"},
        {"id": "qr", "contentId": "qr@example.test", "isInline": false, "contentType": "image/png", "byteSize": 68},
        {"id": "signature", "contentId": "signature@example.test", "isInline": true, "contentType": "image/png"}
    ]});
    let formats: Vec<_> = reader_attachments(&desktop, true)
        .map(|part| (part.id, part.inline_only, part.content_type))
        .collect();
    assert_eq!(
        formats,
        [
            ("logo", false, "image/svg+xml".into()),
            ("qr", false, "image/png".into()),
            ("signature", true, "image/png".into()),
        ]
    );
}

// ============================================================================
// Route Handlers
// ============================================================================

#[utoipa::path(
    get,
    path = "/api/mail/accounts",
    operation_id = "mailAccounts",
    responses((status = 200, description = "mailAccounts", body = MailAccountsResponse))
)]
pub async fn get_accounts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if uri.query().is_some_and(|q| !q.is_empty()) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let accounts = match load_accounts_full(&cfg).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    let session_can_manage = state.sessions.as_ref().is_some_and(|s| s.is_configured());
    let mut list = Vec::with_capacity(accounts.len());
    for a in accounts {
        let mut account_can_write = false;
        if session_can_manage
            && let Some(ref gs) = state.gmail_store
            && let Ok(Some((ws, acct_uuid, _, _))) = gs.resolve_account_scope(&a.grant_id).await
            && let Ok(Some(creds)) = gs.read_credentials(ws, acct_uuid).await
        {
            account_can_write = crate::gmail_mail_ops::scopes_allow_send(&creds.tokens.scopes);
        }
        list.push(crate::gmail_mail_ops::to_contract_mailbox(
            state.crypto.as_ref(),
            a,
            account_can_write,
            session_can_manage,
            cfg.tracking_enabled,
        ));
    }

    json_ok(StatusCode::OK, &MailAccountsResponse { accounts: list })
}

#[utoipa::path(
    get,
    path = "/api/mail/contact-picture",
    operation_id = "mailContactPicture",
    params(MailContactPictureQuery),
    responses((status = 200, description = "mailContactPicture", body = MailContactPictureResponse))
)]
pub async fn get_contact_picture(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailContactPictureQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let target_email = q.email.trim().to_lowercase();
    let Some(store) = cfg.gmail_store.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error");
    };
    let identity = match store.resolve_account_identity(&acc.grant_id).await {
        Ok(Some(identity)) if identity.1 == acc.account_id => identity,
        Ok(_) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
    };
    // The authorization generation detects identity replacement; token version
    // also changes for same-subject OAuth consent (which may change scopes).
    // Do not leave a prior negative avatar cache attached to new permissions.
    let (token_version, avatar_scopes) = if identity.3 == "active" {
        let credentials = match store.read_credentials(identity.0, identity.1).await {
            Ok(Some(credentials))
                if credentials.auth_generation == identity.5
                    && credentials.auth_state == "active" =>
            {
                credentials
            }
            _ => return json_error(StatusCode::SERVICE_UNAVAILABLE, "provider_unavailable"),
        };
        (
            credentials.token_version,
            ContactAvatarScopes {
                formal: credentials.tokens.scopes.iter().any(|s| {
                    matches!(
                        s.as_str(),
                        "https://www.googleapis.com/auth/contacts.readonly"
                            | "https://www.googleapis.com/auth/contacts"
                    )
                }),
                other: credentials
                    .tokens
                    .scopes
                    .iter()
                    .any(|s| s == "https://www.googleapis.com/auth/contacts.other.readonly"),
            },
        )
    } else {
        (0, ContactAvatarScopes::default())
    };
    let cache_key = crate::state::PictureCacheKey {
        provider: "gmail",
        config_scope: format!(
            "{}:{}:{}:{}:{}",
            cfg.app_id, cfg.region, identity.0, identity.5, token_version
        ),
        account_id: acc.grant_id.clone(),
        email: target_email.clone(),
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    let resolved = if identity.3 != "active" {
        None
    } else if !cfg.enabled {
        mail.picture_cache.get_fresh(&cache_key, now_ms).flatten()
    } else {
        let mut warmup_key = cache_key.clone();
        // Empty email is reserved for the shared People cache warmup. It is
        // not a valid request email and cannot collide with a picture entry.
        warmup_key.email.clear();
        match mail
            .picture_cache
            .lookup_or_fetch(cache_key, now_ms, || async {
                let url = resolve_gmail_contact_picture(
                    &state,
                    &mail,
                    &acc,
                    &identity,
                    &target_email,
                    avatar_scopes,
                    warmup_key,
                )
                .await?;
                if let Some(url) = url {
                    crate::mail_avatar_cache::display_contact_avatar(
                        &state,
                        identity.0,
                        identity.1,
                        identity.5,
                        token_version,
                        &acc.grant_id,
                        &url,
                    )
                    .await
                    .map(Some)
                } else {
                    Ok(None)
                }
            })
            .await
        {
            Ok(url) => url,
            // An actual provider failure is not authoritative evidence of a
            // missing avatar. Return an error rather than a successful null.
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "provider_unavailable"),
        }
    };
    let (resolved, source) = if resolved.is_some() {
        (resolved, "contact")
    } else if identity.3 == "active"
        && cfg.enabled
        && !target_email.eq_ignore_ascii_case(&identity.2)
        && let Some(domain) = getrich_integrations::brand_avatar::brand_domain(&target_email)
    {
        // Public domain art is cached once per domain rather than once per
        // private address. It is not evidence of a verified sender identity.
        let key = crate::state::PictureCacheKey {
            provider: "brand",
            config_scope: String::new(),
            account_id: String::new(),
            email: domain.clone(),
        };
        let picture = mail
            .picture_cache
            .lookup_or_fetch(key, now_ms, || async {
                Ok(getrich_integrations::brand_avatar::lookup_brand_logo(&domain).await)
            })
            .await
            .unwrap_or(None);
        let source = if picture.is_some() {
            "brand"
        } else {
            "initials"
        };
        (picture, source)
    } else {
        (None, "initials")
    };
    json_ok(
        StatusCode::OK,
        &MailContactPictureResponse {
            source: Some(source.to_owned()),
            url: resolved,
        },
    )
}

#[derive(Clone, Copy, Default)]
struct ContactAvatarScopes {
    formal: bool,
    other: bool,
}

async fn resolve_gmail_contact_picture(
    state: &AppState,
    mail: &MailRuntime,
    acc: &StoredGmailAccount,
    identity: &(uuid::Uuid, uuid::Uuid, String, String, Option<String>, i32),
    target_email: &str,
    avatar_scopes: ContactAvatarScopes,
    warmup_key: crate::state::PictureCacheKey,
) -> Result<Option<String>, crate::state::PictureCacheError> {
    use crate::state::PictureCacheError;
    use getrich_integrations::gmail::{
        fetch_userinfo, sanitize_https_avatar_url,
        types::{GmailError, GmailErrorKind},
    };
    let (ws, account_uuid, verified_email, _, google_sub, auth_generation) = identity;
    let (_, gmail_settings) = crate::gmail_mail_ops::load_gmail_settings(state)
        .map_err(|_| PictureCacheError::Upstream)?;
    let settings_ref = &gmail_settings;
    if target_email.eq_ignore_ascii_case(verified_email) {
        let client = state.gmail_client.http().clone();
        return crate::gmail_mail_ops::authorized_request(
            state,
            settings_ref,
            *ws,
            *account_uuid,
            &acc.grant_id,
            Some(*auth_generation),
            |token| {
                let http = client.clone();
                async move {
                    let info = fetch_userinfo(&http, settings_ref, &token).await?;
                    if google_sub.as_deref() != Some(info.sub.as_str())
                        || !info.email.eq_ignore_ascii_case(verified_email)
                        || info.email_verified != Some(true)
                    {
                        return Err(GmailError::new(
                            GmailErrorKind::InvalidResponse,
                            "invalid_response",
                            "Avatar identity mismatch",
                        ));
                    }
                    Ok(info.picture.as_deref().and_then(sanitize_https_avatar_url))
                }
            },
        )
        .await
        .map_err(|_| PictureCacheError::Upstream);
    }

    // Avatar grants are optional: a mailbox with no contact scopes still
    // works normally and can use the public brand fallback.
    if avatar_scopes.formal {
        let formal = async {
            // Google's search requires one empty-query warmup per account.
            mail.picture_cache
                .lookup_or_fetch(
                    warmup_key.clone(),
                    chrono::Utc::now().timestamp_millis(),
                    || async {
                        crate::gmail_mail_ops::authorized_request(
                            state,
                            settings_ref,
                            *ws,
                            *account_uuid,
                            &acc.grant_id,
                            Some(*auth_generation),
                            |token| async move {
                                state
                                    .gmail_client
                                    .warm_contact_picture_search(settings_ref, &token)
                                    .await
                            },
                        )
                        .await
                        .map_err(|error| {
                            if error.kind == GmailErrorKind::InsufficientScope {
                                PictureCacheError::UnavailableScope
                            } else {
                                PictureCacheError::Upstream
                            }
                        })?;
                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                        Ok(None)
                    },
                )
                .await?;
            crate::gmail_mail_ops::authorized_request(
                state,
                settings_ref,
                *ws,
                *account_uuid,
                &acc.grant_id,
                Some(*auth_generation),
                |token| async move {
                    state
                        .gmail_client
                        .lookup_contact_picture_url(settings_ref, &token, target_email)
                        .await
                },
            )
            .await
            .map_err(|error| {
                if error.kind == GmailErrorKind::InsufficientScope {
                    PictureCacheError::UnavailableScope
                } else {
                    PictureCacheError::Upstream
                }
            })
        }
        .await;
        match formal {
            Ok(Some(url)) => return Ok(Some(url)),
            Ok(None) | Err(PictureCacheError::UnavailableScope) => {}
            Err(error) => return Err(error),
        }
    }
    if !avatar_scopes.other {
        return Ok(None);
    }
    let scope_key = format!("{}:{}", warmup_key.config_scope, warmup_key.account_id);
    let scope_key = scope_key.as_str();
    match crate::gmail_mail_ops::authorized_request(
        state,
        settings_ref,
        *ws,
        *account_uuid,
        &acc.grant_id,
        Some(*auth_generation),
        |token| async move {
            state
                .gmail_client
                .lookup_other_contact_picture_url(settings_ref, &token, scope_key, target_email)
                .await
        },
    )
    .await
    {
        Ok(url) => Ok(url),
        Err(error) if error.kind == GmailErrorKind::InsufficientScope => Ok(None),
        Err(_) => Err(PictureCacheError::Upstream),
    }
}

// The existing opaque page identity authenticates the full archive keyset
// request, including the search term. Recompute it on continuation rather
// than storing the customer's search text in the handle store.
fn archive_inbox_page_handle(
    mail: &MailRuntime,
    scope: &str,
    view: &str,
    search: Option<&str>,
    sort_at: i64,
    local_id: &str,
) -> String {
    mail.opaque_handle(&[
        "archive-inbox-page-v1",
        scope,
        view,
        search.unwrap_or_default(),
        &sort_at.to_string(),
        local_id,
    ])
}

#[utoipa::path(
    get,
    path = "/api/mail/tracking",
    operation_id = "mailTracking",
    params(MailTrackingQuery),
    responses((status = 200, description = "mailTracking", body = MailTrackingResponse))
)]
pub async fn get_tracking(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailTrackingQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !getrich_core::validation::is_opaque_id(&q.account) || q.refs.len() > 3249 {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let refs: Vec<_> = q.refs.split(',').collect();
    if refs.len() > 50 {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Some(ids) = refs
        .iter()
        .map(|r| archived_message_id(r))
        .collect::<Option<Vec<_>>>()
    else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let (acc, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(archive) = &mail.archive else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error");
    };
    match archive
        .visible_receipts(&cfg.app_id, cfg.region, &acc.grant_id, &ids)
        .await
    {
        Ok(rows) => {
            let mut opened = std::collections::BTreeMap::new();
            let mut pending = Vec::new();
            for (id, at) in rows {
                let reference = archived_message_ref(id);
                if let Some(at) = at {
                    opened.insert(reference, at.to_rfc3339());
                } else {
                    pending.push(reference);
                }
            }
            json_ok(StatusCode::OK, &MailTrackingResponse { opened, pending })
        }
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    get,
    path = "/api/mail/inbox",
    operation_id = "mailInbox",
    params(MailInboxQuery, ("X-GetRich-Mail-Identity" = Option<String>, Header, description = "Send 1 for tracked message and original thread identities")),
    responses((status = 200, description = "mailInbox", body = MailInboxResponse))
)]
pub async fn get_inbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailInboxQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let view = q.view.unwrap_or(MailView::Inbox);
    let classified_inbox = matches!(view, MailView::Important | MailView::Other);
    let view_str = view.as_str();
    let search = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty());

    // Check cursor if present
    let mut prev_before: Option<(Option<i64>, Option<String>)> = None;

    if let Some(ref cur_id) = q.cursor {
        let now = chrono::Utc::now().timestamp_millis();
        match mail.handles.get(cur_id, now) {
            Some(HandleEntry::Page {
                kind,
                scope: h_scope,
                before_sort_at: Some(sort_at),
                before_local_id: Some(local_id),
                ..
            }) if kind == view_str
                && h_scope == scope
                && archive_inbox_page_handle(
                    &mail, &scope, view_str, search, sort_at, &local_id,
                ) == *cur_id =>
            {
                prev_before = Some((Some(sort_at), Some(local_id)));
            }
            _ => return json_error(StatusCode::CONFLICT, "mail_cursor_expired"),
        }
    }

    // Try archive first (logical conversation projection)
    if (q.cursor.is_none() || prev_before.is_some())
        && let Some(ref archive) = mail.archive
    {
        let conv_store =
            getrich_db::mail_conversations::MailConversationStore::new(archive.pool().clone());
        let (b_sort, b_id) = prev_before.clone().unwrap_or((None, None));
        let cache_scope =
            getrich_infra::CacheKeyBuilder::mail_scope(&cfg.app_id, cfg.region, &acc.grant_id);
        let list_res = if q.cursor.is_none() && search.is_none() {
            match state
                .infra
                .cache
                .get_or_load::<Value, Option<getrich_db::pool::DbError>, _, _>(
                    getrich_infra::CachePolicyId::MailInboxFirstPage,
                    &cache_scope,
                    "inbox_first",
                    view_str,
                    || async {
                        match conv_store
                            .list_conversations(
                                &cfg.app_id,
                                cfg.region,
                                &acc.grant_id,
                                view_str,
                                None,
                                None,
                                None,
                            )
                            .await
                        {
                            Ok(Some(v)) => Ok(v),
                            Ok(None) => Err(None),
                            Err(e) => Err(Some(e)),
                        }
                    },
                )
                .await
            {
                Ok(v) => Ok(Some(v)),
                Err(None) => Ok(None),
                Err(Some(e)) => Err(e),
            }
        } else {
            conv_store
                .list_conversations(
                    &cfg.app_id,
                    cfg.region,
                    &acc.grant_id,
                    view_str,
                    search,
                    b_sort,
                    b_id.as_deref(),
                )
                .await
        };
        match list_res {
            Ok(Some(local_val)) => {
                let items = local_val
                    .as_array()
                    .or_else(|| local_val.get("threads").and_then(|v| v.as_array()))
                    .cloned()
                    .unwrap_or_default();
                let next_cursor = if items.len() > INBOX_PAGE_SIZE {
                    let sort_at = parse_sort_at_ms(items[INBOX_PAGE_SIZE - 1].get("sortAt"));
                    let local_id = items[INBOX_PAGE_SIZE - 1]
                        .get("localId")
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string);
                    // Do not return an unusable cursor when the archive fails
                    // to provide the complete keyset boundary for another page.
                    let (Some(sort_at), Some(local_id)) = (sort_at, local_id) else {
                        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
                    };
                    let c_id = archive_inbox_page_handle(
                        &mail, &scope, view_str, search, sort_at, &local_id,
                    );
                    mail.keep_handle(
                        c_id.clone(),
                        HandleEntry::Page {
                            kind: view_str.to_string(),
                            scope: scope.clone(),
                            thread: None,
                            folder: None,
                            page_token: None,
                            before_sort_at: Some(sort_at),
                            before_local_id: Some(local_id),
                            expires_ms: chrono::Utc::now().timestamp_millis() + HANDLE_TTL_MS,
                        },
                    )
                    .await;
                    Some(c_id)
                } else {
                    None
                };

                let page_items: Vec<Value> = items.into_iter().take(INBOX_PAGE_SIZE).collect();
                let thread_refs: Vec<String> = page_items
                    .iter()
                    .filter_map(|item| {
                        item.get("providerId")
                            .and_then(|v| v.as_str())
                            .map(ToString::to_string)
                    })
                    .collect();
                let identities = headers
                    .get("x-getrich-mail-identity")
                    .is_some_and(|v| v == "1");
                let metadata = if identities && !thread_refs.is_empty() {
                    match archive
                        .list_metadata(&cfg.app_id, cfg.region, &acc.grant_id, &thread_refs)
                        .await
                    {
                        Ok(rows) => rows,
                        Err(err) => {
                            tracing::warn!(error = %err, "Mail list metadata unavailable");
                            HashMap::new()
                        }
                    }
                } else {
                    HashMap::new()
                };
                let tracking_map = if !identities {
                    load_tracking_map(&mail, &cfg, &acc.grant_id, &thread_refs, true).await
                } else {
                    HashMap::new()
                };

                let threads: Vec<MailThread> = page_items
                    .into_iter()
                    .map(|item| {
                        // The archive projects From / To / Cc from the very message
                        // used for this row's subject, snippet, and date.
                        let lists = item.get("participantLists");
                        let participants = if lists.is_some() {
                            parse_participant_lists(lists, 8)
                        } else {
                            parse_contacts(item.get("participants"), 8)
                        };
                        let provider = item.get("providerId").and_then(Value::as_str);
                        let meta = provider.and_then(|pid| metadata.get(pid));
                        let tracking_message_id =
                            meta.and_then(|m| m.message_id).map(archived_message_ref);
                        let original_thread_ids =
                            meta.map(|m| m.members.iter().map(ToString::to_string).collect());
                        let legacy = provider.and_then(|pid| tracking_map.get(pid));
                        let tracking_opened_at = meta
                            .filter(|m| m.message_id.is_some())
                            .and_then(|m| m.opened_at)
                            .map(|at| at.to_rfc3339())
                            .or_else(|| legacy.and_then(|(_, at)| at.clone()));
                        let tracking = tracking_message_id
                            .as_ref()
                            .map(|_| {
                                if tracking_opened_at.is_some() {
                                    MailTrackingState::Opened
                                } else {
                                    MailTrackingState::Pending
                                }
                            })
                            .or_else(|| legacy.map(|(state, _)| *state));
                        MailThread {
                            id: item
                                .get("localId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            subject: trunc_text(item.get("subject"), 2048),
                            unread: item.get("unread").and_then(|v| v.as_bool()) == Some(true),
                            starred: item.get("starred").and_then(|v| v.as_bool()) == Some(true),
                            snippet: trunc_text(item.get("snippet"), 512),
                            participants,
                            representative_from: lists.map(|lists| parse_contacts(lists.get(0), 8)),
                            representative_to: lists.map(|lists| parse_contacts(lists.get(1), 8)),
                            has_attachments: item.get("hasAttachments").and_then(|v| v.as_bool())
                                == Some(true),
                            timestamp: valid_ts(item.get("date")),
                            count: item.get("count").and_then(|v| v.as_u64()),
                            tracking,
                            tracking_opened_at,
                            tracking_message_id,
                            original_thread_ids,
                            conversation_id: item
                                .get("conversationId")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                            is_merged: item.get("isMerged").and_then(Value::as_bool),
                            provider_thread_count: item
                                .get("providerThreadCount")
                                .and_then(Value::as_u64)
                                .map(|n| n as u32),
                            custom_subject: item
                                .get("customSubject")
                                .and_then(Value::as_str)
                                .map(|s| s.chars().take(1024).collect()),
                        }
                    })
                    .collect();

                return json_ok(
                    StatusCode::OK,
                    &MailInboxResponse {
                        threads,
                        next_cursor,
                        source: Some("archive".to_string()),
                    },
                );
            }
            Ok(None) => {
                if prev_before.is_some() {
                    return json_error(StatusCode::CONFLICT, "mail_cursor_expired");
                }
            }
            Err(err) => {
                tracing::error!(error = %err, view = view_str, "Failed to query mail archive threads");
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
            }
        }
    }

    // Provider thread labels are a union across messages. They cannot prove that
    // a currently-inbox message (rather than an archived sibling) is important.
    // Do not infer "Other" from incomplete data.
    if classified_inbox {
        return json_error(StatusCode::CONFLICT, "mail_inbox_classification_pending");
    }
    // A provider thread can contain both Trash and live siblings. Only the
    // message-level archive can implement GetRich's All Mail membership.
    if matches!(view, MailView::All) {
        if mail.archive.is_none() {
            return json_error(StatusCode::CONFLICT, "mail_inbox_unavailable");
        }
        return json_ok(
            StatusCode::OK,
            &MailInboxResponse {
                threads: Vec::new(),
                next_cursor: None,
                source: Some("archive".to_string()),
            },
        );
    }

    json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_archive_unavailable")
}

#[utoipa::path(
    get,
    path = "/api/mail/thread",
    operation_id = "mailThread",
    params(MailThreadQuery, ("X-GetRich-Mail-Sent" = Option<String>, Header, description = "Send 1 to receive message-level Sent membership"), ("X-GetRich-Mail-Assets" = Option<String>, Header, description = "Send 1 to receive attachment/CID cache identity metadata")),
    responses(
        (status = 200, description = "Thread page", body = MailThreadResponse),
        (status = 404, description = "Thread or admissible archive page not found")
    )
)]
pub async fn get_thread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailThreadQuery>,
) -> Response {
    let include_sent = headers
        .get("x-getrich-mail-sent")
        .is_some_and(|value| value == "1");
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let scope_mode = match q.scope {
        Some(getrich_core::contracts::MailThreadScopeMode::OriginalThread) => "original_thread",
        _ => "conversation",
    };

    let archive_only = q.cache == Some(MailThreadCacheMode::Archive);

    let mut prev_before: Option<(Option<i64>, Option<String>)> = None;
    if let Some(ref cur_id) = q.cursor {
        let now = chrono::Utc::now().timestamp_millis();
        match mail.handles.get(cur_id, now) {
            Some(HandleEntry::Page {
                kind,
                scope: h_scope,
                thread: h_thread,
                before_sort_at,
                before_local_id,
                ..
            }) if kind == "detail"
                && h_scope == scope
                && h_thread.as_deref() == Some(q.thread.as_str()) =>
            {
                if before_sort_at.is_some() || before_local_id.is_some() {
                    prev_before = Some((before_sort_at, before_local_id));
                }
            }
            _ => return json_error(StatusCode::CONFLICT, "mail_cursor_expired"),
        }
    }

    if (q.cursor.is_none() || prev_before.is_some())
        && let Some(ref archive) = mail.archive
    {
        let conv_store =
            getrich_db::mail_conversations::MailConversationStore::new(archive.pool().clone());
        let target_str = super::mail_conversations::resolve_target_string(&mail, &scope, &q.thread);
        let (b_sort, b_id) = prev_before.clone().unwrap_or((None, None));
        let cache_scope =
            getrich_infra::CacheKeyBuilder::mail_scope(&cfg.app_id, cfg.region, &acc.grant_id);
        let thread_res = if q.cursor.is_none() {
            match state
                .infra
                .cache
                .get_or_load::<Value, Option<getrich_db::pool::DbError>, _, _>(
                    getrich_infra::CachePolicyId::MailThreadFirstPage,
                    &cache_scope,
                    &target_str,
                    scope_mode,
                    || async {
                        match conv_store
                            .read_conversation_page(
                                &cfg.app_id,
                                cfg.region,
                                &acc.grant_id,
                                &target_str,
                                None,
                                None,
                                scope_mode,
                            )
                            .await
                        {
                            Ok(Some(v)) => Ok(v),
                            Ok(None) => Err(None),
                            Err(e) => Err(Some(e)),
                        }
                    },
                )
                .await
            {
                Ok(v) => Ok(Some(v)),
                Err(None) => Ok(None),
                Err(Some(e)) => Err(e),
            }
        } else {
            conv_store
                .read_conversation_page(
                    &cfg.app_id,
                    cfg.region,
                    &acc.grant_id,
                    &target_str,
                    b_sort,
                    b_id.as_deref(),
                    scope_mode,
                )
                .await
        };
        match thread_res {
            Ok(Some(local)) => {
                let items = local
                    .get("messages")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if !items.is_empty() || prev_before.is_some() {
                    // Bound speculative response bytes and leave oversized threads
                    // to the confirmed reader. Projection doesn't fetch message bodies.
                    const MAX_WARM_BODY_BYTES: usize = 256 * 1024;
                    if archive_only
                        && items
                            .iter()
                            .take(15)
                            .filter_map(|row| row.get("body").and_then(Value::as_str))
                            .map(str::len)
                            .sum::<usize>()
                            > MAX_WARM_BODY_BYTES
                    {
                        return json_error(StatusCode::NOT_FOUND, "mail_cache_miss");
                    }
                    let next_cursor = if items.len() > 15 {
                        let c_id = MailRuntime::new_random_id();
                        let sort_at = parse_sort_at_ms(items[14].get("sortAt"));
                        let local_id = items[14]
                            .get("localId")
                            .and_then(|v| v.as_str())
                            .map(ToString::to_string);
                        mail.keep_handle(
                            c_id.clone(),
                            HandleEntry::Page {
                                kind: "detail".to_string(),
                                scope: scope.clone(),
                                thread: Some(q.thread.clone()),
                                folder: None,
                                page_token: None,
                                before_sort_at: sort_at,
                                before_local_id: local_id,
                                expires_ms: chrono::Utc::now().timestamp_millis() + HANDLE_TTL_MS,
                            },
                        )
                        .await;
                        Some(c_id)
                    } else {
                        None
                    };
                    let msg_refs: Vec<String> = items
                        .iter()
                        .take(15)
                        .filter_map(|r| {
                            r.get("id")
                                .and_then(|v| v.as_str())
                                .map(ToString::to_string)
                        })
                        .collect();
                    let tracking_map =
                        load_tracking_map(&mail, &cfg, &acc.grant_id, &msg_refs, false).await;
                    let mut messages = Vec::new();
                    for row in items.iter().take(15) {
                        let tracking_entry = row
                            .get("id")
                            .and_then(|v| v.as_str())
                            .and_then(|id| tracking_map.get(id));
                        let tracking = tracking_entry.map(|(state, _)| *state);
                        let row_provider_thread = row
                            .get("thread_id")
                            .and_then(Value::as_str)
                            .unwrap_or(&target_str);
                        let mut message = project_message(
                            &mail,
                            &scope,
                            row,
                            row_provider_thread,
                            tracking,
                            true,
                        )
                        .await;
                        message.tracking_opened_at = tracking_entry.and_then(|(_, at)| at.clone());
                        if !include_sent {
                            message.sent = None;
                        }
                        if !supports_mail_assets(&headers) {
                            message.inline_asset_refs = None;
                            strip_asset_metadata(&mut message.attachments);
                        }
                        messages.push(message);
                    }
                    let conversation = if q.cursor.is_none() && !archive_only {
                        conv_store
                            .get_meta(&cfg.app_id, cfg.region, &acc.grant_id, &target_str)
                            .await
                            .ok()
                            .flatten()
                            .map(|val| super::mail_conversations::parse_conversation_meta(&val))
                    } else {
                        None
                    };
                    return json_ok(
                        StatusCode::OK,
                        &MailThreadResponse {
                            messages,
                            next_cursor,
                            source: Some("archive".to_string()),
                            refreshing: None,
                            conversation,
                        },
                    );
                }
            }
            Ok(None) => {}
            Err(err) => {
                tracing::error!(error = %err, "Failed to query mail archive thread page");
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
            }
        }
        if prev_before.is_some() {
            return json_error(StatusCode::CONFLICT, "mail_cursor_expired");
        }
    }

    json_error(StatusCode::NOT_FOUND, "mail_cache_miss")
}

#[utoipa::path(
    get,
    path = "/api/mail/thread-route",
    operation_id = "mailThreadRoute",
    params(MailThreadRouteQuery),
    responses((status = 200, description = "mailThreadRoute", body = MailThreadRouteResponse))
)]
pub async fn get_thread_route(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailThreadRouteQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Some(ref archive) = mail.archive else {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
    };
    let Ok(thread_uuid) = uuid::Uuid::parse_str(&q.thread) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let row: Option<(String, Option<String>, bool, bool)> = match sqlx::query_as(
        "SELECT grant_ref, subject, unread, starred
         FROM facai.read_local_mail_thread_route($1, $2, $3)",
    )
    .bind(&cfg.app_id)
    .bind(cfg.region)
    .bind(thread_uuid)
    .fetch_optional(archive.pool())
    .await
    {
        Ok(r) => r,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    let Some((grant_id, subject, unread, starred)) = row else {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
    };
    let account_id = account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &grant_id);
    json_ok(
        StatusCode::OK,
        &MailThreadRouteResponse {
            account: account_id,
            thread: BaseThread {
                id: q.thread,
                subject: subject.unwrap_or_default(),
                unread,
                starred,
            },
        },
    )
}

pub(super) async fn load_scoped_message(
    state: &AppState,
    mail: &MailRuntime,
    cfg: &LoadedMailConfig,
    acc: &StoredGmailAccount,
    provider_id: &str,
    provider_thread: &str,
) -> Result<Value, MailError> {
    if let Some(ref archive) = mail.archive
        && let Ok(Some(cached)) = archive
            .read_message(
                &cfg.app_id,
                cfg.region,
                &acc.grant_id,
                provider_thread,
                provider_id,
            )
            .await
        && cached.get("body").and_then(Value::as_str).is_some()
    {
        return Ok(cached);
    }
    if !cfg.enabled {
        return Err(MailError::new("integration_disabled", None));
    }
    let observed_before = Utc::now();
    let (_, gmail_settings) = crate::gmail_mail_ops::load_gmail_settings(state)
        .map_err(|code| MailError::new(code, None))?;
    let gs = cfg
        .gmail_store
        .as_ref()
        .ok_or_else(|| MailError::new("mail_not_connected", None))?;
    let (ws, account_uuid, _, _, _, auth_generation) = gs
        .resolve_account_identity(&acc.grant_id)
        .await
        .map_err(|_| MailError::new("storage_error", None))?
        .ok_or_else(|| MailError::new("mail_not_connected", None))?;
    let msg = crate::gmail_mail_ops::authorized_request(
        state,
        &gmail_settings,
        ws,
        account_uuid,
        &acc.grant_id,
        Some(auth_generation),
        |token| {
            let settings = &gmail_settings;
            async move {
                let mut msg = state
                    .gmail_client
                    .get_message(
                        settings,
                        &acc.grant_id,
                        &token,
                        provider_id,
                        "full",
                        getrich_integrations::gmail::RequestPriority::Interactive,
                    )
                    .await?;
                if msg.id != provider_id || msg.thread_id.as_deref() != Some(provider_thread) {
                    return Err(getrich_integrations::gmail::types::GmailError::new(
                        getrich_integrations::gmail::types::GmailErrorKind::NotFound,
                        "provider_not_found",
                        "Gmail message identity mismatch",
                    ));
                }
                state
                    .gmail_client
                    .hydrate_external_body(
                        settings,
                        &acc.grant_id,
                        &token,
                        &mut msg,
                        getrich_integrations::gmail::RequestPriority::Interactive,
                    )
                    .await?;
                Ok(msg)
            }
        },
    )
    .await
    .map_err(|e| MailError::new(e.code, e.retry_after.map(|d| d.as_secs())))?;
    let parsed = getrich_integrations::gmail::mime::parse_gmail_message(&msg);
    if !parsed.external_body_parts.is_empty() {
        return Err(MailError::new("provider_body_incomplete", None));
    }
    let body = parsed
        .body_html
        .clone()
        .or_else(|| parsed.body_text.clone())
        .unwrap_or_default();
    if let Some(ref archive) = mail.archive {
        use getrich_db::mail_archive::MailArchiveBodyFill;
        let outcome = archive
            .write_message_body_only(
                (
                    ws,
                    account_uuid,
                    auth_generation,
                    &cfg.app_id,
                    &acc.grant_id,
                ),
                provider_thread,
                provider_id,
                observed_before,
                msg.history_id,
                &body,
            )
            .await
            .map_err(|_| MailError::new("storage_error", None))?;
        match outcome {
            MailArchiveBodyFill::Available => {
                // An overlapping authoritative sync may already have stored
                // a newer body/labels. Return that row, not the older network snapshot.
                return archive
                    .read_message(
                        &cfg.app_id,
                        cfg.region,
                        &acc.grant_id,
                        provider_thread,
                        provider_id,
                    )
                    .await
                    .map_err(|_| MailError::new("storage_error", None))?
                    .ok_or_else(|| MailError::new("provider_not_found", None));
            }
            MailArchiveBodyFill::Protected => {
                return Err(MailError::new("mail_body_changed", None));
            }
            MailArchiveBodyFill::NotArchived => {}
        }
    }
    Ok(serde_json::json!({
        "id": parsed.id,
        "thread_id": parsed.thread_id,
        "subject": parsed.subject,
        "snippet": parsed.snippet,
        "body": body,
        "from": parsed.from,
        "to": parsed.to,
        "cc": parsed.cc,
        "bcc": parsed.bcc,
        "reply_to": parsed.reply_to,
        "date": parsed.internal_date_ms / 1000,
        "unread": parsed.unread,
        "starred": parsed.starred,
        "folders": parsed.label_ids,
        "attachments": parsed.attachments.iter().map(|a| serde_json::json!({
            "id": a.stable_part_ref,
            "filename": a.filename,
            "content_type": a.mime_type,
            "size": a.size,
            "content_id": a.content_id,
            "is_inline": a.is_inline,
            "content_disposition": a.content_disposition,
        })).collect::<Vec<_>>(),
    }))
}

#[utoipa::path(
    get,
    path = "/api/mail/message",
    operation_id = "mailMessage",
    params(MailMessageReadQuery, ("X-GetRich-Mail-Sent" = Option<String>, Header, description = "Send 1 to receive message-level Sent membership"), ("X-GetRich-Mail-Assets" = Option<String>, Header, description = "Send 1 to receive attachment/CID cache identity metadata")),
    responses((status = 200, description = "mailMessage", body = MailMessageResponse))
)]
pub async fn get_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailMessageReadQuery>,
) -> Response {
    let include_sent = headers
        .get("x-getrich-mail-sent")
        .is_some_and(|value| value == "1");
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (pid, pthread) = match resolve_message_ref(
        &mail,
        &cfg,
        &scope,
        &acc.grant_id,
        &q.message,
        &q.thread,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => return mail_error_response(e),
    };
    let data = match load_scoped_message(&state, &mail, &cfg, &acc, &pid, &pthread).await {
        Ok(d) => d,
        Err(e) => return mail_error_response(e),
    };
    let tracking_map = load_tracking_map(
        &mail,
        &cfg,
        &acc.grant_id,
        std::slice::from_ref(&pid),
        false,
    )
    .await;
    let tracking_entry = tracking_map.get(&pid);
    let tracking = tracking_entry.map(|(state, _)| *state);
    let mut msg = if q.purpose.is_some() {
        let body = data
            .get("body")
            .and_then(Value::as_str)
            .map(|text| utf8_mail_prefix(text, 512 * 1024));
        project_message_with_body(&mail, &scope, &data, &pthread, tracking, true, body).await
    } else {
        project_message(&mail, &scope, &data, &pthread, tracking, true).await
    };
    msg.tracking_opened_at = tracking_entry.and_then(|(_, at)| at.clone());
    preserve_desktop_message_ref(&mut msg, &q.message, &data);
    if !include_sent {
        msg.sent = None;
    }
    if !supports_mail_assets(&headers) {
        msg.inline_asset_refs = None;
        strip_asset_metadata(&mut msg.attachments);
    }
    json_ok(StatusCode::OK, &MailMessageResponse { message: msg })
}

#[utoipa::path(
    get,
    path = "/api/mail/inline-image",
    operation_id = "mailInlineImage",
    params(MailInlineImageQuery),
    responses((status = 200, description = "mailInlineImage", body = MailInlineImageResponse))
)]
pub async fn get_inline_image(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailInlineImageQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (pid, pthread) = match resolve_message_ref(
        &mail,
        &cfg,
        &scope,
        &acc.grant_id,
        &q.message,
        &q.thread,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => return mail_error_response(e),
    };
    let data = match load_scoped_message(&state, &mail, &cfg, &acc, &pid, &pthread).await {
        Ok(d) => d,
        Err(e) => return mail_error_response(e),
    };
    let att = match crate::mail_asset_reader::resolve_cid_candidate(
        reader_attachments(&data, false).filter_map(|part| part.cid.map(|c| (c, part))),
        &q.cid,
    ) {
        Ok(part) => part,
        Err(crate::mail_asset_reader::CidLookupError::Ambiguous) => {
            return json_error(StatusCode::CONFLICT, "invalid_input");
        }
        Err(crate::mail_asset_reader::CidLookupError::NotFound) => {
            return json_error(StatusCode::NOT_FOUND, "provider_not_found");
        }
    };
    let mime = att.content_type;
    if !matches!(
        mime.as_str(),
        "image/png" | "image/gif" | "image/jpeg" | "image/webp"
    ) {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
    }
    // A thumbnail limit is not a limit on a forward-staged original.
    // The draft/send routes still enforce the aggregate outgoing byte budget.
    let purpose = if q.purpose.is_some() {
        crate::mail_asset_reader::AssetReadPurpose::Forward
    } else {
        crate::mail_asset_reader::AssetReadPurpose::InlineBody
    };
    let limit = purpose.default_max_bytes();
    if att.byte_size.unwrap_or(0) > limit as u64 {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit");
    }
    let Some(ref gs) = cfg.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Ok(Some((ws, account_uuid, _, _, _, auth_generation))) =
        gs.resolve_account_identity(&acc.grant_id).await
    else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let source_revision = crate::mail_asset_reader::compute_part_source_revision(
        att.id,
        &mime,
        att.byte_size,
        att.cid,
    );
    let bytes = match crate::mail_asset_reader::read_mail_asset_bytes(
        &state,
        &acc,
        ws,
        account_uuid,
        i64::from(auth_generation),
        &pid,
        att.id,
        att.cid,
        &source_revision,
        &mime,
        att.inline_only,
        purpose,
        limit,
    )
    .await
    {
        Ok(b) => b,
        Err(e) => return json_error(mail_error_status(e.code), e.code),
    };
    let url = format!("data:{mime};base64,{}", B64_STD.encode(bytes.as_ref()));
    json_ok(StatusCode::OK, &MailInlineImageResponse { url })
}

#[utoipa::path(
    get,
    path = "/api/mail/raw-message",
    operation_id = "mailRawMessage",
    params(MailMessageQuery),
    responses((status = 200, description = "mailRawMessage", content_type = "message/rfc822"))
)]
pub async fn get_raw_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailMessageQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    if let Ok(Some((acct, ws, account_uuid))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let scope = mail.opaque_handle(&["scope", &cfg.app_id, &acct.grant_id]);
        let (provider_msg_id, _) =
            match resolve_message_ref(&mail, &cfg, &scope, &acct.grant_id, &q.message, &q.thread)
                .await
            {
                Ok(pair) => pair,
                Err(err) => return mail_error_response(err),
            };
        return match crate::gmail_mail_ops::fetch_raw_eml(
            &state,
            &acct,
            ws,
            account_uuid,
            &provider_msg_id,
        )
        .await
        {
            Ok(bytes) => {
                let mut res = Response::new(Body::from(bytes));
                *res.status_mut() = StatusCode::OK;
                apply_api_headers(res.headers_mut());
                res.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/octet-stream"),
                );
                res.headers_mut().insert(
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("attachment; filename=original.eml"),
                );
                res.headers_mut().insert(
                    header::HeaderName::from_static("x-getrich-mail-source"),
                    HeaderValue::from_static("mime"),
                );
                res
            }
            Err(e) => json_error(crate::routes::mail::mail_error_status(e.code), e.code),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    get,
    path = "/api/mail/attachment",
    operation_id = "mailAttachment",
    params(MailAttachmentQuery),
    responses((status = 200, description = "Original attachment, inline PDF, or derived design thumbnail when requested",
        content(("application/octet-stream"), ("application/pdf"), ("image/webp"))))
)]
pub async fn get_attachment(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailAttachmentQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (pid, pthread) = match resolve_message_ref(
        &mail,
        &cfg,
        &scope,
        &acc.grant_id,
        &q.message,
        &q.thread,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => return mail_error_response(e),
    };
    let data = match load_scoped_message(&state, &mail, &cfg, &acc, &pid, &pthread).await {
        Ok(d) => d,
        Err(e) => return mail_error_response(e),
    };
    let archived = archived_message_id(&q.message).is_some();
    let Some(file) = reader_attachments(&data, false).find(|part| {
        !part.inline_only
            && if archived {
                archived_attachment_ref(&q.message, part.id) == q.attachment
            } else {
                mail.opaque_handle(&["attachment", &scope, &pid, part.id]) == q.attachment
            }
    }) else {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
    };
    let preview_pdf = q.preview.as_deref() == Some("pdf");
    let preview_thumb = q.preview.as_deref() == Some("thumb");
    let lower_name = file.filename().to_ascii_lowercase();
    let is_generic_mime =
        file.content_type.is_empty() || file.content_type == "application/octet-stream";
    let generic_pdf = is_generic_mime && lower_name.ends_with(".pdf");
    if preview_pdf && file.content_type != "application/pdf" && !generic_pdf {
        return json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "attachment_preview_unavailable",
        );
    }
    let effective_thumb_mime: Option<&str> = if preview_thumb {
        match file.content_type.as_str() {
            "image/png" | "image/jpeg" | "image/gif" | "image/webp" => {
                Some(file.content_type.as_str())
            }
            _ if is_generic_mime && lower_name.ends_with(".png") => Some("image/png"),
            _ if is_generic_mime
                && (lower_name.ends_with(".jpg") || lower_name.ends_with(".jpeg")) =>
            {
                Some("image/jpeg")
            }
            _ if is_generic_mime && lower_name.ends_with(".gif") => Some("image/gif"),
            _ if is_generic_mime && lower_name.ends_with(".webp") => Some("image/webp"),
            _ => None,
        }
    } else {
        None
    };
    let design_thumbnail = if preview_thumb && effective_thumb_mime.is_none() {
        crate::mail_thumbnail::DesignFormat::from_metadata(&file.content_type, &lower_name)
    } else {
        None
    };
    let preview_unavailable = || {
        json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "attachment_preview_unavailable",
        )
    };
    if preview_thumb && effective_thumb_mime.is_none() && design_thumbnail.is_none() {
        return preview_unavailable();
    }
    let limit = q.max_bytes.map_or(32 * 1024 * 1024, |limit| limit as usize);
    let limit = if design_thumbnail.is_some() {
        limit.min(crate::mail_thumbnail::MAX_SOURCE_BYTES)
    } else {
        limit
    };
    if file.byte_size.unwrap_or(0) > limit as u64 {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit");
    }
    let Some(ref gs) = cfg.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Ok(Some((ws, account_uuid, _, _, _, auth_generation))) =
        gs.resolve_account_identity(&acc.grant_id).await
    else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let purpose = if preview_pdf {
        crate::mail_asset_reader::AssetReadPurpose::PdfPreview
    } else if preview_thumb && design_thumbnail.is_none() {
        crate::mail_asset_reader::AssetReadPurpose::Thumbnail
    } else {
        crate::mail_asset_reader::AssetReadPurpose::AttachmentDownload
    };
    let source_revision = crate::mail_asset_reader::compute_part_source_revision(
        file.id,
        &file.content_type,
        file.byte_size,
        file.cid,
    );
    let asset_mime = effective_thumb_mime.unwrap_or(file.content_type.as_str());
    let source = crate::mail_asset_reader::read_mail_asset_bytes(
        &state,
        &acc,
        ws,
        account_uuid,
        i64::from(auth_generation),
        &pid,
        file.id,
        file.cid,
        &source_revision,
        asset_mime,
        file.inline_only,
        purpose,
        limit,
    );
    if let Some(format) = design_thumbnail {
        let thumbnail = match crate::mail_thumbnail::render(format, source).await {
            Ok(thumbnail) => thumbnail,
            Err(code) => return json_error(mail_error_status(code), code),
        };
        let mut response = Response::new(Body::from(thumbnail));
        let headers = response.headers_mut();
        apply_api_headers(headers);
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/webp"));
        headers.insert(
            header::HeaderName::from_static("x-getrich-mail-variant"),
            HeaderValue::from_static("thumbnail"),
        );
        return response;
    }
    let bytes = match source.await {
        Ok(bytes) => bytes,
        Err(e) => return json_error(mail_error_status(e.code), e.code),
    };
    let safe_name: String = {
        file.filename()
            .chars()
            .map(|c| {
                if c.is_control() || c == '/' || c == '\\' {
                    '_'
                } else {
                    c
                }
            })
            .collect()
    };
    let encoded: String = url::form_urlencoded::byte_serialize(safe_name.as_bytes()).collect();
    let mut res = Response::new(Body::from(bytes.as_ref().clone()));
    *res.status_mut() = StatusCode::OK;
    apply_api_headers(res.headers_mut());
    let content_type = if preview_pdf {
        "application/pdf"
    } else {
        effective_thumb_mime.unwrap_or("application/octet-stream")
    };
    if let Ok(ct) = HeaderValue::from_str(content_type) {
        res.headers_mut().insert(header::CONTENT_TYPE, ct);
    }
    if preview_thumb {
        res.headers_mut().insert(
            header::HeaderName::from_static("x-getrich-mail-variant"),
            HeaderValue::from_static("original-fallback"),
        );
    }
    if let Ok(disp) = HeaderValue::from_str(&format!(
        "{}; filename={}; filename*=UTF-8''{encoded}",
        if preview_pdf { "inline" } else { "attachment" },
        if preview_pdf {
            "attachment.pdf"
        } else {
            "attachment"
        }
    )) {
        res.headers_mut().insert(header::CONTENT_DISPOSITION, disp);
    }
    res
}

#[utoipa::path(
    get,
    path = "/api/mail/unread-count",
    operation_id = "mailUnreadCount",
    params(AccountQuery),
    responses((status = 200, description = "mailUnreadCount", body = MailUnreadCountResponse))
)]
pub async fn get_unread_count(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !cfg.enabled {
        return json_ok(
            StatusCode::OK,
            &MailUnreadCountResponse { unread_count: None },
        );
    }
    let cache_scope =
        getrich_infra::CacheKeyBuilder::mail_scope(&cfg.app_id, cfg.region, &acc.grant_id);
    let unread = state
        .infra
        .cache
        .get_or_load::<Option<u64>, (), _, _>(
            getrich_infra::CachePolicyId::MailUnreadCount,
            &cache_scope,
            "unread_count",
            "inbox",
            || async {
                let Some(ref archive) = mail.archive else {
                    return Ok(None);
                };
                archive
                    .inbox_unread_count(&cfg.app_id, cfg.region, &acc.grant_id)
                    .await
                    .map_err(|_| ())
            },
        )
        .await
        .unwrap_or(None);

    json_ok(
        StatusCode::OK,
        &MailUnreadCountResponse {
            unread_count: unread,
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/mail/total-count",
    operation_id = "mailTotalCount",
    params(AccountQuery),
    responses((status = 200, description = "mailTotalCount", body = MailTotalCountResponse))
)]
pub async fn get_total_count(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let cache_scope =
        getrich_infra::CacheKeyBuilder::mail_scope(&cfg.app_id, cfg.region, &acc.grant_id);
    let total_count = match state
        .infra
        .cache
        .get_or_load(
            getrich_infra::CachePolicyId::MailTotalCount,
            &cache_scope,
            "total_count",
            "inbox",
            || async {
                if let Some(ref archive) = mail.archive {
                    archive
                        .inbox_conversation_total(&cfg.app_id, cfg.region, &acc.grant_id)
                        .await
                        .map_err(|_| ())
                } else {
                    Ok(None)
                }
            },
        )
        .await
    {
        Ok(total) => total,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    json_ok(StatusCode::OK, &MailTotalCountResponse { total_count })
}

#[utoipa::path(
    get,
    path = "/api/mail/sidebar-counts",
    operation_id = "mailSidebarCounts",
    params(AccountQuery),
    responses((status = 200, description = "mailSidebarCounts", body = MailSidebarCountsResponse))
)]
pub async fn get_sidebar_counts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let cache_scope =
        getrich_infra::CacheKeyBuilder::mail_scope(&cfg.app_id, cfg.region, &acc.grant_id);
    let (all_count, important_count, junk_unread_count, trash_unread_count) = match state
        .infra
        .cache
        .get_or_load(
            getrich_infra::CachePolicyId::MailSidebarCounts,
            &cache_scope,
            "sidebar_counts",
            "default",
            || async {
                if let Some(ref archive) = mail.archive {
                    archive
                        .sidebar_conversation_counts(&cfg.app_id, cfg.region, &acc.grant_id)
                        .await
                        .map_err(|_| ())
                } else {
                    Ok((None, None, None, None))
                }
            },
        )
        .await
    {
        Ok(total) => total,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    json_ok(
        StatusCode::OK,
        &MailSidebarCountsResponse {
            all_count,
            important_count,
            junk_unread_count,
            trash_unread_count,
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/mail/notification-preview",
    operation_id = "mailNotificationPreview",
    params(AccountQuery),
    responses((status = 200, description = "mailNotificationPreview", body = MailNotificationPreviewResponse))
)]
pub async fn get_notification_preview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    let Some(ref archive) = mail.archive else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error");
    };
    let rows = match sqlx::query_as::<
        _,
        (
            String,
            uuid::Uuid,
            String,
            Option<String>,
            Option<i64>,
            Option<Value>,
        ),
    >(
        "SELECT external_message_id, local_thread_id, subject, snippet, ts, sender
         FROM facai.read_gmail_notification_preview($1, $2, $3)",
    )
    .bind(&cfg.app_id)
    .bind(cfg.region)
    .bind(&acc.grant_id)
    .fetch_all(archive.pool())
    .await
    {
        Ok(rows) => rows,
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
    };
    let mut messages = Vec::with_capacity(rows.len());
    for (mid, thread_id, subject, snippet, ts, sender_val) in rows {
        let sender = sender_val
            .as_ref()
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|p| {
                p.get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("")
            .to_string();
        let sender_email = sender_val
            .as_ref()
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|p| p.get("email").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        messages.push(MailPreviewItem {
            id: mail.opaque_handle(&["preview-message", &scope, &mid]),
            timestamp: ts.unwrap_or(0).max(0) as u64,
            sender,
            sender_email,
            subject,
            snippet: snippet.unwrap_or_default(),
            thread_id: Some(thread_id.to_string()),
        });
    }
    json_ok(
        StatusCode::OK,
        &MailNotificationPreviewResponse { messages },
    )
}

#[utoipa::path(
    get,
    path = "/api/mail/sync-status",
    operation_id = "mailSync",
    params(AccountQuery),
    responses((status = 200, description = "mailSync", body = MailSyncStatus))
)]
pub async fn get_sync_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Some(ref gs) = state.gmail_store {
        match gs.resolve_account_scope(&acc.grant_id).await {
            Ok(Some((ws, account_uuid, _, _))) => {
                return match gmail_sync_snapshot(&state.infra, &mail, &cfg, &acc, ws, account_uuid)
                    .await
                {
                    Ok(status) => json_ok(StatusCode::OK, &status),
                    Err(response) => response,
                };
            }
            Ok(None) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
        }
    }
    let Some(ref archive) = mail.archive else {
        return json_ok(
            StatusCode::OK,
            &MailSyncStatus {
                enabled: false,
                state: "disabled".to_string(),
                synced_count: 0,
                total_count: None,
                last_completed_at: None,
                last_manual_completed_at: None,
                last_synced_at: None,
                last_received_at: None,
                data_revision: None,
                processed_history_id: None,
                observed_latest_history_id: None,
                last_observed_at: None,
                unresolved_bad_messages: None,
                error: None,
                finished_at: None,
                requested: None,
            },
        );
    };
    sync_status_response(
        archive,
        &cfg.app_id,
        cfg.region,
        &acc.grant_id,
        cfg.sync_enabled,
        None,
    )
    .await
}

#[utoipa::path(
    get,
    path = "/api/mail/sync-status-batch",
    operation_id = "mailSyncBatch",
    params(MailSyncBatchQuery),
    responses(
        (status = 200, description = "Mailbox-scoped status for each requested opaque ID", body = MailSyncBatchResponse),
        (status = 400, description = "Invalid or oversized batch"),
        (status = 401, description = "Login required"),
        (status = 403, description = "Forbidden"),
        (status = 503, description = "Storage unavailable")
    )
)]
pub async fn get_sync_status_batch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailSyncBatchQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(requested) = q.account_ids() else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    // The guard already loaded the current account directory once. Never
    // resolve raw IDs or accept a client-supplied workspace/database scope.
    let authorized: HashMap<String, uuid::Uuid> = cfg
        .accounts
        .iter()
        .map(|acc| {
            (
                account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &acc.grant_id),
                acc.account_id,
            )
        })
        .collect();
    let ids: Vec<_> = requested
        .iter()
        .filter_map(|id| authorized.get(*id).copied())
        .collect();
    let snapshots = if ids.is_empty() {
        HashMap::new()
    } else {
        match gmail_sync_snapshots(&state.infra, &cfg, &ids).await {
            Ok(value) => value,
            Err(response) => return response,
        }
    };
    let items = requested
        .into_iter()
        .map(
            |account| match authorized.get(account).and_then(|id| snapshots.get(id)) {
                Some(status) => MailSyncBatchItem::Ok {
                    account: account.to_owned(),
                    status: Box::new(status.clone()),
                },
                None => MailSyncBatchItem::Error {
                    account: account.to_owned(),
                    error: "mail_not_connected".to_owned(),
                },
            },
        )
        .collect();
    json_ok(StatusCode::OK, &MailSyncBatchResponse { items })
}

async fn gmail_sync_snapshot(
    infra: &getrich_infra::InfraRuntime,
    _mail: &MailRuntime,
    cfg: &LoadedMailConfig,
    _acc: &StoredGmailAccount,
    _ws: uuid::Uuid,
    account_uuid: uuid::Uuid,
) -> Result<MailSyncStatus, Response> {
    gmail_sync_snapshots(infra, cfg, &[account_uuid])
        .await?
        .remove(&account_uuid)
        .ok_or_else(|| json_error(StatusCode::CONFLICT, "mail_not_connected"))
}

async fn gmail_sync_snapshots(
    infra: &getrich_infra::InfraRuntime,
    cfg: &LoadedMailConfig,
    accounts: &[uuid::Uuid],
) -> Result<HashMap<uuid::Uuid, MailSyncStatus>, Response> {
    type Row = (
        uuid::Uuid,
        String,
        Option<String>,
        bool,
        i64,
        i64,
        Option<chrono::DateTime<Utc>>,
        Option<chrono::DateTime<Utc>>,
        Option<String>,
        Option<String>,
        Option<chrono::DateTime<Utc>>,
        Option<i64>,
        Option<String>,
        bool,
        Option<i64>,
        Option<chrono::DateTime<Utc>>,
    );
    let unavailable = || json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error");
    let gs = cfg.gmail_store.as_ref().ok_or_else(unavailable)?;
    let rows = sqlx::query_as::<_, Row>(
        "SELECT account_id, auth_status, sync_status, manual_resync_requested,
         synced_count, data_revision, last_full_sync_at, last_history_sync_at,
         history_id_text, observed_text, last_observed_at, unresolved_bad, last_error, cache_invalidation_pending, provider_messages_total, last_received_at
         FROM facai.gmail_batch_sync_status_v3($1,$2)",
    )
    .bind(&cfg.app_id)
    .bind(accounts)
    .fetch_all(gs.pool())
    .await
    .map_err(|_| unavailable())?;
    // An already committed revision must not be exposed while its previous
    // cached projection is still addressable. Only status queries that
    // actually observe pending work pay this synchronization cost; ordinary
    // cache-hit reads never query PostgreSQL for a revision. Preserve the
    // captured revision (do not reread a potentially newer, unfenced one).
    if infra.client.mode().cache_enabled() {
        let pending = rows.iter().filter(|row| row.13).filter_map(|row| {
            cfg.accounts
                .iter()
                .find(|account| account.account_id == row.0)
        });
        use futures::StreamExt;
        futures::stream::iter(pending)
            .for_each_concurrent(4, |account| async move {
                crate::state::flush_mail_scope_if_pending(
                    infra,
                    gs.pool(),
                    &cfg.app_id,
                    cfg.region,
                    &account.grant_id,
                )
                .await;
            })
            .await;
    }
    let enabled = cfg.enabled && cfg.sync_enabled;
    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                auth_status,
                sync_status,
                manual_requested,
                count,
                revision,
                last_full,
                last_history,
                history,
                observed,
                last_observed,
                unresolved,
                error,
                _cache_invalidation_pending,
                provider_messages_total,
                last_received_at,
            )| {
                let state = if !enabled {
                    "disabled".to_owned()
                } else if auth_status != "active" {
                    auth_status
                } else if manual_requested {
                    "bootstrapping".to_owned()
                } else {
                    let state = sync_status.unwrap_or_else(|| "idle".to_owned());
                    if unresolved.unwrap_or(0) > 0 && state == "idle" {
                        "repair_pending".to_owned()
                    } else {
                        state
                    }
                };
                (
                    id,
                    MailSyncStatus {
                        enabled,
                        state,
                        synced_count: count.max(0) as u64,
                        total_count: provider_messages_total.and_then(|n| u64::try_from(n).ok()),
                        last_completed_at: last_full.map(|d| d.to_rfc3339()),
                        last_manual_completed_at: None,
                        last_synced_at: last_history.map(|d| d.to_rfc3339()),
                        last_received_at: last_received_at.map(|d| d.to_rfc3339()),
                        data_revision: Some(revision.to_string()),
                        processed_history_id: history,
                        observed_latest_history_id: observed,
                        last_observed_at: last_observed.map(|d| d.to_rfc3339()),
                        unresolved_bad_messages: unresolved.map(|n| n.max(0) as u64),
                        error,
                        finished_at: None,
                        requested: None,
                    },
                )
            },
        )
        .collect())
}

async fn sync_status_response(
    archive: &getrich_db::mail_archive::MailArchiveStore,
    app_id: &str,
    region: &str,
    grant: &str,
    sync_enabled: bool,
    requested: Option<bool>,
) -> Response {
    match archive.status(app_id, region, grant).await {
        Ok(val) => {
            let Some(synced_count) = val.get("syncedCount").and_then(Value::as_u64) else {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
            };
            let raw_state = val
                .get("state")
                .and_then(|v| v.as_str())
                .unwrap_or("idle")
                .to_string();
            let status = MailSyncStatus {
                enabled: sync_enabled,
                state: if sync_enabled {
                    raw_state
                } else {
                    "disabled".to_string()
                },
                synced_count,
                total_count: val.get("totalCount").and_then(|v| v.as_u64()),
                last_completed_at: val
                    .get("lastCompletedAt")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                last_manual_completed_at: val
                    .get("lastManualCompletedAt")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                // The worker only advances this marker after successful sync.
                // A completed scan/repair pass can still have unresolved mail.
                last_synced_at: val
                    .get("lastSyncedAt")
                    .and_then(Value::as_str)
                    .filter(|raw| chrono::DateTime::parse_from_rfc3339(raw).is_ok())
                    .map(str::to_owned),
                last_received_at: None,
                error: val
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                finished_at: val
                    .get("finishedAt")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                requested,
                data_revision: None,
                processed_history_id: None,
                observed_latest_history_id: None,
                last_observed_at: None,
                unresolved_bad_messages: None,
            };
            json_ok(StatusCode::OK, &status)
        }
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/mail/sync-retry",
    operation_id = "mailSyncRetry",
    request_body = Option<getrich_core::contracts::EmptyObject>,
    params(AccountQuery),
    responses((status = 200, description = "mailSyncRetry", body = MailSyncStatus))
)]
pub async fn post_sync_retry(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acct, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(gs) = cfg.gmail_store.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error");
    };
    let (ws, account_uuid, _, auth, _, generation) =
        match gs.resolve_account_identity(&acct.grant_id).await {
            Ok(Some(v)) => v,
            Ok(None) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
        };
    if !cfg.enabled || !cfg.sync_enabled || auth != "active" {
        let mut status =
            match gmail_sync_snapshot(&state.infra, &mail, &cfg, &acct, ws, account_uuid).await {
                Ok(v) => v,
                Err(r) => return r,
            };
        status.state = if cfg.enabled && cfg.sync_enabled {
            auth
        } else {
            "disabled".to_owned()
        };
        status.error = (cfg.enabled && cfg.sync_enabled).then(|| "provider_auth".to_owned());
        status.requested = Some(false);
        return json_ok(StatusCode::OK, &status);
    }
    let sync = match gs.get_sync_state(ws, account_uuid).await {
        Ok(v) => v,
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
    };
    let mut status =
        match gmail_sync_snapshot(&state.infra, &mail, &cfg, &acct, ws, account_uuid).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    if sync
        .as_ref()
        .and_then(|s| s.cooldown_until)
        .is_some_and(|until| until > Utc::now())
    {
        status.state = "rate_limited".to_owned();
        status.requested = Some(false);
        status.error = Some("provider_limit".to_owned());
    } else {
        // Persist the mailbox-only intent, even if its previous run is active.
        // The worker uses its existing lease/checkpoint and never bypasses cooldown.
        match gs
            .request_targeted_sync(ws, account_uuid, generation, false)
            .await
        {
            Ok(true) => status.requested = Some(true),
            Ok(false) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
        }
        if sync.as_ref().is_some_and(|s| {
            s.sync_lease_token.is_some()
                && s.sync_lease_until.is_some_and(|until| until > Utc::now())
        }) {
            status.state = "syncing".to_owned();
        }
    }
    json_ok(StatusCode::OK, &status)
}

#[utoipa::path(
    post,
    path = "/api/mail/resync",
    operation_id = "mailResync",
    request_body = Option<getrich_core::contracts::EmptyObject>,
    params(AccountQuery),
    responses((status = 200, description = "mailResync", body = MailSyncStatus))
)]
pub async fn post_resync(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acct, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(gs) = cfg.gmail_store.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error");
    };
    let (ws, account_uuid, _, auth, _, generation) =
        match gs.resolve_account_identity(&acct.grant_id).await {
            Ok(Some(v)) => v,
            Ok(None) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
        };
    if !cfg.enabled || !cfg.sync_enabled || auth != "active" {
        let mut status =
            match gmail_sync_snapshot(&state.infra, &mail, &cfg, &acct, ws, account_uuid).await {
                Ok(v) => v,
                Err(r) => return r,
            };
        status.state = if cfg.enabled && cfg.sync_enabled {
            auth
        } else {
            "disabled".to_owned()
        };
        status.error = (cfg.enabled && cfg.sync_enabled).then(|| "provider_auth".to_owned());
        status.requested = Some(false);
        return json_ok(StatusCode::OK, &status);
    }
    // Schedule a durable, identity-guarded non-destructive full scan.
    match gs
        .request_targeted_sync(ws, account_uuid, generation, true)
        .await
    {
        Ok(true) => {}
        Ok(false) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
    }
    let mut status =
        match gmail_sync_snapshot(&state.infra, &mail, &cfg, &acct, ws, account_uuid).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    status.requested = Some(true);
    status.state = "bootstrapping".to_owned();
    json_ok(StatusCode::OK, &status)
}

#[utoipa::path(
    get,
    path = "/api/mail/connection-check",
    operation_id = "mailConnectionCheck",
    params(AccountQuery),
    responses((status = 200, description = "mailConnectionCheck", body = MailConnectionCheckResponse))
)]
pub async fn get_connection_check(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (acct, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    match gmail_authorization_details(&cfg, &acct).await {
        Ok(details) => json_ok(
            StatusCode::OK,
            &MailConnectionCheckResponse {
                state: details.state,
                checked_at: details.checked_at,
            },
        ),
        Err(r) => r,
    }
}

#[utoipa::path(
    get,
    path = "/api/mail/connection-details",
    operation_id = "mailConnectionDetails",
    params(AccountQuery),
    responses((status = 200, description = "mailConnectionDetails", body = getrich_core::contracts::MailConnectionDetailsResponse))
)]
pub async fn get_connection_details(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (_mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (acct, _) = match resolve_scoped_account(&state, &_mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    match gmail_authorization_details(&cfg, &acct).await {
        Ok(details) => json_ok(StatusCode::OK, &details),
        Err(r) => r,
    }
}

async fn gmail_authorization_details(
    cfg: &LoadedMailConfig,
    acct: &StoredGmailAccount,
) -> Result<getrich_core::contracts::MailConnectionDetailsResponse, Response> {
    let Some(store) = cfg.gmail_store.as_ref() else {
        return Err(json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"));
    };
    type AuthInfo = (
        uuid::Uuid,
        i32,
        chrono::DateTime<Utc>,
        Option<chrono::DateTime<Utc>>,
    );
    let info = sqlx::query_as::<_, AuthInfo>(
        "SELECT workspace_id, auth_generation, bound_at, oauth_changed_at
           FROM facai.gmail_account_authorization_info($1,$2)",
    )
    .bind(&cfg.app_id)
    .bind(acct.account_id)
    .fetch_optional(store.pool())
    .await;
    let (ws, generation, bound_at, oauth_changed_at) = match info {
        Ok(Some(v)) => v,
        Ok(None) => return Err(json_error(StatusCode::CONFLICT, "mail_not_connected")),
        Err(_) => return Err(json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")),
    };
    let credentials = match store.read_credentials(ws, acct.account_id).await {
        Ok(v) => v,
        Err(_) => return Err(json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")),
    };
    let matching = credentials.as_ref().filter(|c| {
        c.auth_generation == generation
            && c.oauth_client_id.as_deref() == Some(cfg.app_id.as_str())
            && c.verified_email.eq_ignore_ascii_case(&acct.email)
    });
    let health =
        if acct.auth_status != "active" || matching.is_none_or(|c| c.auth_state != "active") {
            MailHealthState::Reauthorize
        } else if cfg.enabled {
            MailHealthState::Connected
        } else {
            MailHealthState::Unknown
        };
    Ok(getrich_core::contracts::MailConnectionDetailsResponse {
        state: health,
        checked_at: Utc::now().to_rfc3339(),
        scopes: matching.map(|c| c.tokens.scopes.clone()),
        created_at: Some(bound_at.to_rfc3339()),
        updated_at: oauth_changed_at.map(|d| d.to_rfc3339()),
    })
}

#[utoipa::path(
    get,
    path = "/api/mail/connection-test",
    operation_id = "mailConnectionTest",
    params(AccountQuery),
    responses((status = 200, description = "mailConnectionTest", body = MailConnectionTestResponse))
)]
pub async fn get_connection_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (acct, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(store) = cfg.gmail_store.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error");
    };
    let (ws, account_uuid, _, _) = match store.resolve_account_scope(&acct.grant_id).await {
        Ok(Some(v)) => v,
        Ok(None) => return json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
    };
    let Ok((_, gmail_settings)) = crate::gmail_mail_ops::load_gmail_settings(&state) else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let result = crate::gmail_mail_ops::authenticated_read(
        &state,
        &gmail_settings,
        ws,
        account_uuid,
        &acct.grant_id,
        |token| {
            let settings = &gmail_settings;
            let state = &state;
            let acct = &acct;
            async move {
                let profile = state
                    .gmail_client
                    .get_profile(
                        settings,
                        &acct.grant_id,
                        &token,
                        getrich_integrations::gmail::RequestPriority::Interactive,
                    )
                    .await?;
                if !profile.email_address.eq_ignore_ascii_case(&acct.email) {
                    return Ok(false);
                }
                state
                    .gmail_client
                    .list_messages(
                        settings,
                        &acct.grant_id,
                        &token,
                        getrich_integrations::gmail::ListMessagesParams {
                            max_results: 1,
                            ..Default::default()
                        },
                        getrich_integrations::gmail::RequestPriority::Interactive,
                    )
                    .await?;
                Ok(true)
            }
        },
    )
    .await;
    match result {
        Ok(true) => json_ok(
            StatusCode::OK,
            &MailConnectionTestResponse {
                state: MailHealthState::Connected,
                checked_at: Utc::now().to_rfc3339(),
                readable: true,
            },
        ),
        Ok(false) => json_error(StatusCode::CONFLICT, "mail_reauth_required"),
        Err(e) if e.kind == getrich_integrations::gmail::types::GmailErrorKind::AuthRevoked => {
            json_ok(
                StatusCode::OK,
                &MailConnectionTestResponse {
                    state: MailHealthState::Reauthorize,
                    checked_at: Utc::now().to_rfc3339(),
                    readable: false,
                },
            )
        }
        Err(e) => json_error(mail_error_status(e.code), e.code),
    }
}

#[utoipa::path(
    get,
    path = "/api/mail/webhook-status",
    operation_id = "mailWebhookStatus",
    params(AccountQuery),
    responses((status = 200, description = "mailWebhookStatus", body = getrich_core::contracts::MailWebhookStatusResponse))
)]
pub async fn get_webhook_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (account, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let gmail_cfg = state
        .integrations
        .as_ref()
        .and_then(|admin| admin.gmail.borrow().clone());
    let Some(gmail_cfg) = gmail_cfg else {
        return json_ok(
            StatusCode::OK,
            &MailWebhookStatusResponse {
                state: "not_configured".to_owned(),
                message_events: Vec::new(),
            },
        );
    };
    let registration = if !gmail_cfg.enabled || !gmail_cfg.sync_enabled || !gmail_cfg.pubsub_enabled
    {
        "inactive"
    } else if !gmail_cfg.pubsub_push_config_complete() {
        "not_configured"
    } else if account.auth_status != "active" {
        "inactive"
    } else if let Some(store) = state.gmail_store.as_ref() {
        match store.resolve_account_scope(&account.grant_id).await {
            Ok(Some((ws, acct, _, _))) => match store.get_sync_state(ws, acct).await {
                Ok(Some(sync)) => {
                    if sync.watch_last_error.is_some() {
                        "failing"
                    } else if sync.watch_expiration.is_some_and(|exp| exp <= Utc::now()) {
                        "failed"
                    } else if sync.watch_expiration.is_some()
                        && sync.watch_renewed_at.is_some()
                        && sync.watch_topic == gmail_cfg.full_topic_name()
                        && sync.watch_client_id.as_deref() == Some(gmail_cfg.client_id.as_str())
                    {
                        // Registration alone is not evidence that a push actually arrived.
                        let verified = match serde_json::to_string(&gmail_cfg) {
                            Ok(config) => store
                                .has_verified_pubsub_delivery(
                                    ws,
                                    acct,
                                    &store.pubsub_verification_key(&config),
                                    Utc::now() - chrono::Duration::days(7),
                                )
                                .await
                                .unwrap_or(false),
                            Err(_) => false,
                        };
                        if verified { "verified" } else { "active" }
                    } else {
                        "unknown"
                    }
                }
                Ok(None) => "unknown",
                Err(_) => "unavailable",
            },
            Ok(None) => "unknown",
            Err(_) => "unavailable",
        }
    } else {
        "unavailable"
    };
    json_ok(
        StatusCode::OK,
        &MailWebhookStatusResponse {
            // 'active' is proof of registration, not guaranteed delivery; polling
            // remains authoritative. Never claim active just from config settings.
            state: registration.to_owned(),
            message_events: if matches!(registration, "active" | "verified") {
                [
                    "messagesAdded",
                    "messagesDeleted",
                    "labelsAdded",
                    "labelsRemoved",
                ]
                .into_iter()
                .map(str::to_owned)
                .collect()
            } else {
                Vec::new()
            },
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/mail/health-summary",
    operation_id = "mailHealthSummary",
    responses((status = 200, description = "mailHealthSummary", body = getrich_core::contracts::MailHealthSummaryResponse))
)]
pub async fn get_health_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Some(ref archive) = mail.archive else {
        return json_ok(
            StatusCode::OK,
            &getrich_core::contracts::MailHealthSummaryResponse {
                overall_status: "degraded".to_owned(),
                window_description: "本地归档存储未启用".to_owned(),
                webhook_pending: 0,
                webhook_retrying: 0,
                webhook_exhausted_7d: 0,
                webhook_errors_7d: 0,
                webhook_recent_failures: Vec::new(),
                latest_webhook_received_at: None,
                latest_webhook_finished_at: None,
                send_succeeded_7d: 0,
                send_unconfirmed: 0,
                send_failed_7d: 0,
                accounts: Vec::new(),
                notifications: None,
            },
        );
    };
    let raw = match archive.health_summary(&cfg.app_id, cfg.region).await {
        Ok(val) => val,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    let mut accounts = crate::notifications::mail_health_accounts(&raw);
    for acc in &mut accounts {
        acc.account_id =
            account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &acc.account_id);
    }
    let webhook_pending = raw["webhookPending"].as_i64().unwrap_or(0);
    let webhook_retrying = raw["webhookRetrying"].as_i64().unwrap_or(0);
    let webhook_exhausted_7d = raw["webhookExhausted7d"].as_i64().unwrap_or(0);
    let webhook_errors_7d = raw["webhookErrors7d"].as_i64().unwrap_or(0);
    let webhook_unresolved_errors = raw["webhookUnresolvedErrors"].as_i64().unwrap_or(0);
    let webhook_recent_failures: Vec<getrich_core::contracts::MailWebhookFailureSummary> = raw
        .get("webhookRecentFailures")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let send_succeeded_7d = raw["sendSucceeded7d"].as_i64().unwrap_or(0);
    let send_unconfirmed = raw["sendUnconfirmed"].as_i64().unwrap_or(0);
    let send_failed_7d = raw["sendFailed7d"].as_i64().unwrap_or(0);
    let notification_health = if headers
        .get("x-getrich-mail-health")
        .is_some_and(|version| version == "2")
        && let (Some(runtime), Some(session)) = (&state.notifications, session.as_ref())
    {
        let workspace = crate::state::push_encryption_workspace(&state.config);
        let subject = crate::state::notification_subject(&state.config, &session.email);
        match runtime.store.mail_health(workspace, &subject).await {
            Ok(health) => Some(health),
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
        }
    } else {
        None
    };
    let notification_delayed = notification_health.as_ref().is_some_and(|health| {
        health.failed_jobs_7d > 0
            || health
                .oldest_due_at
                .is_some_and(|due| Utc::now() - due >= chrono::Duration::minutes(2))
    });
    let webhook_overdue = if cfg.sync_enabled {
        match archive.has_overdue_webhooks(&cfg.app_id, cfg.region).await {
            Ok(overdue) => overdue,
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
        }
    } else {
        false
    };
    let has_error = send_failed_7d > 0
        || accounts
            .iter()
            .any(|a| !a.connected || crate::notifications::sync_failed(a));
    let has_degraded = !cfg.sync_enabled
        || notification_delayed
        || webhook_overdue
        || webhook_retrying > 0
        || webhook_unresolved_errors > 0
        || send_unconfirmed > 0
        || accounts.iter().any(|a| {
            a.sync_error.is_some()
                || a.sync_attempts > 0
                || matches!(
                    a.sync_state.as_str(),
                    "repair_needed"
                        | "repair_pending"
                        | "rate_limited"
                        | "retrying"
                        | "history_expired"
                        | "bootstrapping"
                )
        });
    let overall_status = if has_error {
        "error"
    } else if has_degraded {
        "degraded"
    } else {
        "healthy"
    };
    json_ok(
        StatusCode::OK,
        &getrich_core::contracts::MailHealthSummaryResponse {
            overall_status: overall_status.to_owned(),
            window_description: "实时同步与 Webhook 队列 + 最近 7 天发件/异常统计".to_owned(),
            webhook_pending,
            webhook_retrying,
            webhook_exhausted_7d,
            webhook_errors_7d,
            webhook_recent_failures,
            latest_webhook_received_at: raw["latestWebhookReceivedAt"]
                .as_str()
                .map(ToOwned::to_owned),
            latest_webhook_finished_at: raw["latestWebhookFinishedAt"]
                .as_str()
                .map(ToOwned::to_owned),
            send_succeeded_7d,
            send_unconfirmed,
            send_failed_7d,
            accounts,
            notifications: notification_health.map(|health| {
                getrich_core::contracts::MailNotificationHealthSummary {
                    queued: health.queued,
                    oldest_due_at: health.oldest_due_at.map(|due| due.to_rfc3339()),
                    failed_jobs_7d: health.failed_jobs_7d,
                    processed_without_delivery_7d: health.processed_without_delivery_7d,
                    foreground_acknowledged_7d: health.foreground_acknowledged_7d,
                    push_service_accepted_7d: health.push_service_accepted_7d,
                    active_subscriptions: health.active_subscriptions,
                }
            }),
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/mail/aliases",
    operation_id = "mailAliases",
    params(AccountQuery),
    responses((status = 200, description = "mailAliases", body = getrich_core::contracts::MailAliasesResponse))
)]
pub async fn get_aliases(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    if let Err(r) = guard_mail_request(&state, &headers, "GET", &uri).await {
        return r;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    if let Ok(Some((acct, ws, account_uuid))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        return match crate::gmail_mail_ops::fetch_gmail_aliases(&state, &acct, ws, account_uuid)
            .await
        {
            Ok(res) => json_ok(StatusCode::OK, &res),
            Err(e) => json_error(crate::routes::mail::mail_error_status(e.code), e.code),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    post,
    path = "/api/mail/unread",
    operation_id = "mailUnread",
    request_body = MailUnreadRequest,
    params(getrich_core::contracts::MailMutationQuery),
    responses((status = 200, description = "mailUnread", body = MailUnreadResponse))
)]
pub async fn post_unread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<getrich_core::contracts::MailMutationQuery>,
    body: Bytes,
) -> Response {
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    if let Ok(Some((acct, ws, account_uuid))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let req = match parse_mail_body::<MailUnreadRequest>(
            &headers,
            &body,
            MAX_BODY_BYTES,
            "invalid_mail_input",
        ) {
            Ok(r) if r.is_valid() => r,
            Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
            Err(r) => return r,
        };
        let scope = mail.opaque_handle(&["scope", &cfg.app_id, &acct.grant_id]);
        let target_msg_id = if let Some(ref msg_ref) = req.message {
            match resolve_message_ref(&mail, &cfg, &scope, &acct.grant_id, msg_ref, &req.thread)
                .await
            {
                Ok((ext_mid, _)) => Some(ext_mid),
                Err(err) => return mail_error_response(err),
            }
        } else {
            None
        };
        return match crate::gmail_mail_ops::apply_thread_unread(
            &state,
            &acct,
            ws,
            account_uuid,
            &owner_scope,
            &req.thread,
            target_msg_id.as_deref(),
            req.unread,
            q.async_mode.unwrap_or(false),
        )
        .await
        {
            Ok(res) => json_ok(StatusCode::OK, &res),
            Err(e) => json_error(crate::routes::mail::mail_error_status(e.code), e.code),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    post,
    path = "/api/mail/star",
    operation_id = "mailStar",
    request_body = MailStarRequest,
    params(getrich_core::contracts::MailMutationQuery),
    responses((status = 200, description = "mailStar", body = MailStarResponse))
)]
pub async fn post_star(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<getrich_core::contracts::MailMutationQuery>,
    body: Bytes,
) -> Response {
    let (_mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    if let Ok(Some((acct, ws, account_uuid))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let req = match parse_mail_body::<MailStarRequest>(
            &headers,
            &body,
            MAX_BODY_BYTES,
            "invalid_mail_input",
        ) {
            Ok(request) if request.is_valid() => request,
            Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
            Err(response) => return response,
        };
        return match crate::gmail_mail_ops::apply_thread_star(
            &state,
            &acct,
            ws,
            account_uuid,
            &owner_scope,
            &req.thread,
            req.starred,
            q.async_mode.unwrap_or(false),
        )
        .await
        {
            Ok(res) => json_ok(StatusCode::OK, &res),
            Err(e) => json_error(crate::routes::mail::mail_error_status(e.code), e.code),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    post,
    path = "/api/mail/archive",
    operation_id = "mailArchive",
    request_body = MailTrashRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailArchive", body = MailArchivedResponse))
)]
pub async fn post_archive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (_mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    if let Ok(Some((acct, ws, account_uuid))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let req = match parse_mail_body::<MailTrashRequest>(
            &headers,
            &body,
            MAX_BODY_BYTES,
            "invalid_mail_input",
        ) {
            Ok(r) if r.is_valid() => r,
            Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
            Err(r) => return r,
        };
        return match crate::gmail_mail_ops::apply_thread_archive(
            &state,
            &acct,
            ws,
            account_uuid,
            &owner_scope,
            &req.thread,
            req.restore != Some(true),
        )
        .await
        {
            Ok(res) => json_ok(StatusCode::OK, &res),
            Err(e) => json_error(crate::routes::mail::mail_error_status(e.code), e.code),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    post,
    path = "/api/mail/spam",
    operation_id = "mailSpam",
    request_body = MailThreadActionRequest,
    params(getrich_core::contracts::MailMutationQuery),
    responses((status = 200, description = "mailSpam", body = MailSpammedResponse))
)]
pub async fn post_spam(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<getrich_core::contracts::MailMutationQuery>,
    body: Bytes,
) -> Response {
    let (_mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    if let Ok(Some((acct, ws, account_uuid))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let req = match parse_mail_body::<MailThreadActionRequest>(
            &headers,
            &body,
            MAX_BODY_BYTES,
            "invalid_mail_input",
        ) {
            Ok(r) if r.is_valid() => r,
            Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
            Err(r) => return r,
        };
        return match crate::gmail_mail_ops::apply_thread_spam(
            &state,
            &acct,
            ws,
            account_uuid,
            &owner_scope,
            &req.thread,
            true,
            q.async_mode.unwrap_or(false),
        )
        .await
        {
            Ok(res) => json_ok(StatusCode::OK, &res),
            Err(e) => json_error(crate::routes::mail::mail_error_status(e.code), e.code),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    post,
    path = "/api/mail/trash",
    operation_id = "mailTrash",
    request_body = MailTrashRequest,
    params(getrich_core::contracts::MailMutationQuery),
    responses((status = 200, description = "mailTrash", body = MailTrashResponse))
)]
pub async fn post_trash(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<getrich_core::contracts::MailMutationQuery>,
    body: Bytes,
) -> Response {
    let (_mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    if let Ok(Some((acct, ws, account_uuid))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let req = match parse_mail_body::<MailTrashRequest>(
            &headers,
            &body,
            MAX_BODY_BYTES,
            "invalid_mail_input",
        ) {
            Ok(r) if r.is_valid() => r,
            Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
            Err(r) => return r,
        };
        return match crate::gmail_mail_ops::apply_thread_trash(
            &state,
            &acct,
            ws,
            account_uuid,
            &owner_scope,
            &req.thread,
            req.restore != Some(true),
            q.async_mode.unwrap_or(false),
        )
        .await
        {
            Ok(res) => json_ok(StatusCode::OK, &res),
            Err(e) => json_error(crate::routes::mail::mail_error_status(e.code), e.code),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    get,
    path = "/api/mail/mutation-status",
    operation_id = "mailMutationStatus",
    params(getrich_core::contracts::MailMutationStatusQuery),
    responses((status = 200, description = "Durable mail mutation status", body = getrich_core::contracts::MailMutationStatusResponse),
        (status = "4XX", body = getrich_core::contracts::ApiErrorResponse),
        (status = "5XX", body = getrich_core::contracts::ApiErrorResponse))
)]
pub async fn get_mutation_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<getrich_core::contracts::MailMutationStatusQuery>,
) -> Response {
    use getrich_core::contracts::{MailMutationState, MailMutationStatusResponse};
    let (_mail, _cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let owner = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    let (ws, account_uuid) =
        match crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await {
            Ok(Some((_, ws, account))) => (ws, account),
            Ok(None) => return json_error(StatusCode::NOT_FOUND, "not_found"),
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
        };
    let Some(store) = state.gmail_store.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error");
    };
    let queue = match getrich_db::jobs::BackgroundJobQueue::new(
        store.pool().clone(),
        getrich_db::jobs::SYSTEM_WORKSPACE_ID,
        "mail_mutations",
    ) {
        Ok(queue) => queue,
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
    };
    let Ok(id) = uuid::Uuid::parse_str(&q.job_id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    match queue
        .mail_mutation_status_for_owner(id, &owner, ws, account_uuid)
        .await
    {
        Ok(Some((status, error_code))) => {
            let state = match status.as_str() {
                "succeeded" => MailMutationState::Succeeded,
                "pending" | "running" => MailMutationState::Pending,
                "failed" | "blocked" | "cancelled" => MailMutationState::Failed,
                _ => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
            };
            json_ok(
                StatusCode::OK,
                &MailMutationStatusResponse { state, error_code },
            )
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(_) => json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
    }
}

#[derive(Debug, serde::Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct MailDraftAttachmentUploadQuery {
    #[param(pattern = "^[a-f0-9]{64}$")]
    pub account: String,
    #[param(value_type = uuid::Uuid)]
    pub draft_local_id: String,
    #[param(min_length = 1, max_length = 255)]
    pub filename: String,
    #[param(max_length = 255)]
    pub content_type: Option<String>,
    #[param(max_length = 255)]
    pub content_id: Option<String>,
    #[param(pattern = "^[a-fA-F0-9]{64}$")]
    pub sha256: Option<String>,
    #[param(max_length = 128)]
    pub client_upload_key: Option<String>,
}

#[derive(Debug, serde::Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct MailDraftAttachmentListQuery {
    #[param(pattern = "^[a-f0-9]{64}$")]
    pub account: String,
    #[param(value_type = uuid::Uuid)]
    pub draft_local_id: String,
}

#[derive(Debug, serde::Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct MailDraftAttachmentDeleteQuery {
    #[param(pattern = "^[a-f0-9]{64}$")]
    pub account: String,
    #[param(value_type = uuid::Uuid)]
    pub draft_local_id: String,
    #[param(value_type = Option<uuid::Uuid>)]
    pub attachment_id: Option<String>,
    #[param(min_length = 1, max_length = 128)]
    pub client_upload_key: Option<String>,
    pub prepare_key: Option<uuid::Uuid>,
    pub finish_preparation: Option<bool>,
}

#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailDraftAttachmentDeleteResponse {
    pub deleted: bool,
}

#[utoipa::path(
    post,
    path = "/api/mail/drafts/attachments",
    operation_id = "mailDraftAttachmentUpload",
    params(MailDraftAttachmentUploadQuery),
    request_body(content = inline(super::RawUploadBody), content_type = "application/octet-stream"),
    responses((status = 200, description = "mailDraftAttachmentUpload", body = getrich_core::contracts::MailStagedAttachmentMeta))
)]
pub async fn post_stage_draft_attachment(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailDraftAttachmentUploadQuery>,
    body: Bytes,
) -> Response {
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let valid_acct = AccountQuery {
        account: q.account.clone(),
    }
    .is_valid();
    if !valid_acct {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Ok(draft_local_id) = uuid::Uuid::parse_str(&q.draft_local_id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    };
    let clean_name = q.filename.trim();
    if clean_name.is_empty() || clean_name.len() > 255 || clean_name.chars().any(char::is_control) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    }
    if body.len() > getrich_core::contracts::MAIL_SEND_MAX_RAW_BYTES {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit");
    }
    let computed_sha256 = format!("{:x}", Sha256::digest(&body));
    if let Some(ref expected_sha) = q.sha256
        && !expected_sha.eq_ignore_ascii_case(&computed_sha256)
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    }
    let Some(acct) = cfg.accounts.iter().find(|acc| {
        account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &acc.grant_id) == q.account
    }) else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Some(ref gs) = cfg.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Ok(Some((ws, account_uuid, _, _, _, auth_gen))) =
        gs.resolve_account_identity(&acct.grant_id).await
    else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let content_type = q
        .content_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 255 && !s.chars().any(char::is_control))
        .unwrap_or("application/octet-stream");
    let content_id = q
        .content_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 255 && !s.chars().any(char::is_control));

    let client_upload_key = q
        .client_upload_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control));

    type StagedUploadRow = (uuid::Uuid, String, String, Option<String>, i64, String, i64);
    let row: Result<StagedUploadRow, sqlx::Error> = sqlx::query_as(
        "SELECT id, filename, content_type, content_id, byte_size, sha256, auth_generation
         FROM facai.stage_mail_draft_attachment($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(ws)
    .bind(account_uuid)
    .bind(i64::from(auth_gen))
    .bind(&owner_scope)
    .bind(draft_local_id)
    .bind(client_upload_key)
    .bind(clean_name)
    .bind(content_type)
    .bind(content_id)
    .bind(body.len() as i64)
    .bind(&computed_sha256)
    .bind(body.as_ref())
    .fetch_one(gs.pool())
    .await;

    match row {
        Ok((id, filename, ct, cid, byte_size, sha256, auth_gen_val)) => json_ok(
            StatusCode::OK,
            &getrich_core::contracts::MailStagedAttachmentMeta {
                id,
                filename,
                content_type: ct,
                content_id: cid,
                byte_size: u64::try_from(byte_size).unwrap_or(0),
                sha256,
                auth_generation: auth_gen_val,
            },
        ),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("mail_size_limit") {
                json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit")
            } else if msg.contains("staged_attachment_removed") {
                json_error(StatusCode::CONFLICT, "staged_attachment_removed")
            } else if msg.contains("staged_attachment_preparation_changed") {
                json_error(
                    StatusCode::CONFLICT,
                    "staged_attachment_preparation_changed",
                )
            } else if msg.contains("identity_changed_reauth_required") {
                json_error(StatusCode::CONFLICT, "identity_changed_reauth_required")
            } else {
                tracing::warn!(error = %err, "stage_mail_draft_attachment failed");
                json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")
            }
        }
    }
}

#[utoipa::path(
    get,
    path = "/api/mail/drafts/attachments",
    operation_id = "mailDraftAttachmentList",
    params(MailDraftAttachmentListQuery),
    responses((status = 200, description = "mailDraftAttachmentList", body = getrich_core::contracts::MailStagedAttachmentListResponse))
)]
pub async fn get_list_draft_attachments(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailDraftAttachmentListQuery>,
) -> Response {
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let valid_acct = AccountQuery {
        account: q.account.clone(),
    }
    .is_valid();
    if !valid_acct {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Ok(draft_local_id) = uuid::Uuid::parse_str(&q.draft_local_id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    };
    let Some(acct) = cfg.accounts.iter().find(|acc| {
        account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &acc.grant_id) == q.account
    }) else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Some(ref gs) = cfg.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Ok(Some((ws, account_uuid, _, _, _, auth_gen))) =
        gs.resolve_account_identity(&acct.grant_id).await
    else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    type StagedListRow = (uuid::Uuid, String, String, Option<String>, i64, String, i64);
    let rows: Result<Vec<StagedListRow>, sqlx::Error> = sqlx::query_as(
        "SELECT id, filename, content_type, content_id, byte_size, sha256, auth_generation
         FROM facai.list_mail_draft_staged_attachments($1, $2, $3, $4, $5)",
    )
    .bind(ws)
    .bind(account_uuid)
    .bind(i64::from(auth_gen))
    .bind(&owner_scope)
    .bind(draft_local_id)
    .fetch_all(gs.pool())
    .await;

    match rows {
        Ok(list) => json_ok(
            StatusCode::OK,
            &getrich_core::contracts::MailStagedAttachmentListResponse {
                attachments: list
                    .into_iter()
                    .map(
                        |(
                            id,
                            filename,
                            content_type,
                            content_id,
                            byte_size,
                            sha256,
                            auth_gen_val,
                        )| {
                            getrich_core::contracts::MailStagedAttachmentMeta {
                                id,
                                filename,
                                content_type,
                                content_id,
                                byte_size: u64::try_from(byte_size).unwrap_or(0),
                                sha256,
                                auth_generation: auth_gen_val,
                            }
                        },
                    )
                    .collect(),
            },
        ),
        Err(err) => {
            tracing::warn!(error = %err, "list_mail_draft_staged_attachments failed");
            json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")
        }
    }
}

#[utoipa::path(
    delete,
    path = "/api/mail/drafts/attachments",
    operation_id = "mailDraftAttachmentDelete",
    params(MailDraftAttachmentDeleteQuery),
    responses((status = 200, description = "mailDraftAttachmentDelete", body = MailDraftAttachmentDeleteResponse))
)]
pub async fn delete_stage_draft_attachment(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailDraftAttachmentDeleteQuery>,
) -> Response {
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let valid_acct = AccountQuery {
        account: q.account.clone(),
    }
    .is_valid();
    if !valid_acct {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Ok(draft_local_id) = uuid::Uuid::parse_str(&q.draft_local_id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    };
    let attachment_id = match q.attachment_id.as_deref() {
        Some(raw) => match uuid::Uuid::parse_str(raw) {
            Ok(id) => Some(id),
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
        },
        None => None,
    };
    let Some(acct) = cfg.accounts.iter().find(|acc| {
        account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &acc.grant_id) == q.account
    }) else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Some(ref gs) = cfg.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Ok(Some((ws, account_uuid, _, _, _, auth_gen))) =
        gs.resolve_account_identity(&acct.grant_id).await
    else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };

    if let Some(preparation_key) = q.prepare_key {
        if attachment_id.is_some() || q.client_upload_key.is_some() {
            return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
        }
        return match sqlx::query_scalar::<_, bool>(
            "SELECT facai.prepare_mail_draft_attachments($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(ws)
        .bind(account_uuid)
        .bind(i64::from(auth_gen))
        .bind(&owner_scope)
        .bind(draft_local_id)
        .bind(preparation_key)
        .bind(q.finish_preparation.unwrap_or(false))
        .fetch_one(gs.pool())
        .await
        {
            Ok(deleted) => json_ok(
                StatusCode::OK,
                &MailDraftAttachmentDeleteResponse { deleted },
            ),
            Err(err) => {
                if err.to_string().contains("identity_changed_reauth_required") {
                    json_error(StatusCode::CONFLICT, "identity_changed_reauth_required")
                } else {
                    tracing::warn!(error = %err, "prepare_mail_draft_attachments failed");
                    json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")
                }
            }
        };
    }
    if q.finish_preparation.is_some() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    }
    if let Some(raw_key) = q.client_upload_key.as_deref() {
        let key = raw_key.trim();
        if attachment_id.is_some()
            || key.is_empty()
            || key.len() > 128
            || key == "*"
            || key.starts_with("prep:")
            || key.chars().any(char::is_control)
        {
            return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
        }
        return match sqlx::query_scalar::<_, bool>(
            "SELECT facai.revoke_mail_draft_attachment_key($1,$2,$3,$4,$5,$6)",
        )
        .bind(ws)
        .bind(account_uuid)
        .bind(i64::from(auth_gen))
        .bind(&owner_scope)
        .bind(draft_local_id)
        .bind(key)
        .fetch_one(gs.pool())
        .await
        {
            Ok(deleted) => json_ok(
                StatusCode::OK,
                &MailDraftAttachmentDeleteResponse { deleted },
            ),
            Err(err) => {
                if err.to_string().contains("identity_changed_reauth_required") {
                    json_error(StatusCode::CONFLICT, "identity_changed_reauth_required")
                } else {
                    tracing::warn!(error = %err, "revoke_mail_draft_attachment_key failed");
                    json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")
                }
            }
        };
    }
    if let Some(att_id) = attachment_id {
        match sqlx::query_scalar::<_, bool>(
            "SELECT facai.delete_mail_draft_staged_attachment($1, $2, $3, $4, $5, $6)",
        )
        .bind(ws)
        .bind(account_uuid)
        .bind(i64::from(auth_gen))
        .bind(&owner_scope)
        .bind(draft_local_id)
        .bind(att_id)
        .fetch_one(gs.pool())
        .await
        {
            Ok(deleted) => json_ok(
                StatusCode::OK,
                &MailDraftAttachmentDeleteResponse { deleted },
            ),
            Err(err) => {
                tracing::warn!(error = %err, "delete_mail_draft_staged_attachment failed");
                json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")
            }
        }
    } else {
        match sqlx::query_scalar::<_, i32>(
            "SELECT facai.discard_mail_draft_staged_attachments($1, $2, $3, $4, $5)",
        )
        .bind(ws)
        .bind(account_uuid)
        .bind(i64::from(auth_gen))
        .bind(&owner_scope)
        .bind(draft_local_id)
        .fetch_one(gs.pool())
        .await
        {
            Ok(count) => json_ok(
                StatusCode::OK,
                &MailDraftAttachmentDeleteResponse {
                    deleted: count >= 0,
                },
            ),
            Err(err) => {
                tracing::warn!(error = %err, "discard_mail_draft_staged_attachments failed");
                json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")
            }
        }
    }
}

#[utoipa::path(
    post,
    path = "/api/mail/drafts/attachments/from-message",
    operation_id = "mailDraftAttachmentStageFromMessage",
    request_body = getrich_core::contracts::MailDraftAttachmentFromMessageRequest,
    responses((status = 200, description = "mailDraftAttachmentStageFromMessage", body = getrich_core::contracts::MailStagedAttachmentMeta))
)]
pub async fn post_stage_draft_attachment_from_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let req = match parse_mail_body::<getrich_core::contracts::MailDraftAttachmentFromMessageRequest>(
        &headers,
        &body,
        MAX_BODY_BYTES,
        "invalid_mail_input",
    ) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let valid_msg = getrich_core::contracts::MailMessageQuery {
        account: req.account.clone(),
        thread: req.thread.clone(),
        message: req.message.clone(),
    }
    .is_valid();
    if !valid_msg || req.part_id.trim().is_empty() || req.part_id.len() > 512 {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    }
    let Some(acct) = cfg.accounts.iter().find(|acc| {
        account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &acc.grant_id) == req.account
    }) else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Some(ref gs) = cfg.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let Ok(Some((ws, account_uuid, _, _, _, auth_gen))) =
        gs.resolve_account_identity(&acct.grant_id).await
    else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let scope = mail.opaque_handle(&["scope", &cfg.app_id, &acct.grant_id]);
    let (pid, pthread) = match resolve_message_ref(
        &mail,
        &cfg,
        &scope,
        &acct.grant_id,
        &req.message,
        &req.thread,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => return mail_error_response(e),
    };
    let data = match load_scoped_message(&state, &mail, &cfg, acct, &pid, &pthread).await {
        Ok(d) => d,
        Err(e) => return mail_error_response(e),
    };

    let selected = match req.part_type {
        getrich_core::contracts::MailStageSourcePartType::Attachment => {
            let archived = archived_message_id(&req.message).is_some();
            reader_attachments(&data, false).find(|part| {
                !part.inline_only
                    && if archived {
                        archived_attachment_ref(&req.message, part.id) == req.part_id
                    } else {
                        mail.opaque_handle(&["attachment", &scope, &pid, part.id]) == req.part_id
                    }
            })
        }
        getrich_core::contracts::MailStageSourcePartType::Cid => {
            let candidates = reader_attachments(&data, false).filter_map(|part| {
                let cid = part.cid?;
                Some((cid, part))
            });
            crate::mail_asset_reader::resolve_cid_candidate(candidates, &req.part_id).ok()
        }
    };
    let Some(file) = selected else {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
    };
    let limit = getrich_core::contracts::MAIL_SEND_MAX_RAW_BYTES;
    if file.byte_size.unwrap_or(0) > limit as u64 {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit");
    }
    let source_revision = crate::mail_asset_reader::compute_part_source_revision(
        file.id,
        &file.content_type,
        file.byte_size,
        file.cid,
    );
    let bytes = match crate::mail_asset_reader::read_mail_asset_bytes(
        &state,
        acct,
        ws,
        account_uuid,
        i64::from(auth_gen),
        &pid,
        file.id,
        file.cid,
        &source_revision,
        &file.content_type,
        file.inline_only,
        crate::mail_asset_reader::AssetReadPurpose::Forward,
        limit,
    )
    .await
    {
        Ok(b) => b,
        Err(e) => return json_error(mail_error_status(e.code), e.code),
    };
    let computed_sha256 = format!("{:x}", Sha256::digest(bytes.as_ref()));
    let clean_name = file.filename();
    let content_id = if req.part_type == getrich_core::contracts::MailStageSourcePartType::Cid {
        file.cid
    } else {
        None
    };
    let client_upload_key = req
        .client_upload_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control));

    type StagedFromMsgRow = (uuid::Uuid, String, String, Option<String>, i64, String, i64);
    let row: Result<StagedFromMsgRow, sqlx::Error> = sqlx::query_as(
        "SELECT id, filename, content_type, content_id, byte_size, sha256, auth_generation
         FROM facai.stage_mail_draft_attachment($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(ws)
    .bind(account_uuid)
    .bind(i64::from(auth_gen))
    .bind(&owner_scope)
    .bind(req.draft_local_id)
    .bind(client_upload_key)
    .bind(&clean_name)
    .bind(&file.content_type)
    .bind(content_id)
    .bind(bytes.len() as i64)
    .bind(&computed_sha256)
    .bind(bytes.as_slice())
    .fetch_one(gs.pool())
    .await;

    match row {
        Ok((id, filename, ct, cid, byte_size, sha256, auth_gen_val)) => json_ok(
            StatusCode::OK,
            &getrich_core::contracts::MailStagedAttachmentMeta {
                id,
                filename,
                content_type: ct,
                content_id: cid,
                byte_size: u64::try_from(byte_size).unwrap_or(0),
                sha256,
                auth_generation: auth_gen_val,
            },
        ),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("mail_size_limit") {
                json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit")
            } else if msg.contains("staged_attachment_removed") {
                json_error(StatusCode::CONFLICT, "staged_attachment_removed")
            } else if msg.contains("staged_attachment_preparation_changed") {
                json_error(
                    StatusCode::CONFLICT,
                    "staged_attachment_preparation_changed",
                )
            } else if msg.contains("identity_changed_reauth_required") {
                json_error(StatusCode::CONFLICT, "identity_changed_reauth_required")
            } else {
                tracing::warn!(error = %err, "stage_mail_draft_attachment from message failed");
                json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")
            }
        }
    }
}

#[utoipa::path(
    post,
    path = "/api/mail/send",
    operation_id = "mailSend",
    request_body = MailSendRequest,
    params(AccountQuery),
    responses(
        (status = 200, description = "mailSend", body = MailSentResponse),
        (status = 202, description = "mailSend accepted", body = MailSentResponse)
    )
)]
pub async fn post_send(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Some(acct) = cfg.accounts.iter().find(|acc| {
        account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &acc.grant_id) == q.account
    }) else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let req = match parse_mail_body::<MailSendRequest>(
        &headers,
        &body,
        MAX_MAIL_SEND_BYTES,
        "invalid_mail_input",
    ) {
        Ok(r) if REQUEST_KEY_RE.is_match(&r.request_key) => r,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
        Err(r) => return r,
    };
    let Some(ref archive) = mail.archive else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed");
    };
    let queue = match mail_send_queue(archive) {
        Ok(q) => q,
        Err(r) => return r,
    };
    let rejection = SendRejectionContext {
        queue: &queue,
        cfg: &cfg,
        account: acct,
        owner_scope: &owner_scope,
        request_key: &req.request_key,
        protocol_supported: headers
            .get("x-getrich-mail-send-protocol")
            .is_some_and(|v| v == "4"),
    };
    let intent_digest = match serde_json::to_vec(&req) {
        Ok(value) => format!("{:x}", Sha256::digest(value)),
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
    };
    // Recover the same immutable intent before provider work: the draft may
    // already have been consumed, or its authorization may have changed.
    // The hash is persisted alongside the first admission, never raw content.
    match queue.find_mail_send(None, Some(&req.request_key)).await {
        Ok(Some(job)) => {
            if !rejection.matches_scope(&job) {
                return json_error(StatusCode::CONFLICT, "mail_send_conflict");
            }
            if let Some(receipt) = rejection.receipt(&job) {
                return receipt;
            }
            if let Some(digest) = job
                .payload
                .as_ref()
                .and_then(|p| p["intentDigest"].as_str())
            {
                if digest != intent_digest {
                    return json_error(StatusCode::CONFLICT, "mail_send_conflict");
                }
                return build_mail_send_accepted(&queue, &job, &headers).await;
            }
            // Historical jobs without the new hash use the existing digest
            // comparison at enqueue. A failed replay preflight is not proof
            // of rejection and the status API still resolves its pointer.
        }
        Ok(None) => {}
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
    }
    if !cfg.enabled {
        return rejection
            .respond(
                "integration_disabled",
                json_error(StatusCode::CONFLICT, "integration_disabled"),
            )
            .await;
    }
    let valid = if req.scheduled_at.is_some() {
        match queue.database_time().await {
            Ok(now) => req.is_valid_at(now),
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
        }
    } else {
        req.is_valid()
    };
    if !valid || req.draft.as_ref().is_some_and(|d| d.mailbox != q.account) {
        return rejection
            .respond(
                "invalid_mail_input",
                json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
            )
            .await;
    }
    let scope = mail.opaque_handle(&["scope", &cfg.app_id, &acct.grant_id]);
    let (external_thread_id, reply_external_message_id) =
        match (req.thread.as_deref(), req.message.as_deref()) {
            (Some(tid), Some(mid)) => {
                match resolve_message_ref(&mail, &cfg, &scope, &acct.grant_id, mid, tid).await {
                    Ok((ext_mid, ext_tid)) => {
                        let thread_for_send =
                            if req.kind == getrich_core::contracts::MailSendKind::Forward {
                                None
                            } else {
                                Some(ext_tid)
                            };
                        (thread_for_send, Some(ext_mid))
                    }
                    Err(err) => return rejection.respond(err.code, mail_error_response(err)).await,
                }
            }
            (Some(tid), None) => {
                if req.kind == getrich_core::contracts::MailSendKind::Forward {
                    (None, None)
                } else {
                    match resolve_thread_ref(&mail, &cfg, &scope, &acct.grant_id, tid).await {
                        Ok(ext) => (Some(ext), None),
                        Err(err) => {
                            return rejection.respond(err.code, mail_error_response(err)).await;
                        }
                    }
                }
            }
            _ => (None, None),
        };

    let undo_seconds = req.delay_seconds.map(i32::from).unwrap_or(5);
    match crate::gmail_mail_ops::enqueue_gmail_send(
        &state,
        acct,
        &req,
        crate::gmail_mail_ops::GmailSendEnqueueContext {
            owner_scope: &owner_scope,
            app_id: &cfg.app_id,
            region: cfg.region,
            intent_digest: &intent_digest,
            external_thread_id,
            reply_external_message_id,
            undo_seconds,
        },
    )
    .await
    {
        Ok((job, _created)) => build_mail_send_accepted(&queue, &job, &headers).await,
        Err(code) => {
            rejection
                .respond(code, json_error(mail_error_status(code), code))
                .await
        }
    }
}

/// Only a durable, scoped rejection receipt proves the original intent was
/// never admitted, even if an earlier identical POST is still in flight.
struct SendRejectionContext<'a> {
    queue: &'a getrich_db::jobs::BackgroundJobQueue,
    cfg: &'a LoadedMailConfig,
    account: &'a StoredGmailAccount,
    owner_scope: &'a str,
    request_key: &'a str,
    protocol_supported: bool,
}

impl SendRejectionContext<'_> {
    async fn respond(&self, code: &'static str, fallback: Response) -> Response {
        // An error code only permits attempting the release fence. It never
        // proves rejection by itself. Storage/ambiguous/conflict failures
        // remain ordinary errors and can be recovered by status/release.
        if !self.protocol_supported
            || !matches!(
                code,
                "invalid_mail_input"
                    | "invalid_input"
                    | "mail_size_limit"
                    | "mail_recipient_visibility_conflict"
                    | "mail_reply_unavailable"
                    | "mail_send_alias_unverified"
                    | "mail_not_connected"
                    | "integration_disabled"
                    | "mail_tracking_unavailable"
                    | "provider_auth"
                    | "provider_forbidden"
                    | "provider_configuration_invalid"
                    | "provider_not_found"
                    | "invalid_response"
                    | "mail_draft_not_found"
                    | "mail_draft_conflict"
                    | "identity_changed_reauth_required"
            )
        {
            return fallback;
        }
        let scope = serde_json::json!({
            "owner_scope": self.owner_scope,
            "account_id": self.account.grant_id,
            "app_id": self.cfg.app_id,
            "region": self.cfg.region,
            "request_key": self.request_key,
            "admission_rejection_code": code,
        });
        let job = match self
            .queue
            .release_unadmitted_mail_send(
                &mail_send_subject(&self.account.account_id.to_string(), self.request_key),
                self.request_key,
                &scope,
            )
            .await
        {
            Ok(job) => job,
            Err(_) => return fallback,
        };
        self.receipt(&job).unwrap_or(fallback)
    }

    fn matches_scope(&self, job: &getrich_db::jobs::BackgroundJob) -> bool {
        job.payload.as_ref().is_some_and(|p| {
            p["owner_scope"].as_str() == Some(self.owner_scope)
                && p["account_id"].as_str() == Some(self.account.grant_id.as_str())
                && p["app_id"].as_str() == Some(self.cfg.app_id.as_str())
                && p["region"].as_str() == Some(self.cfg.region)
                && if p["not_admitted"].as_bool() == Some(true) {
                    p["request_key"].as_str() == Some(self.request_key)
                } else {
                    p["requestKey"].as_str() == Some(self.request_key)
                }
        })
    }

    fn receipt(&self, job: &getrich_db::jobs::BackgroundJob) -> Option<Response> {
        // The existing admitted job (including another process's admission)
        // wins the same unique key. Never identify it as rejected.
        let p = job.payload.as_ref()?;
        if !self.protocol_supported
            || !self.matches_scope(job)
            || job.status != "cancelled"
            || p["not_admitted"].as_bool() != Some(true)
        {
            return None;
        }
        Some(json_ok(
            StatusCode::OK,
            &MailSentResponse {
                sent: false,
                error_code: Some(
                    p["admission_rejection_code"]
                        .as_str()
                        .unwrap_or("mail_send_intent_released")
                        .to_owned(),
                ),
                job_id: Some(job.id.to_string()),
                state: Some(getrich_core::contracts::MailSendState::Cancelled),
                undo_until: None,
                admission_rejected: Some(true),
                rejected_request_key: Some(self.request_key.to_owned()),
            },
        ))
    }
}

fn mail_send_subject(grant: &str, intent: &str) -> String {
    format!("mail/{grant}/{intent}").chars().take(180).collect()
}

pub(super) fn mail_send_queue(
    archive: &getrich_db::mail_archive::MailArchiveStore,
) -> Result<getrich_db::jobs::BackgroundJobQueue, Response> {
    getrich_db::jobs::BackgroundJobQueue::new(
        archive.pool().clone(),
        getrich_db::jobs::SYSTEM_WORKSPACE_ID,
        "mail_send",
    )
    .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "mail_send_queue_failed"))
}

pub(super) fn mail_send_owner_scope(
    state: &AppState,
    session: Option<&crate::auth::SessionEntry>,
) -> Result<String, Response> {
    let session = session.ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "login_required"))?;
    let email = session.email.trim().to_ascii_lowercase();
    let crypto = state
        .crypto
        .as_ref()
        .ok_or_else(|| json_error(StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable"))?;
    Ok(crate::notifications::mail_send_owner_scope(crypto, &email))
}

fn mail_send_belongs_to(
    job: &getrich_db::jobs::BackgroundJob,
    cfg: &LoadedMailConfig,
    owner_scope: &str,
    account_hint: Option<&str>,
) -> bool {
    let Some(p) = job.payload.as_ref() else {
        return false;
    };
    // Ownerless jobs are legacy and remain readable only by direct recovery
    // pointer under the current verified mailbox. They are never enumerable.
    let owner_matches = p
        .get("owner_scope")
        .is_none_or(|owner| owner.as_str() == Some(owner_scope));
    owner_matches
        && p["app_id"].as_str() == Some(cfg.app_id.as_str())
        && p["region"].as_str() == Some(cfg.region)
        && p["account_id"].as_str().is_some_and(|grant| {
            account_hint.is_none_or(|hint| hint == grant)
                && cfg.accounts.iter().any(|account| account.grant_id == grant)
        })
}

fn initial_undo_until(
    job: &getrich_db::jobs::BackgroundJob,
    headers: &HeaderMap,
) -> Option<String> {
    // Previous desktop bundles reject unknown response fields.
    let supported = headers
        .get("x-getrich-mail-send-protocol")
        .is_some_and(|value| value == "2" || value == "3" || value == "4");
    (supported && job.status == "pending" && job.attempts == 0 && job.run_at_in_future)
        .then(|| job.run_at.to_rfc3339())
}

async fn build_mail_send_accepted(
    queue: &getrich_db::jobs::BackgroundJobQueue,
    job: &getrich_db::jobs::BackgroundJob,
    headers: &HeaderMap,
) -> Response {
    let state = effective_send_state(&job.status, job.lease_until, job.mail_submission_started);
    let state = if accepted_awaiting_sent(job) {
        getrich_core::contracts::MailSendState::Unconfirmed
    } else {
        state
    };
    let error_code = if let Some(code) =
        send_confirmation_code(&job.status, accepted_awaiting_sent(job))
    {
        Some(code.into())
    } else if matches!(job.status.as_str(), "succeeded" | "blocked" | "failed")
        || (job.status == "pending" && job.attempts > 0)
    {
        match queue.latest_error_code(job.id).await {
            Ok(code) => code,
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
        }
    } else {
        None
    };
    json_ok(
        StatusCode::OK,
        &MailSentResponse {
            sent: state == getrich_core::contracts::MailSendState::Sent,
            error_code,
            job_id: Some(job.id.to_string()),
            state: Some(state),
            undo_until: initial_undo_until(job, headers),
            admission_rejected: None,
            rejected_request_key: None,
        },
    )
}

fn accepted_awaiting_sent(job: &getrich_db::jobs::BackgroundJob) -> bool {
    matches!(job.status.as_str(), "pending" | "running" | "blocked")
        && job.payload.as_ref().is_some_and(|p| {
            p["provider"].as_str() == Some("gmail")
                && p["submissionPhase"].as_str() == Some("accepted")
                && p["gmailMessageId"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty())
        })
}

/// The evidence and scheduling state are independent. A terminal blocked
/// record is never represented as a continuing automatic reconciliation.
fn send_confirmation_code(status: &str, accepted: bool) -> Option<&'static str> {
    match (status, accepted) {
        ("blocked", true) => Some("send_accepted_unconfirmed"),
        ("blocked", false) => Some("send_unconfirmed"),
        ("pending" | "running", true) => Some("send_accepted_reconciling"),
        _ => None,
    }
}

#[cfg(test)]
#[test]
fn confirmation_copy_distinguishes_terminal_from_active_evidence() {
    assert_eq!(
        send_confirmation_code("pending", true),
        Some("send_accepted_reconciling")
    );
    assert_eq!(
        send_confirmation_code("running", true),
        Some("send_accepted_reconciling")
    );
    assert_eq!(
        send_confirmation_code("blocked", true),
        Some("send_accepted_unconfirmed")
    );
    assert_eq!(
        send_confirmation_code("blocked", false),
        Some("send_unconfirmed")
    );
    assert_eq!(send_confirmation_code("pending", false), None);
    assert_eq!(send_confirmation_code("succeeded", true), None);
}

fn map_mail_send_state(status: &str) -> getrich_core::contracts::MailSendState {
    match status {
        "pending" => getrich_core::contracts::MailSendState::Pending,
        "running" => getrich_core::contracts::MailSendState::Running,
        "succeeded" => getrich_core::contracts::MailSendState::Sent,
        "cancelled" => getrich_core::contracts::MailSendState::Cancelled,
        "blocked" => getrich_core::contracts::MailSendState::Unconfirmed,
        _ => getrich_core::contracts::MailSendState::Failed,
    }
}

fn effective_send_state(
    status: &str,
    lease_until: Option<chrono::DateTime<Utc>>,
    submission_started: Option<bool>,
) -> getrich_core::contracts::MailSendState {
    if status == "pending" && submission_started == Some(true) {
        return getrich_core::contracts::MailSendState::Unconfirmed;
    }
    if status == "running" && lease_until.is_none_or(|deadline| deadline <= Utc::now()) {
        return if submission_started == Some(false) {
            getrich_core::contracts::MailSendState::Pending
        } else {
            getrich_core::contracts::MailSendState::Unconfirmed
        };
    }
    map_mail_send_state(status)
}

#[utoipa::path(
    get,
    path = "/api/mail/send-history",
    operation_id = "mailSendHistory",
    params(getrich_core::contracts::MailSendHistoryQuery),
    responses((status = 200, description = "Bounded metadata only, scoped to original submitter and mailbox", body = getrich_core::contracts::MailSendHistoryResponse))
)]
pub async fn get_send_history(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<getrich_core::contracts::MailSendHistoryQuery>,
) -> Response {
    use getrich_core::contracts::{
        MailSendDeliveryFailure, MailSendHistoryEntry, MailSendHistoryResponse,
    };
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(response) => return response,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    if let Err(err) = require_mail_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Some(account) = cfg.accounts.iter().find(|acc| {
        account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &acc.grant_id) == q.account
    }) else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let Some(ref archive) = mail.archive else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let queue = match mail_send_queue(archive) {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    let (rows, truncated) = match queue
        .list_mail_send_history(
            &owner_scope,
            &cfg.app_id,
            cfg.region,
            &account.grant_id,
            q.include_thread_refs == Some(true),
        )
        .await
    {
        Ok(result) => result,
        Err(error) => {
            tracing::warn!("Could not read scoped mail send history: {error}");
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed");
        }
    };
    let items = rows
        .into_iter()
        .map(|row| MailSendHistoryEntry {
            job_id: row.id.to_string(),
            state: if row.provider_accepted
                && matches!(row.status.as_str(), "pending" | "running" | "blocked")
            {
                getrich_core::contracts::MailSendState::Unconfirmed
            } else {
                effective_send_state(&row.status, row.lease_until, row.mail_submission_started)
            },
            submitted_at: row.created_at.to_rfc3339(),
            updated_at: row.updated_at.to_rfc3339(),
            error_code: if let Some(code) =
                send_confirmation_code(&row.status, row.provider_accepted)
            {
                Some(code.into())
            } else {
                row.error_code.filter(|code| {
                    matches!(
                        code.as_str(),
                        "provider_limit"
                            | "provider_auth"
                            | "provider_not_found"
                            | "mail_not_connected"
                            | "mail_draft_conflict"
                            | "mail_draft_not_found"
                            | "identity_changed_reauth_required"
                            | "database_unavailable"
                            | "invalid_response"
                            | "integration_disabled"
                            | "send_unconfirmed"
                            | "mail_sent_archive_failed"
                            | "mail_sent_archive_pending"
                    )
                })
            },
            undo_until: (row.status == "pending" && row.attempts == 0 && row.run_at_in_future)
                .then(|| row.run_at.to_rfc3339()),
            sent_copy_confirmed_at: row
                .sent_copy_confirmed_at
                .filter(|value| chrono::DateTime::parse_from_rfc3339(value).is_ok()),
            delivery_failure: row
                .bounce_smtp_code
                .zip(row.bounce_reported_at)
                .filter(|(code, _)| (500..600).contains(code))
                .map(|(smtp_code, time)| MailSendDeliveryFailure {
                    smtp_code,
                    reported_at: time.to_rfc3339(),
                    thread_ids: [row.bounce_conversation_id, row.bounce_thread_id]
                        .into_iter()
                        .flatten()
                        .map(|id| id.to_string())
                        .collect(),
                }),
        })
        .collect();
    json_ok(
        StatusCode::OK,
        &MailSendHistoryResponse { items, truncated },
    )
}

#[utoipa::path(
    get,
    path = "/api/mail/send/{jobId}",
    operation_id = "mailSendStatus",
    params(("jobId" = String, Path, description = "Mail send job ID or client send intent key")),
    responses((status = 200, description = "mailSendStatus", body = getrich_core::contracts::MailSendStatusResponse))
)]
pub async fn get_send_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    axum::extract::Path(job_id): axum::extract::Path<String>,
) -> Response {
    use getrich_core::contracts::MailSendStatusResponse;
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let Some(ref archive) = mail.archive else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let queue = match mail_send_queue(archive) {
        Ok(q) => q,
        Err(r) => return r,
    };
    let found = if let Ok(id) = uuid::Uuid::parse_str(&job_id) {
        match queue.find_mail_send(Some(id), None).await {
            Ok(Some(j)) => Ok(Some(j)),
            Ok(None) if REQUEST_KEY_RE.is_match(&job_id) => {
                queue.find_mail_send(None, Some(&job_id)).await
            }
            other => other,
        }
    } else if REQUEST_KEY_RE.is_match(&job_id) {
        queue.find_mail_send(None, Some(&job_id)).await
    } else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let job = match found {
        Ok(Some(j)) if mail_send_belongs_to(&j, &cfg, &owner_scope, None) => j,
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
    };
    let state_enum =
        effective_send_state(&job.status, job.lease_until, job.mail_submission_started);
    let state_enum = if accepted_awaiting_sent(&job) {
        getrich_core::contracts::MailSendState::Unconfirmed
    } else {
        state_enum
    };
    let error_code = if let Some(code) =
        send_confirmation_code(&job.status, accepted_awaiting_sent(&job))
    {
        Some(code.into())
    } else if matches!(job.status.as_str(), "succeeded" | "blocked" | "failed")
        || (job.status == "pending" && job.attempts > 0)
    {
        match queue.latest_error_code(job.id).await {
            Ok(code) => code,
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
        }
    } else {
        None
    };
    let (message_id, thread_id) = if state_enum == getrich_core::contracts::MailSendState::Sent {
        let provider_mid = job.payload.as_ref().and_then(|p| {
            p.get("provider_message_id")
                .or_else(|| p.get("gmailMessageId"))
                .and_then(|v| v.as_str())
        });
        let grant_ref = job
            .payload
            .as_ref()
            .and_then(|p| p.get("account_id").and_then(|v| v.as_str()));
        if let (Some(gs), Some(pmid), Some(grant)) =
            (state.gmail_store.as_ref(), provider_mid, grant_ref)
        {
            match gs
                .resolve_sent_mail_local_refs(&cfg.app_id, cfg.region, grant, pmid)
                .await
            {
                Ok(Some((local_mid, local_tid))) => (
                    Some(archived_message_ref(local_mid)),
                    Some(local_tid.to_string()),
                ),
                Ok(None) => (None, None),
                Err(_) => {
                    return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed");
                }
            }
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    json_ok(
        StatusCode::OK,
        &MailSendStatusResponse {
            job_id: job.id.to_string(),
            state: state_enum,
            error_code,
            undo_until: initial_undo_until(&job, &headers),
            message_id,
            thread_id,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/mail/send/{jobId}/cancel",
    operation_id = "mailSendCancel",
    params(("jobId" = String, Path, description = "Mail send job ID")),
    responses((status = 200, description = "mailSendCancel", body = getrich_core::contracts::MailSendCancelResponse))
)]
pub async fn post_send_cancel(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    axum::extract::Path(job_id): axum::extract::Path<String>,
) -> Response {
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let Ok(id) = uuid::Uuid::parse_str(&job_id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let Some(ref archive) = mail.archive else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let queue = match mail_send_queue(archive) {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    match queue.find_mail_send(Some(id), None).await {
        Ok(Some(job)) if mail_send_belongs_to(&job, &cfg, &owner_scope, None) => {
            if job
                .payload
                .as_ref()
                .is_some_and(|p| p.get("scheduledSend").is_some())
            {
                return json_error(StatusCode::CONFLICT, "mail_send_conflict");
            }
        }
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
    }
    match queue.cancel_unsent_mail(id).await {
        Ok(Some(job)) => {
            if state.infra.dispatcher.is_enabled() {
                let _ = state.infra.dispatcher.cancel_delayed(job.id).await;
            }
            json_ok(
                StatusCode::OK,
                &getrich_core::contracts::MailSendCancelResponse {
                    job_id: job.id.to_string(),
                    cancelled: true,
                    state: map_mail_send_state(&job.status),
                },
            )
        }
        Ok(None) => {
            let Ok(Some(existing)) = queue.find_mail_send(Some(id), None).await else {
                return json_error(StatusCode::NOT_FOUND, "not_found");
            };
            json_ok(
                StatusCode::OK,
                &getrich_core::contracts::MailSendCancelResponse {
                    job_id: existing.id.to_string(),
                    cancelled: existing.status == "cancelled",
                    state: map_mail_send_state(&existing.status),
                },
            )
        }
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "mail_send_queue_failed"),
    }
}

#[utoipa::path(
    post,
    path = "/api/mail/send/{jobId}/release",
    operation_id = "mailSendRelease",
    params(("jobId" = String, Path, description = "Original client send intent key")),
    request_body = getrich_core::contracts::MailSendReleaseRequest,
    responses((status = 200, description = "Whether the original intent was never admitted and is now prevented from sending", body = getrich_core::contracts::MailSendReleaseResponse))
)]
pub async fn post_send_release(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    axum::extract::Path(intent): axum::extract::Path<String>,
    body: Bytes,
) -> Response {
    use getrich_core::contracts::{MailSendReleaseRequest, MailSendReleaseResponse};
    let (mail, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(response) => return response,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let input: MailSendReleaseRequest =
        match parse_mail_body(&headers, &body, 2048, "invalid_input") {
            Ok(input) => input,
            Err(response) => return response,
        };
    if !REQUEST_KEY_RE.is_match(&intent)
        || !(AccountQuery {
            account: input.account.clone(),
        })
        .is_valid()
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Some(account) = cfg.accounts.iter().find(|account| {
        account_opaque_id(state.crypto.as_ref(), &mail, &cfg.app_id, &account.grant_id)
            == input.account
    }) else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let Some(ref archive) = mail.archive else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed");
    };
    let queue = match mail_send_queue(archive) {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    let scope = serde_json::json!({
        "owner_scope": owner_scope,
        "account_id": account.grant_id,
        "app_id": cfg.app_id,
        "region": cfg.region,
        "request_key": intent,
    });
    let account_id_str = account.account_id.to_string();
    let job = match queue
        .release_unadmitted_mail_send(
            &mail_send_subject(&account_id_str, &intent),
            &intent,
            &scope,
        )
        .await
    {
        Ok(job) => job,
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
    };
    if !mail_send_belongs_to(&job, &cfg, &owner_scope, Some(&account.grant_id)) {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    }
    let released = job.status == "cancelled"
        && job
            .payload
            .as_ref()
            .and_then(|p| p["not_admitted"].as_bool())
            == Some(true);
    if released && state.infra.dispatcher.is_enabled() {
        let _ = state.infra.dispatcher.cancel_delayed(job.id).await;
    }
    json_ok(StatusCode::OK, &MailSendReleaseResponse { released })
}

#[utoipa::path(
    post,
    path = "/api/mail/sender-name",
    operation_id = "mailSenderName",
    request_body = MailSenderNameRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailSenderName", body = MailSenderNameResponse))
)]
pub async fn post_sender_name(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    if let Err(r) = guard_mail_request(&state, &headers, "POST", &uri).await {
        return r;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    if let Ok(Some((acct, _, _))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let req = match parse_mail_body::<MailSenderNameRequest>(
            &headers,
            &body,
            MAX_BODY_BYTES,
            "invalid_sender_name",
        ) {
            Ok(r) => r,
            Err(r) => return r,
        };
        let trimmed = req.name.trim();
        if !valid_mailbox_sender_name(trimmed) {
            return json_error(StatusCode::BAD_REQUEST, "invalid_sender_name");
        }
        let Some(ref gs) = state.gmail_store else {
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
        };
        return match gs.set_sender_name(&acct.grant_id, trimmed).await {
            Ok(saved) => json_ok(
                StatusCode::OK,
                &MailSenderNameResponse { sender_name: saved },
            ),
            Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    post,
    path = "/api/mail/signature",
    operation_id = "mailSignature",
    request_body = MailSignatureRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailSignature", body = MailSignatureResponse))
)]
pub async fn post_signature(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    if let Err(r) = guard_mail_request(&state, &headers, "POST", &uri).await {
        return r;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    if let Ok(Some((acct, _, _))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let req = match parse_mail_body::<MailSignatureRequest>(
            &headers,
            &body,
            MAX_MAIL_SIGNATURE_JSON_BYTES,
            "invalid_mail_signature",
        ) {
            Ok(r) => r,
            Err(r) => return r,
        };
        if req.signature_html.len() > MAX_MAIL_SIGNATURE_BYTES {
            return json_error(StatusCode::BAD_REQUEST, "invalid_mail_signature");
        }
        let Some(ref gs) = state.gmail_store else {
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
        };
        return match gs.set_signature(&acct.grant_id, &req.signature_html).await {
            Ok(saved) => json_ok(
                StatusCode::OK,
                &MailSignatureResponse {
                    signature_html: saved,
                },
            ),
            Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

#[utoipa::path(
    post,
    path = "/api/mail/sender-defaults",
    operation_id = "mailSenderDefaults",
    request_body = MailSenderDefaultsPatch,
    params(AccountQuery),
    responses((status = 200, description = "mailSenderDefaults", body = MailSenderDefaults))
)]
pub async fn post_sender_defaults(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let req = match parse_mail_body::<MailSenderDefaultsPatch>(
        &headers,
        &body,
        MAX_BODY_BYTES,
        "invalid_input",
    ) {
        Ok(r) if r.is_valid() => r,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_input"),
        Err(r) => return r,
    };
    let sender_name = req.sender_name.as_deref().map(str::trim);
    if sender_name.is_some_and(|name| !valid_mailbox_sender_name(name)) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_sender_name");
    }
    let reply_to = req.reply_to.as_deref().map(str::trim);
    if reply_to.is_some_and(|email| !email.is_empty() && !valid_mailbox_address(email)) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_reply_to");
    }
    let Some(ref gs) = cfg.gmail_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    let effective_sender_name = sender_name
        .map(ToString::to_string)
        .unwrap_or_else(|| acc.sender_name.clone());
    let effective_reply_to = reply_to
        .map(ToString::to_string)
        .unwrap_or_else(|| acc.reply_to.clone());
    let effective_aliases = req.aliases.clone().unwrap_or_else(|| acc.aliases.clone());
    let effective_new_sig = req
        .default_new_signature
        .unwrap_or(acc.default_new_signature);
    let effective_reply_sig = req
        .default_reply_signature
        .unwrap_or(acc.default_reply_signature);
    if let Some(name) = sender_name
        && gs.set_sender_name(&acc.grant_id, name).await.is_err()
    {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
    }
    match gs
        .set_sender_defaults(
            &acc.grant_id,
            &effective_reply_to,
            &effective_aliases,
            effective_new_sig,
            effective_reply_sig,
        )
        .await
    {
        Ok(()) => json_ok(
            StatusCode::OK,
            &MailSenderDefaults {
                sender_name: sender_name.map(|_| effective_sender_name),
                reply_to: effective_reply_to,
                aliases: effective_aliases,
                default_new_signature: effective_new_sig,
                default_reply_signature: effective_reply_sig,
            },
        ),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/mail/disconnect",
    operation_id = "mailDisconnect",
    request_body = MailDisconnectRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailDisconnect", body = MailDisconnectedResponse))
)]
pub async fn post_disconnect(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    if let Err(r) = guard_mail_request(&state, &headers, "POST", &uri).await {
        return r;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    if let Ok(Some((acct, ws, account_uuid))) =
        crate::gmail_mail_ops::resolve_gmail_account_by_opaque_id(&state, &q.account).await
    {
        let req = match parse_mail_body::<MailDisconnectRequest>(
            &headers,
            &body,
            MAX_BODY_BYTES,
            "mail_confirmation_mismatch",
        ) {
            Ok(r) => r,
            Err(r) => return r,
        };
        if !req.confirm_email.trim().eq_ignore_ascii_case(&acct.email) {
            return json_error(StatusCode::BAD_REQUEST, "mail_confirmation_mismatch");
        }
        return match crate::gmail_mail_ops::disconnect_gmail_account(
            &state,
            &acct,
            ws,
            account_uuid,
        )
        .await
        {
            Ok(true) => json_ok(
                StatusCode::OK,
                &MailDisconnectedResponse { disconnected: true },
            ),
            Ok(false) => json_error(StatusCode::NOT_FOUND, "provider_not_found"),
            Err(code) => json_error(StatusCode::SERVICE_UNAVAILABLE, code),
        };
    }
    json_error(StatusCode::CONFLICT, "mail_not_connected")
}

fn parse_optional_rfc3339(raw: Option<&str>) -> Result<Option<chrono::DateTime<Utc>>, ()> {
    match raw {
        None => Ok(None),
        Some(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            chrono::DateTime::parse_from_rfc3339(trimmed)
                .map(|dt| Some(dt.with_timezone(&Utc)))
                .map_err(|_| ())
        }
    }
}

#[utoipa::path(
    get,
    path = "/api/mail/desktop-sync",
    operation_id = "mailDesktopSync",
    params(DesktopMailSyncQuery, ("X-GetRich-Mail-Assets" = Option<String>, Header, description = "Send 1 to receive attachment/CID cache identity metadata")),
    responses((status = 200, description = "mailDesktopSync", body = DesktopMailSyncResponse))
)]
pub async fn get_desktop_sync(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<DesktopMailSyncQuery>,
) -> Response {
    let (mail, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Ok(since_at) = parse_optional_rfc3339(q.since_at.as_deref()) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let Ok(updated_after) = parse_optional_rfc3339(q.updated_after.as_deref()) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let Ok(cursor_ts) = parse_optional_rfc3339(q.cursor_ts.as_deref()) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let (acc, _) = match resolve_scoped_account(&state, &mail, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = mail.archive else {
        return json_ok(
            StatusCode::OK,
            &DesktopMailSyncResponse {
                archive_ready: false,
                server_time: "1970-01-01T00:00:00Z".to_owned(),
                has_more: false,
                next_cursor_ts: None,
                next_cursor_id: None,
                items: Vec::new(),
            },
        );
    };

    let limit = i32::from(q.limit.unwrap_or(25));
    let val = match archive
        .desktop_sync_batch(
            &cfg.app_id,
            cfg.region,
            &acc.grant_id,
            since_at,
            updated_after,
            cursor_ts,
            q.cursor_id.as_deref(),
            limit,
        )
        .await
    {
        Ok(Some(v)) => v,
        Ok(None) => {
            return json_ok(
                StatusCode::OK,
                &DesktopMailSyncResponse {
                    archive_ready: false,
                    server_time: "1970-01-01T00:00:00Z".to_owned(),
                    has_more: false,
                    next_cursor_ts: None,
                    next_cursor_id: None,
                    items: Vec::new(),
                },
            );
        }
        Err(err) => {
            tracing::error!(error = %err, "Failed to read desktop mail sync batch");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
        }
    };

    let archive_ready = val.get("archiveReady").and_then(Value::as_bool) == Some(true);
    let server_time = val
        .get("serverTime")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_owned());
    let has_more = val.get("hasMore").and_then(Value::as_bool) == Some(true);
    let next_cursor_ts = val
        .get("nextCursorTs")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let next_cursor_id = val
        .get("nextCursorId")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    let raw_items = val
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut items = Vec::with_capacity(raw_items.len());
    for row in raw_items {
        let Some(cache_message_id) = row
            .get("messageId")
            .and_then(Value::as_str)
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
        else {
            tracing::error!("Desktop mail sync archive row is missing a stable message ID");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
        };
        let provider_thread = row
            .get("providerThreadId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let provider_msg = row
            .get("providerMessageId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let thread_id = row
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if provider_thread.is_empty() || provider_msg.is_empty() || thread_id.is_empty() {
            continue;
        }
        let message_id = archived_message_ref(cache_message_id);
        let raw_body = row.get("body").and_then(Value::as_str);
        let body_missing = raw_body.is_none();
        let max_body_chars = 64_000;
        let truncated = raw_body.is_some_and(|b| b.chars().count() > max_body_chars);
        let body = raw_body.map(|b| {
            if truncated {
                b.chars().take(max_body_chars).collect()
            } else {
                b.to_string()
            }
        });

        let (inline_ids, mut attachments, files) =
            project_attachments(&row, true, |id| archived_attachment_ref(&message_id, id));
        let inline_asset_refs = if supports_mail_assets(&headers) {
            hydrate_message_asset_refs(
                &mail,
                &row,
                Some(cache_message_id),
                &mut attachments,
                Some(&message_id),
                true,
            )
            .await
        } else {
            None
        };

        let folders = row
            .get("folders")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_default();

        items.push(DesktopMailSyncItem {
            cache_message_id: cache_message_id.to_string(),
            message_id,
            thread_id,
            conversation_id: row
                .get("conversationId")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            custom_subject: row
                .get("customSubject")
                .and_then(Value::as_str)
                .map(|s| s.chars().take(1024).collect()),
            thread_subject: trunc_text(row.get("threadSubject"), 2048),
            thread_last_activity_at: valid_ts(row.get("threadLastActivityAt")),
            timestamp: valid_ts(row.get("timestamp")),
            subject: trunc_text(row.get("subject"), 2048),
            snippet: trunc_text(row.get("snippet"), 512),
            from: parse_contacts(row.get("from"), 50),
            to: parse_contacts(row.get("to"), 50),
            cc: parse_contacts(row.get("cc"), 50),
            bcc: parse_contacts(row.get("bcc"), 50),
            reply_to: parse_contacts(row.get("replyTo"), 50),
            unread: row.get("unread").and_then(Value::as_bool) == Some(true),
            starred: row.get("starred").and_then(Value::as_bool) == Some(true),
            deleted_at: row
                .get("deletedAt")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            body,
            body_missing,
            truncated,
            folders,
            inline_ids,
            inline_asset_refs,
            attachments,
            files,
        });
    }

    json_ok(
        StatusCode::OK,
        &DesktopMailSyncResponse {
            archive_ready,
            server_time,
            has_more,
            next_cursor_ts,
            next_cursor_id,
            items,
        },
    )
}

#[cfg(test)]
mod send_state_projection_tests {
    use super::*;
    use getrich_core::contracts::MailSendState;
    #[test]
    fn pending_after_submission_is_unconfirmed_not_queued_for_new_send() {
        assert_eq!(
            effective_send_state("pending", None, Some(true)),
            MailSendState::Unconfirmed
        );
        assert_eq!(
            effective_send_state("pending", None, Some(false)),
            MailSendState::Pending
        );
        assert_eq!(
            effective_send_state("pending", None, None),
            MailSendState::Pending
        );
    }
}
