use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::Response;
use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};
use chrono::Utc;
use getrich_core::contracts::{
    AccountQuery, BaseThread, DesktopMailSyncItem, DesktopMailSyncQuery, DesktopMailSyncResponse,
    IntegrationWebhookState, MailAccountsResponse, MailArchivedResponse, MailAttachmentMeta,
    MailAttachmentQuery, MailConnectionCheckResponse, MailConnectionTestResponse, MailContact,
    MailContactPictureQuery, MailContactPictureResponse, MailDisconnectRequest,
    MailDisconnectedResponse, MailHealthState, MailInboxQuery, MailInboxResponse,
    MailInlineImageQuery, MailInlineImageResponse, MailMessageDetail, MailMessageQuery,
    MailMessageReadQuery, MailMessageResponse, MailNotificationPreviewResponse, MailPreviewItem,
    MailSendKind, MailSendRequest, MailSenderDefaults, MailSenderDefaultsPatch,
    MailSenderNameRequest, MailSenderNameResponse, MailSentResponse, MailSidebarCountsResponse,
    MailSignatureRequest, MailSignatureResponse, MailSpammedResponse, MailStarRequest,
    MailStarResponse, MailSyncStatus, MailThread, MailThreadActionRequest, MailThreadCacheMode,
    MailThreadQuery, MailThreadResponse, MailThreadRouteQuery, MailThreadRouteResponse,
    MailTotalCountResponse, MailTrackingState, MailTrashRequest, MailTrashResponse,
    MailUnreadCountResponse, MailUnreadRequest, MailUnreadResponse, MailView,
    MailWebhookStatusResponse, Mailbox,
};
use getrich_core::crypto::CredentialCrypto;
use getrich_core::navigation::is_mail_thread_id;
use getrich_core::validation::{is_inline_only_mail_part, is_valid_content_id};
use getrich_db::{mail_archive::MailArchiveBodyFill, nylas_bindings::StoredNylasAccount};
use getrich_integrations::nylas::{NylasError, NylasSettings};
use hmac::{Hmac, Mac};
use regex::Regex;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};

use crate::auth::{check_same_origin, resolve_allowed_origin};
use crate::routes::nylas::{LoadedNylasConfig, load_current_nylas_config, nylas_error_response};
use crate::routes::{apply_api_headers, is_json_content_type, json_error, json_ok};
use crate::state::{AppState, HandleEntry, NylasRuntime};

pub(crate) const MAX_MAIL_SEND_BYTES: usize = 2_900_000;
const MAX_BODY_BYTES: usize = 8192;
const MAX_MAIL_SIGNATURE_BYTES: usize = 4096;
const MAX_MAIL_SIGNATURE_JSON_BYTES: usize = MAX_MAIL_SIGNATURE_BYTES * 6 + 64;
const HANDLE_TTL_MS: i64 = 15 * 60_000;
const INBOX_PAGE_SIZE: usize = 50;

static REQUEST_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\d{13})\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$").unwrap()
});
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

fn account_opaque_id(
    crypto: Option<&CredentialCrypto>,
    nylas: &NylasRuntime,
    app_id: &str,
    grant_id: &str,
) -> String {
    if let Some(c) = crypto {
        c.stable_id("mail-account", &[app_id, grant_id])
    } else {
        nylas.opaque_handle(&["account", app_id, grant_id])
    }
}

fn is_gmail_account(account: &StoredNylasAccount) -> bool {
    account.provider.as_deref().is_some_and(|provider| {
        provider.eq_ignore_ascii_case("google") || provider.eq_ignore_ascii_case("gmail")
    })
}

pub(super) async fn guard_mail_request(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<(Arc<NylasRuntime>, LoadedNylasConfig), Response> {
    guard_mail_request_with_session(state, headers, method, uri)
        .await
        .map(|(nylas, cfg, _)| (nylas, cfg))
}

pub(super) async fn guard_mail_request_with_session(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<
    (
        Arc<NylasRuntime>,
        LoadedNylasConfig,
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
    let Some(nylas) = state.nylas.as_ref() else {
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
    let cfg = match load_current_nylas_config(nylas).await {
        Ok(Some(c)) => c,
        Ok(None) => return Err(json_error(StatusCode::CONFLICT, "mail_not_connected")),
        Err(_) => {
            return Err(json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
            ));
        }
    };
    Ok((nylas.clone(), cfg, session))
}

async fn load_accounts_full(cfg: &LoadedNylasConfig) -> Result<Vec<StoredNylasAccount>, Response> {
    if let Some(ref pg) = cfg.pg_store {
        pg.list_accounts()
            .await
            .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"))
    } else {
        Ok(cfg
            .accounts
            .iter()
            .map(|a| StoredNylasAccount {
                id: a.id.clone(),
                email: a.email.clone(),
                provider: a.provider.clone(),
                sender_name: None,
                signature_html: None,
                reply_to: None,
                aliases: None,
                default_new_signature: None,
                default_reply_signature: None,
            })
            .collect())
    }
}

pub(super) async fn resolve_scoped_account(
    state: &AppState,
    nylas: &NylasRuntime,
    cfg: &LoadedNylasConfig,
    account_id: &str,
) -> Result<(StoredNylasAccount, String), Response> {
    let accounts = load_accounts_full(cfg).await?;
    for acc in accounts {
        let local_id = account_opaque_id(
            state.crypto.as_ref(),
            nylas,
            &cfg.settings.application_id,
            &acc.id,
        );
        if local_id == account_id {
            let scope = nylas.opaque_handle(&["scope", &cfg.settings.application_id, &acc.id]);
            return Ok((acc, scope));
        }
    }
    Err(json_error(StatusCode::CONFLICT, "mail_not_connected"))
}

pub(super) async fn resolve_crm_mail_account_id(
    state: &AppState,
    account_id: &str,
) -> Option<String> {
    let nylas = state.nylas.as_ref()?;
    let cfg = load_current_nylas_config(nylas).await.ok().flatten()?;
    if !cfg.enabled {
        return None;
    }
    if let Ok((acc, _)) = resolve_scoped_account(state, nylas, &cfg, account_id).await {
        return Some(acc.id);
    }
    let accounts = load_accounts_full(&cfg).await.ok()?;
    accounts
        .into_iter()
        .find(|acc| acc.id == account_id)
        .map(|acc| acc.id)
}

pub(super) async fn rewrite_crm_mail_files(
    state: &AppState,
    files: &mut [getrich_core::crm_contracts::CrmFileDto],
) {
    let Some(nylas) = state.nylas.as_ref() else {
        return;
    };
    let Ok(Some(cfg)) = load_current_nylas_config(nylas).await else {
        return;
    };
    let app_id = &cfg.settings.application_id;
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
        let opaque_account = account_opaque_id(state.crypto.as_ref(), nylas, app_id, raw_account);
        let scope = nylas.opaque_handle(&["scope", app_id, raw_account]);
        let opaque_msg = nylas.opaque_handle(&["message", &scope, raw_msg]);
        let opaque_att = nylas.opaque_handle(&["attachment", &scope, raw_msg, raw_att]);
        file.download_url = format!(
            "/api/integrations/nylas/mail/attachment?account={}&thread={}&message={}&attachment={}",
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
// timestamp and snippet must be used together with its From and To.
fn live_thread_representative(thread: &Value) -> Option<(&Value, u64)> {
    let msg = thread.get("latest_draft_or_message")?;
    let id = msg.get("id")?.as_str()?;
    if msg.get("object").and_then(Value::as_str) == Some("draft")
        || !thread
            .get("message_ids")?
            .as_array()?
            .iter()
            .any(|value| value.as_str() == Some(id))
    {
        return None;
    }
    let ts = valid_ts(msg.get("date"))?;
    Some((msg, ts))
}

#[cfg(test)]
mod live_thread_representative_tests {
    use super::{live_thread_representative, parse_contacts};
    use serde_json::json;

    #[test]
    fn uses_real_latest_message_but_never_uses_a_draft() {
        let mut thread = json!({
            "message_ids": ["sent-1"],
            "latest_draft_or_message": {
                "id": "sent-1", "object": "message", "date": 1760000000,
                "from": [{"name":"Alice","email":"alice@example.com"}],
                "to": [{"name":"Buyer","email":"buyer@example.com"}]
            }
        });
        let (message, timestamp) = live_thread_representative(&thread).unwrap();
        assert_eq!(timestamp, 1760000000);
        assert_eq!(parse_contacts(message.get("from"), 8)[0].name, "Alice");
        assert_eq!(parse_contacts(message.get("to"), 8)[0].name, "Buyer");

        thread["latest_draft_or_message"]["object"] = json!("draft");
        assert!(live_thread_representative(&thread).is_none());
        thread["latest_draft_or_message"]["object"] = json!("message");
        thread["latest_draft_or_message"]["id"] = json!("not-in-message-ids");
        assert!(live_thread_representative(&thread).is_none());
        assert!(live_thread_representative(&json!({"participants": []})).is_none());
    }
}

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
    nylas: &NylasRuntime,
    cfg: &LoadedNylasConfig,
    grant_id: &str,
    refs: &[String],
    by_thread: bool,
) -> HashMap<String, (MailTrackingState, Option<String>)> {
    let Some(ref archive) = nylas.archive else {
        return HashMap::new();
    };
    if refs.is_empty() {
        return HashMap::new();
    }
    archive
        .list_receipt_details(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            grant_id,
            refs,
            by_thread,
        )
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

fn require_nylas_enabled(cfg: &LoadedNylasConfig) -> Result<(), Response> {
    if !cfg.enabled {
        return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
    }
    Ok(())
}

async fn resolve_thread_ref(
    nylas: &NylasRuntime,
    cfg: &LoadedNylasConfig,
    scope: &str,
    account_grant: &str,
    thread_id: &str,
) -> Result<String, NylasError> {
    if is_mail_thread_id(thread_id)
        && let Some(ref pg) = cfg.pg_store
    {
        let resolved = pg
            .resolve_thread(thread_id)
            .await
            .map_err(|_| NylasError::new("mail_cursor_expired", None))?;
        if let Some(r) = resolved.filter(|r| r.grant_ref == account_grant) {
            return Ok(r.external_id);
        }
        return Err(NylasError::new("provider_not_found", None));
    }
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(HandleEntry::Thread {
        scope: h_scope,
        provider_id,
        ..
    }) = nylas.handles.get(thread_id, now)
        && h_scope == scope
    {
        return Ok(provider_id);
    }
    Err(NylasError::new("mail_cursor_expired", None))
}

async fn resolve_action_provider_threads(
    nylas: &NylasRuntime,
    cfg: &LoadedNylasConfig,
    scope: &str,
    account_grant: &str,
    thread_or_conv_id: &str,
) -> Result<Vec<String>, NylasError> {
    if let Some(ref archive) = nylas.archive {
        let store =
            getrich_db::mail_conversations::MailConversationStore::new(archive.pool().clone());
        let target =
            super::mail_conversations::resolve_target_string(nylas, scope, thread_or_conv_id);
        if let Ok(Some(meta_val)) = store
            .get_meta(
                &cfg.settings.application_id,
                cfg.settings.region_str(),
                account_grant,
                &target,
            )
            .await
        {
            let meta = super::mail_conversations::parse_conversation_meta(&meta_val);
            let refs: Vec<String> = meta
                .threads
                .into_iter()
                .map(|t| t.provider_thread_id)
                .collect();
            if !refs.is_empty() {
                return Ok(refs);
            }
        }
    }
    resolve_thread_ref(nylas, cfg, scope, account_grant, thread_or_conv_id)
        .await
        .map(|t| vec![t])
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
    nylas: &NylasRuntime,
    cfg: &LoadedNylasConfig,
    scope: &str,
    account_grant: &str,
    message_id: &str,
    thread_id: &str,
) -> Result<(String, String), NylasError> {
    let provider_thread = resolve_thread_ref(nylas, cfg, scope, account_grant, thread_id).await?;
    if let Some(id) = archived_message_id(message_id) {
        let Some(archive) = nylas.archive.as_ref() else {
            return Err(NylasError::new("provider_not_found", None));
        };
        return archive
            .resolve_message_id(
                &cfg.settings.application_id,
                cfg.settings.region_str(),
                account_grant,
                &provider_thread,
                id,
            )
            .await
            .map_err(|_| NylasError::new("storage_error", None))?
            .map(|provider_id| (provider_id, provider_thread))
            .ok_or_else(|| NylasError::new("provider_not_found", None));
    }
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(HandleEntry::Message {
        scope: h_scope,
        provider_id,
        provider_thread: h_thread,
        ..
    }) = nylas.handles.get(message_id, now)
        && h_scope == scope
        && h_thread == provider_thread
    {
        return Ok((provider_id, h_thread));
    }
    Err(NylasError::new("mail_cursor_expired", None))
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
        let inline_only = is_inline_only_mail_part(disposition, inline_flag, cid);
        let content_type = field("content_type", "contentType")
            .and_then(Value::as_str)
            .map(attachment_header)
            .filter(|mime| mime.len() <= 128 && MIME_TYPE_RE.is_match(mime))
            .unwrap_or_default()
            .to_ascii_lowercase();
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
    nylas: &NylasRuntime,
    scope: &str,
    message: &str,
    row: &Value,
    desktop: bool,
) -> (Vec<String>, Vec<MailAttachmentMeta>, Vec<String>) {
    project_attachments(row, desktop, |id| {
        nylas.opaque_handle(&["attachment", scope, message, id])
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
                content_type: att.content_type,
                byte_size: att.byte_size,
            });
        }
    }
    (inline_ids, attachments, files)
}

fn preserve_desktop_message_ref(message: &mut MailMessageDetail, reference: &str, row: &Value) {
    if archived_message_id(reference).is_some() {
        message.id = reference.to_owned();
        message.attachments =
            project_attachments(row, false, |id| archived_attachment_ref(reference, id)).1;
    }
}

async fn project_message(
    nylas: &NylasRuntime,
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
    project_message_with_body(nylas, scope, row, provider_thread, tracking, gmail, preview).await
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
    nylas: &NylasRuntime,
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
        let id = nylas.opaque_handle(&["message", scope, provider_thread, msg_provider_id]);
        nylas
            .keep_handle(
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

    let (inline_ids, attachments, files) = if let Some(reference) = archived_ref {
        project_attachments(row, false, |id| archived_attachment_ref(&reference, id))
    } else {
        project_reader_attachments(nylas, scope, msg_provider_id, row, false)
    };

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
    let nylas = NylasRuntime {
        client: getrich_integrations::nylas::NylasClient::new(),
        managed: false,
        tracking_available: false,
        sync_available: false,
        persisted: None,
        archive: None,
        local_json_path: Default::default(),
        draft: Default::default(),
        authorization: Default::default(),
        op_lock: Default::default(),
        handles: Default::default(),
        handle_secret: [0; 32],
        picture_cache: Default::default(),
    };
    let row = serde_json::json!({
        "id": "fixture-message",
        "body": "<p>Fixture message</p><img src=\"cid:image.1@example.test\">",
        "attachments": [
            {"id": "inline-1", "content_id": "<image.1@example.test>"},
            {"id": "invalid", "content_id": "<image with spaces>"},
            {"id": "over-limit", "content_id": "a".repeat(257)},
            {"id": "regular", "filename": "fixture.pdf", "content_type": "application/pdf"},
        ],
    });
    let projected = project_message(&nylas, "scope", &row, "fixture-thread", None, true).await;
    assert!(!projected.body_missing);
    assert_eq!(projected.body, row["body"].as_str().unwrap());
    assert_eq!(projected.inline_ids, ["image.1@example.test"]);
    // Invalid CIDs cannot be loaded in the body, but must not hide the file.
    assert_eq!(projected.files, ["attachment", "attachment", "fixture.pdf"]);
    assert_eq!(projected.sent, Some(false));
    let mut sent = row;
    sent["folders"] = serde_json::json!(["SENT", "INBOX"]);
    let gmail = project_message(&nylas, "scope", &sent, "fixture-thread", None, true).await;
    assert_eq!(gmail.sent, Some(true));
    let unknown = project_message(&nylas, "scope", &sent, "fixture-thread", None, false).await;
    assert_eq!(unknown.sent, None);
    sent["sent"] = serde_json::json!(true);
    let normalized = project_message(&nylas, "scope", &sent, "fixture-thread", None, false).await;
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

pub(crate) async fn resolve_cached_folder_roles(
    client: &getrich_integrations::nylas::NylasClient,
    archive: Option<&getrich_db::mail_archive::MailArchiveStore>,
    settings: &NylasSettings,
    grant_id: &str,
    allow_cooldown_refresh: bool,
) -> Result<Vec<getrich_integrations::nylas::FolderRoleEntry>, NylasError> {
    if !client.has_fresh_folder_cache(settings, grant_id)
        && let Some(store) = archive
        && let Ok(Some(Value::Array(raw))) = store
            .read_folder_roles(&settings.application_id, settings.region_str(), grant_id)
            .await
    {
        let entries = getrich_integrations::nylas::NylasClient::parse_folder_role_entries(&raw);
        if !entries.is_empty() {
            client.seed_folder_roles_if_empty(settings, grant_id, entries);
        }
    }

    let entries = client
        .cached_folder_roles(settings, grant_id, allow_cooldown_refresh)
        .await?;
    if let Some(store) = archive
        && !entries.is_empty()
        && let Ok(roles_json) = serde_json::to_value(&entries)
    {
        let _ = store
            .save_folder_roles(
                &settings.application_id,
                settings.region_str(),
                grant_id,
                &roles_json,
            )
            .await;
    }
    Ok(entries)
}

pub(crate) async fn find_folder_id(
    nylas: &NylasRuntime,
    settings: &NylasSettings,
    grant_id: &str,
    attribute: &str,
) -> Result<String, NylasError> {
    let entries = resolve_cached_folder_roles(
        &nylas.client,
        nylas.archive.as_ref(),
        settings,
        grant_id,
        false,
    )
    .await?;
    if let Some(id) =
        getrich_integrations::nylas::NylasClient::find_folder_id_in_entries(&entries, attribute)
    {
        return Ok(id);
    }

    let refreshed = resolve_cached_folder_roles(
        &nylas.client,
        nylas.archive.as_ref(),
        settings,
        grant_id,
        true,
    )
    .await?;
    getrich_integrations::nylas::NylasClient::find_folder_id_in_entries(&refreshed, attribute)
        .ok_or_else(|| NylasError::new("mail_folder_unavailable", None))
}

async fn find_folder(
    nylas: &NylasRuntime,
    settings: &NylasSettings,
    grant_id: &str,
    attribute: &str,
) -> Result<Value, NylasError> {
    let mut page_token: Option<String> = None;
    let target_attr = format!("\\{}", attribute.to_lowercase());
    let mut all_roles = Vec::new();
    let mut found = None;

    for _ in 0..10 {
        let page = nylas
            .client
            .folders(settings, grant_id, page_token.as_deref())
            .await?;
        let data = page
            .get("data")
            .and_then(|v| v.as_array())
            .ok_or_else(|| NylasError::new("invalid_response", None))?;
        for folder in data {
            let fid = folder.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let attrs = folder
                .get("attributes")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_lowercase()))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if !fid.is_empty() && !attrs.is_empty() {
                all_roles.push(serde_json::json!({ "id": fid, "attributes": attrs }));
            }
            if found.is_none()
                && !fid.is_empty()
                && (attrs.iter().any(|a| a == &target_attr) || fid.eq_ignore_ascii_case(attribute))
            {
                found = Some(folder.clone());
            }
        }
        let next = page
            .get("next_cursor")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if found.is_some() || next.is_none() || next == page_token {
            break;
        }
        page_token = next;
    }

    if let (Some(archive), Some(roles)) = (
        nylas.archive.as_ref(),
        if all_roles.is_empty() {
            None
        } else {
            Some(Value::Array(all_roles))
        },
    ) {
        let _ = archive
            .save_folder_roles(
                &settings.application_id,
                settings.region_str(),
                grant_id,
                &roles,
            )
            .await;
    }

    found.ok_or_else(|| NylasError::new("mail_folder_unavailable", None))
}

fn validate_image_magic(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

// ============================================================================
// Route Handlers
// ============================================================================

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/accounts",
    operation_id = "mailAccounts",
    responses((status = 200, description = "mailAccounts", body = MailAccountsResponse))
)]
pub async fn get_accounts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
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

    // The read guard already checks the admin cookie when configured.
    // Sessionless local previews may read, but must never mutate a real mailbox.
    let can_write = state.sessions.as_ref().is_some_and(|s| s.is_configured());
    let list = accounts
        .into_iter()
        .map(|a| {
            let id = account_opaque_id(
                state.crypto.as_ref(),
                &nylas,
                &cfg.settings.application_id,
                &a.id,
            );
            let email = a.email.unwrap_or_default();
            let provider = a.provider.unwrap_or_default();
            let has_pg = cfg.pg_store.is_some();
            Mailbox {
                id,
                email,
                provider,
                can_write: Some(can_write),
                can_disconnect: Some(has_pg && can_write),
                can_set_sender_name: Some(has_pg && can_write),
                sender_name: a.sender_name,
                signature_html: a.signature_html,
                can_set_signature: Some(has_pg && can_write),
                reply_to: a.reply_to,
                aliases: a.aliases,
                default_new_signature: a.default_new_signature,
                default_reply_signature: a.default_reply_signature,
                can_set_sender_defaults: Some(has_pg && can_write),
                can_track: Some(cfg.tracking_available && can_write),
            }
        })
        .collect();

    json_ok(StatusCode::OK, &MailAccountsResponse { accounts: list })
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/contact-picture",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let target_email = q.email.trim().to_lowercase();
    let cache_key = crate::state::PictureCacheKey {
        provider: "nylas",
        config_scope: format!(
            "{}:{}",
            cfg.settings.application_id,
            cfg.settings.region_str()
        ),
        account_id: acc.id.clone(),
        email: target_email.clone(),
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    if !cfg.enabled {
        let cached = nylas.picture_cache.get_fresh(&cache_key, now_ms).flatten();
        return json_ok(
            StatusCode::OK,
            &MailContactPictureResponse {
                source: cached.as_ref().map(|_| "contact".to_string()),
                url: cached,
            },
        );
    }

    let url = nylas
        .picture_cache
        .lookup_or_fetch(cache_key, now_ms, || async {
            let mut had_upstream_error = false;
            for source in ["address_book", "inbox"] {
                let mut page_token: Option<String> = None;
                for _ in 0..3 {
                    let page = match nylas
                        .client
                        .contacts(
                            &cfg.settings,
                            &acc.id,
                            &target_email,
                            source,
                            page_token.as_deref(),
                        )
                        .await
                    {
                        Ok(p) => p,
                        Err(_) => {
                            had_upstream_error = true;
                            break;
                        }
                    };
                    if let Some(contacts) = page.get("data").and_then(|v| v.as_array()) {
                        for contact in contacts {
                            let Some(cid) = contact.get("id").and_then(|v| v.as_str()) else {
                                continue;
                            };
                            let email_match = contact
                                .get("emails")
                                .and_then(|v| v.as_array())
                                .is_some_and(|arr| {
                                    arr.iter().any(|item| {
                                        item.get("email")
                                            .and_then(|e| e.as_str())
                                            .is_some_and(|e| e.eq_ignore_ascii_case(&target_email))
                                    })
                                });
                            if !email_match {
                                continue;
                            }
                            match nylas
                                .client
                                .contact_picture(&cfg.settings, &acc.id, cid)
                                .await
                            {
                                Ok(pic) => {
                                    if let Some(raw_url) =
                                        pic.pointer("/data/picture").and_then(|v| v.as_str())
                                        && !raw_url.is_empty()
                                    {
                                        return Ok(Some(raw_url.to_string()));
                                    }
                                }
                                Err(err) if err.code != "provider_not_found" => {
                                    had_upstream_error = true;
                                }
                                Err(_) => {}
                            }
                        }
                    }
                    page_token = page
                        .get("next_cursor")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string);
                    if page_token.is_none() {
                        break;
                    }
                }
            }
            if had_upstream_error {
                Err(crate::state::PictureCacheError::Upstream)
            } else {
                Ok(None)
            }
        })
        .await
        .ok()
        .flatten();

    json_ok(
        StatusCode::OK,
        &MailContactPictureResponse {
            source: url.as_ref().map(|_| "contact".to_string()),
            url,
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/inbox",
    operation_id = "mailInbox",
    params(MailInboxQuery),
    responses((status = 200, description = "mailInbox", body = MailInboxResponse))
)]
pub async fn get_inbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailInboxQuery>,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let view = q.view.unwrap_or(MailView::Inbox);
    let classified_inbox = matches!(view, MailView::Important | MailView::Other);
    if classified_inbox && !is_gmail_account(&acc) {
        return json_error(
            StatusCode::CONFLICT,
            "mail_inbox_classification_unsupported",
        );
    }
    let view_str = view.as_str();

    // Check cursor if present
    let mut prev_page_token: Option<String> = None;
    let mut prev_folder: Option<String> = None;
    let mut prev_before: Option<(Option<i64>, Option<String>)> = None;

    if let Some(ref cur_id) = q.cursor {
        let now = chrono::Utc::now().timestamp_millis();
        match nylas.handles.get(cur_id, now) {
            Some(HandleEntry::Page {
                kind,
                scope: h_scope,
                folder,
                page_token,
                before_sort_at,
                before_local_id,
                ..
            }) if kind == view_str && h_scope == scope => {
                prev_folder = folder;
                prev_page_token = page_token;
                if before_sort_at.is_some() || before_local_id.is_some() {
                    prev_before = Some((before_sort_at, before_local_id));
                }
            }
            _ => return json_error(StatusCode::CONFLICT, "mail_cursor_expired"),
        }
    }

    // Try archive first (logical conversation projection)
    if (q.cursor.is_none() || prev_before.is_some())
        && let Some(ref archive) = nylas.archive
    {
        let conv_store =
            getrich_db::mail_conversations::MailConversationStore::new(archive.pool().clone());
        let (b_sort, b_id) = prev_before.clone().unwrap_or((None, None));
        let cache_scope = getrich_infra::CacheKeyBuilder::mail_scope(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        );
        let list_res = if q.cursor.is_none() && q.search.as_deref().is_none_or(str::is_empty) {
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
                                &cfg.settings.application_id,
                                cfg.settings.region_str(),
                                &acc.id,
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
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
                    view_str,
                    q.search.as_deref(),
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
                    // Stable only for the exact scoped archive keyset boundary.
                    // Rotating provider cursors are deliberately left unchanged.
                    let c_id =
                        if let (Some(sort_at), Some(local_id)) = (sort_at, local_id.as_deref()) {
                            nylas.opaque_handle(&[
                                "archive-inbox-page-v1",
                                &scope,
                                view_str,
                                q.search.as_deref().unwrap_or_default(),
                                &sort_at.to_string(),
                                local_id,
                            ])
                        } else {
                            NylasRuntime::new_random_id()
                        };
                    nylas
                        .keep_handle(
                            c_id.clone(),
                            HandleEntry::Page {
                                kind: view_str.to_string(),
                                scope: scope.clone(),
                                thread: None,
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

                let page_items: Vec<Value> = items.into_iter().take(INBOX_PAGE_SIZE).collect();
                let thread_refs: Vec<String> = page_items
                    .iter()
                    .filter_map(|item| {
                        item.get("providerId")
                            .and_then(|v| v.as_str())
                            .map(ToString::to_string)
                    })
                    .collect();
                let tracking_map =
                    load_tracking_map(&nylas, &cfg, &acc.id, &thread_refs, true).await;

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
                        let tracking_entry = item
                            .get("providerId")
                            .and_then(|v| v.as_str())
                            .and_then(|pid| tracking_map.get(pid));
                        let tracking = tracking_entry.map(|(state, _)| *state);
                        let tracking_opened_at = tracking_entry.and_then(|(_, at)| at.clone());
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

    // Nylas thread labels are a union across messages. They cannot prove that
    // a currently-inbox message (rather than an archived sibling) is important.
    // Do not infer "Other" from incomplete data.
    if classified_inbox {
        return json_error(StatusCode::CONFLICT, "mail_inbox_classification_pending");
    }
    // A provider thread can contain both Trash and live siblings. Only the
    // message-level archive can implement GetRich's All Mail membership.
    if matches!(view, MailView::All) {
        if nylas.archive.is_none() {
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

    // Fallback to live Nylas API
    let (attr, filters): (Option<&str>, Vec<(&str, &str)>) = match view {
        MailView::Inbox => (Some("inbox"), vec![]),
        MailView::Important | MailView::Other => unreachable!("handled by archive"),
        MailView::Unread => (Some("inbox"), vec![("unread", "true")]),
        MailView::Starred => (None, vec![("starred", "true")]),
        MailView::Sent => (Some("sent"), vec![]),
        MailView::All => unreachable!("handled by archive"),
        MailView::Archive => (Some("archive"), vec![]),
        MailView::Junk => (Some("junk"), vec![]),
        MailView::Trash => (Some("trash"), vec![]),
    };

    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }

    let folder = if let Some(a) = attr {
        if let Some(pf) = prev_folder {
            Some(pf)
        } else {
            match find_folder_id(&nylas, &cfg.settings, &acc.id, a).await {
                Ok(fid) => Some(fid),
                Err(e) => return nylas_error_response(e),
            }
        }
    } else {
        None
    };

    let page = match nylas
        .client
        .inbox_threads(
            &cfg.settings,
            &acc.id,
            folder.as_deref(),
            prev_page_token.as_deref(),
            &filters,
        )
        .await
    {
        Ok(p) => p,
        Err(e) => return nylas_error_response(e),
    };

    let items = page
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let provider_ids: Vec<String> = items
        .iter()
        .take(INBOX_PAGE_SIZE)
        .filter_map(|t| {
            t.get("id")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
        })
        .collect();

    let durable_map = if let Some(ref pg) = cfg.pg_store {
        pg.index_threads(&acc.id, &provider_ids)
            .await
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    let tracking_map = load_tracking_map(&nylas, &cfg, &acc.id, &provider_ids, true).await;

    let mut threads = Vec::new();
    let now = chrono::Utc::now().timestamp_millis();
    for t in items.into_iter().take(INBOX_PAGE_SIZE) {
        let Some(pid) = t.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let local_id = if let Some(d) = durable_map.get(pid) {
            d.clone()
        } else {
            let oid = nylas.opaque_handle(&["thread", &scope, pid]);
            nylas
                .keep_handle(
                    oid.clone(),
                    HandleEntry::Thread {
                        scope: scope.clone(),
                        provider_id: pid.to_string(),
                        expires_ms: now + HANDLE_TTL_MS,
                    },
                )
                .await
        };
        let fallback_ts = valid_ts(t.get("latest_message_received_date"))
            .or_else(|| valid_ts(t.get("latest_message_sent_date")));
        let representative = live_thread_representative(&t);
        let (snippet, timestamp, representative_from, representative_to) = match representative {
            Some((message, ts)) => (
                trunc_text(message.get("snippet"), 512),
                Some(ts),
                Some(parse_contacts(message.get("from"), 8)),
                Some(parse_contacts(message.get("to"), 8)),
            ),
            None => (trunc_text(t.get("snippet"), 512), fallback_ts, None, None),
        };
        threads.push(MailThread {
            id: local_id,
            subject: trunc_text(t.get("subject"), 2048),
            unread: t.get("unread").and_then(|v| v.as_bool()) == Some(true),
            starred: t.get("starred").and_then(|v| v.as_bool()) == Some(true),
            snippet,
            participants: parse_contacts(t.get("participants"), 8),
            representative_from,
            representative_to,
            has_attachments: t.get("has_attachments").and_then(|v| v.as_bool()) == Some(true),
            timestamp,
            count: t
                .get("message_ids")
                .and_then(|v| v.as_array())
                .map(|a| a.len() as u64),
            tracking: tracking_map.get(pid).map(|(state, _)| *state),
            tracking_opened_at: tracking_map.get(pid).and_then(|(_, at)| at.clone()),
            conversation_id: None,
            is_merged: None,
            provider_thread_count: None,
            custom_subject: None,
        });
    }

    let next_token = page
        .get("next_cursor")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let next_cursor = if let Some(nt) = next_token {
        let c_id = NylasRuntime::new_random_id();
        nylas
            .keep_handle(
                c_id.clone(),
                HandleEntry::Page {
                    kind: view_str.to_string(),
                    scope,
                    thread: None,
                    folder,
                    page_token: Some(nt),
                    before_sort_at: None,
                    before_local_id: None,
                    expires_ms: now + HANDLE_TTL_MS,
                },
            )
            .await;
        Some(c_id)
    } else {
        None
    };

    json_ok(
        StatusCode::OK,
        &MailInboxResponse {
            threads,
            next_cursor,
            source: None,
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/thread",
    operation_id = "mailThread",
    params(MailThreadQuery, ("X-GetRich-Mail-Sent" = Option<String>, Header, description = "Send 1 to receive message-level Sent membership")),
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let scope_mode = match q.scope {
        Some(getrich_core::contracts::MailThreadScopeMode::OriginalThread) => "original_thread",
        _ => "conversation",
    };

    let archive_only = q.cache == Some(MailThreadCacheMode::Archive);

    let mut prev_page_token: Option<String> = None;
    let mut prev_before: Option<(Option<i64>, Option<String>)> = None;
    if let Some(ref cur_id) = q.cursor {
        let now = chrono::Utc::now().timestamp_millis();
        match nylas.handles.get(cur_id, now) {
            Some(HandleEntry::Page {
                kind,
                scope: h_scope,
                thread: h_thread,
                page_token,
                before_sort_at,
                before_local_id,
                ..
            }) if kind == "detail"
                && h_scope == scope
                && h_thread.as_deref() == Some(q.thread.as_str()) =>
            {
                prev_page_token = page_token;
                if before_sort_at.is_some() || before_local_id.is_some() {
                    prev_before = Some((before_sort_at, before_local_id));
                }
            }
            _ => return json_error(StatusCode::CONFLICT, "mail_cursor_expired"),
        }
    }

    if (q.cursor.is_none() || prev_before.is_some())
        && let Some(ref archive) = nylas.archive
    {
        let conv_store =
            getrich_db::mail_conversations::MailConversationStore::new(archive.pool().clone());
        let target_str =
            super::mail_conversations::resolve_target_string(&nylas, &scope, &q.thread);
        let (b_sort, b_id) = prev_before.clone().unwrap_or((None, None));
        let cache_scope = getrich_infra::CacheKeyBuilder::mail_scope(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        );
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
                                &cfg.settings.application_id,
                                cfg.settings.region_str(),
                                &acc.id,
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
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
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
                        let c_id = NylasRuntime::new_random_id();
                        let sort_at = parse_sort_at_ms(items[14].get("sortAt"));
                        let local_id = items[14]
                            .get("localId")
                            .and_then(|v| v.as_str())
                            .map(ToString::to_string);
                        nylas
                            .keep_handle(
                                c_id.clone(),
                                HandleEntry::Page {
                                    kind: "detail".to_string(),
                                    scope: scope.clone(),
                                    thread: Some(q.thread.clone()),
                                    folder: None,
                                    page_token: None,
                                    before_sort_at: sort_at,
                                    before_local_id: local_id,
                                    expires_ms: chrono::Utc::now().timestamp_millis()
                                        + HANDLE_TTL_MS,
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
                        load_tracking_map(&nylas, &cfg, &acc.id, &msg_refs, false).await;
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
                            &nylas,
                            &scope,
                            row,
                            row_provider_thread,
                            tracking,
                            is_gmail_account(&acc),
                        )
                        .await;
                        message.tracking_opened_at = tracking_entry.and_then(|(_, at)| at.clone());
                        if !include_sent {
                            message.sent = None;
                        }
                        messages.push(message);
                    }
                    let conversation = if q.cursor.is_none() && !archive_only {
                        conv_store
                            .get_meta(
                                &cfg.settings.application_id,
                                cfg.settings.region_str(),
                                &acc.id,
                                &target_str,
                            )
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

    if archive_only {
        return json_error(StatusCode::NOT_FOUND, "mail_cache_miss");
    }

    let provider_thread = match resolve_thread_ref(&nylas, &cfg, &scope, &acc.id, &q.thread).await {
        Ok(t) => t,
        Err(e) => return nylas_error_response(e),
    };

    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }

    let page = match nylas
        .client
        .thread_messages(
            &cfg.settings,
            &acc.id,
            &provider_thread,
            prev_page_token.as_deref(),
            nylas.archive.is_some(),
        )
        .await
    {
        Ok(p) => p,
        Err(e) => return nylas_error_response(e),
    };

    let items: Vec<Value> = page
        .get("data")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|r| {
                    r.get("thread_id").and_then(|v| v.as_str()) == Some(provider_thread.as_str())
                        && r.get("id").and_then(|v| v.as_str()).is_some()
                })
                .take(15)
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    let msg_refs: Vec<String> = items
        .iter()
        .filter_map(|r| {
            r.get("id")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
        })
        .collect();
    let tracking_map = load_tracking_map(&nylas, &cfg, &acc.id, &msg_refs, false).await;

    let mut messages = Vec::new();
    for row in &items {
        let tracking_entry = row
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| tracking_map.get(id));
        let tracking = tracking_entry.map(|(state, _)| *state);
        let mut message = project_message(
            &nylas,
            &scope,
            row,
            &provider_thread,
            tracking,
            is_gmail_account(&acc),
        )
        .await;
        message.tracking_opened_at = tracking_entry.and_then(|(_, at)| at.clone());
        if !include_sent {
            message.sent = None;
        }
        messages.push(message);
    }

    let next_token = page
        .get("next_cursor")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let next_cursor = if let Some(nt) = next_token {
        let c_id = NylasRuntime::new_random_id();
        nylas
            .keep_handle(
                c_id.clone(),
                HandleEntry::Page {
                    kind: "detail".to_string(),
                    scope,
                    thread: Some(q.thread),
                    folder: None,
                    page_token: Some(nt),
                    before_sort_at: None,
                    before_local_id: None,
                    expires_ms: chrono::Utc::now().timestamp_millis() + HANDLE_TTL_MS,
                },
            )
            .await;
        Some(c_id)
    } else {
        None
    };

    json_ok(
        StatusCode::OK,
        &MailThreadResponse {
            messages,
            next_cursor,
            source: None,
            refreshing: None,
            conversation: None,
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/thread-route",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Some(ref pg) = cfg.pg_store else {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
    };
    let resolved = match pg.resolve_thread(&q.thread).await {
        Ok(Some(r)) => r,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "provider_not_found"),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    let t_res = match nylas
        .client
        .thread(&cfg.settings, &resolved.grant_ref, &resolved.external_id)
        .await
    {
        Ok(v) => v,
        Err(e) => return nylas_error_response(e),
    };
    let data = t_res.get("data").cloned().unwrap_or(Value::Null);
    let account_id = account_opaque_id(
        state.crypto.as_ref(),
        &nylas,
        &cfg.settings.application_id,
        &resolved.grant_ref,
    );
    json_ok(
        StatusCode::OK,
        &MailThreadRouteResponse {
            account: account_id,
            thread: BaseThread {
                id: q.thread,
                subject: trunc_text(data.get("subject"), 2048),
                unread: data.get("unread").and_then(|v| v.as_bool()) == Some(true),
                starred: data.get("starred").and_then(|v| v.as_bool()) == Some(true),
            },
        },
    )
}

pub(super) async fn load_scoped_message(
    nylas: &NylasRuntime,
    cfg: &LoadedNylasConfig,
    acc: &StoredNylasAccount,
    provider_id: &str,
    provider_thread: &str,
) -> Result<Value, NylasError> {
    if let Some(ref archive) = nylas.archive
        && let Ok(Some(cached)) = archive
            .read_message(
                &cfg.settings.application_id,
                cfg.settings.region_str(),
                &acc.id,
                provider_thread,
                provider_id,
            )
            .await
        && cached.get("body").and_then(Value::as_str).is_some()
    {
        return Ok(cached);
    }
    if !cfg.enabled {
        return Err(NylasError::new("integration_disabled", None));
    }
    let observed_before = Utc::now();
    let res = nylas
        .client
        .message(&cfg.settings, &acc.id, provider_id)
        .await?;
    let data = res
        .get("data")
        .cloned()
        .ok_or_else(|| NylasError::new("provider_not_found", None))?;
    if data.get("id").and_then(|v| v.as_str()) != Some(provider_id)
        || data.get("thread_id").and_then(|v| v.as_str()) != Some(provider_thread)
    {
        return Err(NylasError::new("provider_not_found", None));
    }
    if let Some(ref archive) = nylas.archive
        && let Some(body) = data.get("body").and_then(|v| v.as_str())
        // The inner-join body reader cannot distinguish missing metadata
        // from missing body. The scoped fill determines that safely.
        && let Ok(MailArchiveBodyFill::NotArchived) = archive
            .write_message_body_only(
                (&cfg.settings.application_id, cfg.settings.region_str(), &acc.id),
                provider_thread,
                provider_id,
                observed_before,
                body,
            )
            .await
    {
        let _ = archive
            .write_message(
                &cfg.settings.application_id,
                cfg.settings.region_str(),
                &acc.id,
                acc.email.as_deref(),
                &data,
                observed_before,
                None,
            )
            .await;
    }
    Ok(data)
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/message",
    operation_id = "mailMessage",
    params(MailMessageReadQuery, ("X-GetRich-Mail-Sent" = Option<String>, Header, description = "Send 1 to receive message-level Sent membership")),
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (pid, pthread) =
        match resolve_message_ref(&nylas, &cfg, &scope, &acc.id, &q.message, &q.thread).await {
            Ok(v) => v,
            Err(e) => return nylas_error_response(e),
        };
    let data = match load_scoped_message(&nylas, &cfg, &acc, &pid, &pthread).await {
        Ok(d) => d,
        Err(e) => return nylas_error_response(e),
    };
    let tracking_map =
        load_tracking_map(&nylas, &cfg, &acc.id, std::slice::from_ref(&pid), false).await;
    let tracking_entry = tracking_map.get(&pid);
    let tracking = tracking_entry.map(|(state, _)| *state);
    let mut msg = if q.purpose.is_some() {
        let body = data
            .get("body")
            .and_then(Value::as_str)
            .map(|text| utf8_mail_prefix(text, 512 * 1024));
        project_message_with_body(
            &nylas,
            &scope,
            &data,
            &pthread,
            tracking,
            is_gmail_account(&acc),
            body,
        )
        .await
    } else {
        project_message(
            &nylas,
            &scope,
            &data,
            &pthread,
            tracking,
            is_gmail_account(&acc),
        )
        .await
    };
    msg.tracking_opened_at = tracking_entry.and_then(|(_, at)| at.clone());
    preserve_desktop_message_ref(&mut msg, &q.message, &data);
    if !include_sent {
        msg.sent = None;
    }
    json_ok(StatusCode::OK, &MailMessageResponse { message: msg })
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/inline-image",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (pid, pthread) =
        match resolve_message_ref(&nylas, &cfg, &scope, &acc.id, &q.message, &q.thread).await {
            Ok(v) => v,
            Err(e) => return nylas_error_response(e),
        };
    let data = match load_scoped_message(&nylas, &cfg, &acc, &pid, &pthread).await {
        Ok(d) => d,
        Err(e) => return nylas_error_response(e),
    };
    let Some(att) = reader_attachments(&data, false).find(|part| part.cid == Some(q.cid.as_str()))
    else {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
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
    let limit = if q.purpose.is_some() {
        2_100_000
    } else {
        // Match the composer per-image budget. The reader still enforces a
        // byte limit, image magic checks and a shared decode/load budget.
        1024 * 1024
    };
    if att.byte_size.unwrap_or(0) > limit as u64 {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit");
    }
    let bytes = match nylas
        .client
        .download_attachment(&cfg.settings, &acc.id, &pid, att.id, limit)
        .await
    {
        Ok(b) => b,
        Err(e) => return nylas_error_response(e),
    };
    if !validate_image_magic(&mime, &bytes) {
        return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
    }
    let url = format!("data:{mime};base64,{}", B64_STD.encode(&bytes));
    json_ok(StatusCode::OK, &MailInlineImageResponse { url })
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/raw-message",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (pid, _) =
        match resolve_message_ref(&nylas, &cfg, &scope, &acc.id, &q.message, &q.thread).await {
            Ok(v) => v,
            Err(e) => return nylas_error_response(e),
        };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    let decoded = match nylas.client.raw_message(&cfg.settings, &acc.id, &pid).await {
        Ok(d) => d,
        Err(e) => return nylas_error_response(e),
    };

    let ext = if decoded.kind == "message" {
        "eml"
    } else {
        "mime"
    };
    let mut res = Response::new(Body::from(decoded.bytes));
    *res.status_mut() = StatusCode::OK;
    apply_api_headers(res.headers_mut());
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(disp) = HeaderValue::from_str(&format!("attachment; filename=original.{ext}")) {
        res.headers_mut().insert(header::CONTENT_DISPOSITION, disp);
    }
    if let Ok(src) = HeaderValue::from_str(decoded.kind) {
        res.headers_mut().insert(
            header::HeaderName::from_static("x-getrich-mail-source"),
            src,
        );
    }
    res
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/attachment",
    operation_id = "mailAttachment",
    params(MailAttachmentQuery),
    responses((status = 200, description = "Original attachment, or inline PDF when requested",
        content(("application/octet-stream"), ("application/pdf"))))
)]
pub async fn get_attachment(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailAttachmentQuery>,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (pid, pthread) =
        match resolve_message_ref(&nylas, &cfg, &scope, &acc.id, &q.message, &q.thread).await {
            Ok(v) => v,
            Err(e) => return nylas_error_response(e),
        };
    let data = match load_scoped_message(&nylas, &cfg, &acc, &pid, &pthread).await {
        Ok(d) => d,
        Err(e) => return nylas_error_response(e),
    };
    let archived = archived_message_id(&q.message).is_some();
    let Some(file) = reader_attachments(&data, false).find(|part| {
        !part.inline_only
            && if archived {
                archived_attachment_ref(&q.message, part.id) == q.attachment
            } else {
                nylas.opaque_handle(&["attachment", &scope, &pid, part.id]) == q.attachment
            }
    }) else {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
    };
    let preview = q.preview.as_deref() == Some("pdf");
    let generic_pdf = (file.content_type.is_empty()
        || file.content_type == "application/octet-stream")
        && file.filename().to_ascii_lowercase().ends_with(".pdf");
    if preview && file.content_type != "application/pdf" && !generic_pdf {
        return json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "attachment_preview_unavailable",
        );
    }
    let limit = q.max_bytes.map_or(32 * 1024 * 1024, |limit| limit as usize);
    if file.byte_size.unwrap_or(0) > limit as u64 {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit");
    }
    let bytes = match nylas
        .client
        .download_attachment(&cfg.settings, &acc.id, &pid, file.id, limit)
        .await
    {
        Ok(b) => b,
        Err(e) => return nylas_error_response(e),
    };
    if preview && !bytes.starts_with(b"%PDF-") {
        return json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "attachment_preview_unavailable",
        );
    }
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
    let mut res = Response::new(Body::from(bytes));
    *res.status_mut() = StatusCode::OK;
    apply_api_headers(res.headers_mut());
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(if preview {
            "application/pdf"
        } else {
            "application/octet-stream"
        }),
    );
    if let Ok(disp) = HeaderValue::from_str(&format!(
        "{}; filename={}; filename*=UTF-8''{encoded}",
        if preview { "inline" } else { "attachment" },
        if preview {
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
    path = "/api/integrations/nylas/mail/unread-count",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !cfg.enabled {
        return json_ok(
            StatusCode::OK,
            &MailUnreadCountResponse { unread_count: None },
        );
    }
    let cache_scope = getrich_infra::CacheKeyBuilder::mail_scope(
        &cfg.settings.application_id,
        cfg.settings.region_str(),
        &acc.id,
    );
    let unread = state
        .infra
        .cache
        .get_or_load::<Option<u64>, (), _, _>(
            getrich_infra::CachePolicyId::MailUnreadCount,
            &cache_scope,
            "unread_count",
            "inbox",
            || async {
                let folder = find_folder(&nylas, &cfg.settings, &acc.id, "inbox")
                    .await
                    .map_err(|_| ())?;
                Ok(folder["unread_count"].as_u64())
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
    path = "/api/integrations/nylas/mail/total-count",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let cache_scope = getrich_infra::CacheKeyBuilder::mail_scope(
        &cfg.settings.application_id,
        cfg.settings.region_str(),
        &acc.id,
    );
    let total_count = match state
        .infra
        .cache
        .get_or_load(
            getrich_infra::CachePolicyId::MailTotalCount,
            &cache_scope,
            "total_count",
            "inbox",
            || async {
                if let Some(ref archive) = nylas.archive {
                    archive
                        .inbox_conversation_total(
                            &cfg.settings.application_id,
                            cfg.settings.region_str(),
                            &acc.id,
                        )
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
    path = "/api/integrations/nylas/mail/sidebar-counts",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let cache_scope = getrich_infra::CacheKeyBuilder::mail_scope(
        &cfg.settings.application_id,
        cfg.settings.region_str(),
        &acc.id,
    );
    let (all_count, important_count, junk_unread_count, trash_unread_count) = match state
        .infra
        .cache
        .get_or_load(
            getrich_infra::CachePolicyId::MailSidebarCounts,
            &cache_scope,
            "sidebar_counts",
            "default",
            || async {
                if let Some(ref archive) = nylas.archive {
                    archive
                        .sidebar_conversation_counts(
                            &cfg.settings.application_id,
                            cfg.settings.region_str(),
                            &acc.id,
                        )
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
    path = "/api/integrations/nylas/mail/notification-preview",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    let folder = find_folder_id(&nylas, &cfg.settings, &acc.id, "inbox")
        .await
        .ok();
    let page = match nylas
        .client
        .inbox_threads(
            &cfg.settings,
            &acc.id,
            folder.as_deref(),
            None,
            &[("unread", "true")],
        )
        .await
    {
        Ok(p) => p,
        Err(e) => return nylas_error_response(e),
    };
    let items = page
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut messages = Vec::new();
    for t in items.into_iter().take(5) {
        let tid = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let first_p = t
            .get("participants")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first());
        let sender = first_p
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                first_p
                    .and_then(|p| p.get("email"))
                    .and_then(|v| v.as_str())
            })
            .unwrap_or("")
            .to_string();
        let sender_email = first_p
            .and_then(|p| p.get("email"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let ts = valid_ts(t.get("latest_message_received_date"))
            .or_else(|| valid_ts(t.get("latest_message_sent_date")))
            .unwrap_or(0);
        messages.push(MailPreviewItem {
            id: nylas.opaque_handle(&["preview", &scope, tid]),
            timestamp: ts,
            sender,
            sender_email,
            subject: trunc_text(t.get("subject"), 2048),
            snippet: trunc_text(t.get("snippet"), 512),
            thread_id: None,
        });
    }
    json_ok(
        StatusCode::OK,
        &MailNotificationPreviewResponse { messages },
    )
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/sync-status",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = nylas.archive else {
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
                error: None,
                finished_at: None,
                requested: None,
            },
        );
    };
    sync_status_response(archive, &cfg.settings, &acc.id, cfg.sync_enabled, None).await
}

async fn sync_status_response(
    archive: &getrich_db::mail_archive::MailArchiveStore,
    settings: &NylasSettings,
    grant: &str,
    sync_enabled: bool,
    requested: Option<bool>,
) -> Response {
    match archive
        .status(&settings.application_id, settings.region_str(), grant)
        .await
    {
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
                error: val
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                finished_at: val
                    .get("finishedAt")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                requested,
            };
            json_ok(StatusCode::OK, &status)
        }
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/sync-retry",
    operation_id = "mailSyncRetry",
    request_body = getrich_core::contracts::EmptyObject,
    params(AccountQuery),
    responses((status = 200, description = "mailSyncRetry", body = MailSyncStatus))
)]
pub async fn post_sync_retry(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !cfg.sync_enabled {
        return json_error(StatusCode::CONFLICT, "mail_sync_unavailable");
    }
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::CONFLICT, "mail_sync_unavailable");
    };
    if archive
        .retry(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        )
        .await
        .is_err()
    {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
    }
    sync_status_response(archive, &cfg.settings, &acc.id, cfg.sync_enabled, None).await
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/resync",
    operation_id = "mailResync",
    request_body = getrich_core::contracts::EmptyObject,
    params(AccountQuery),
    responses((status = 200, description = "mailResync", body = MailSyncStatus))
)]
pub async fn post_resync(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !cfg.sync_enabled {
        return json_error(StatusCode::CONFLICT, "mail_sync_unavailable");
    }
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::CONFLICT, "mail_sync_unavailable");
    };
    let requested = match archive
        .request_repair(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        )
        .await
    {
        Ok(requested) => requested,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    sync_status_response(
        archive,
        &cfg.settings,
        &acc.id,
        cfg.sync_enabled,
        Some(requested),
    )
    .await
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/connection-check",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    match nylas.client.grant_details(&cfg.settings, &acc.id).await {
        Ok(details) => json_ok(
            StatusCode::OK,
            &MailConnectionCheckResponse {
                state: details.state,
                checked_at: details.checked_at,
            },
        ),
        Err(e) => nylas_error_response(e),
    }
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/connection-details",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    match nylas.client.grant_details(&cfg.settings, &acc.id).await {
        Ok(details) => json_ok(StatusCode::OK, &details),
        Err(e) => nylas_error_response(e),
    }
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/connection-test",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let details = match nylas.client.grant_details(&cfg.settings, &acc.id).await {
        Ok(d) => d,
        Err(e) => return nylas_error_response(e),
    };
    if details.state != MailHealthState::Connected {
        return json_ok(
            StatusCode::OK,
            &MailConnectionTestResponse {
                state: details.state,
                checked_at: details.checked_at,
                readable: false,
            },
        );
    }
    match nylas
        .client
        .probe_mailbox_read(&cfg.settings, &acc.id)
        .await
    {
        Ok(()) => json_ok(
            StatusCode::OK,
            &MailConnectionTestResponse {
                state: MailHealthState::Connected,
                checked_at: details.checked_at,
                readable: true,
            },
        ),
        Err(e) => nylas_error_response(e),
    }
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/webhook-status",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let _ = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let dest_id = match webhook_status_lookup(
        cfg.webhook_state,
        cfg.webhook_destination_id.as_deref(),
        state
            .integrations
            .as_ref()
            .is_some_and(|admin| admin.webhook_available),
    ) {
        Ok(dest_id) => dest_id,
        Err(status) => return json_ok(StatusCode::OK, &status),
    };
    match nylas
        .client
        .webhook_destination_status(&cfg.settings, dest_id)
        .await
    {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(e) => nylas_error_response(e),
    }
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/health-summary",
    operation_id = "mailHealthSummary",
    responses((status = 200, description = "mailHealthSummary", body = getrich_core::contracts::MailHealthSummaryResponse))
)]
pub async fn get_health_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (nylas, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Some(ref archive) = nylas.archive else {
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
    let raw = match archive
        .health_summary(&cfg.settings.application_id, cfg.settings.region_str())
        .await
    {
        Ok(val) => val,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    let mut accounts: Vec<getrich_core::contracts::MailAccountHealthSummary> = raw
        .get("accounts")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    for acc in &mut accounts {
        acc.account_id = account_opaque_id(
            state.crypto.as_ref(),
            &nylas,
            &cfg.settings.application_id,
            &acc.account_id,
        );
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
    let webhook_overdue = if cfg.sync_enabled && (webhook_pending > 0 || webhook_retrying > 0) {
        match archive
            .has_overdue_webhooks(&cfg.settings.application_id, cfg.settings.region_str())
            .await
        {
            Ok(overdue) => overdue,
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error"),
        }
    } else {
        false
    };
    let has_error = send_failed_7d > 0
        || accounts
            .iter()
            .any(|a| !a.connected || a.sync_state == "failed");
    let has_degraded = !cfg.sync_enabled
        || notification_delayed
        || webhook_overdue
        || webhook_retrying > 0
        || webhook_unresolved_errors > 0
        || send_unconfirmed > 0
        || accounts
            .iter()
            .any(|a| a.sync_error.is_some() || a.sync_attempts > 0);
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

// A destination ID enables upstream diagnostics; it is not required to receive signed events.
fn webhook_status_lookup(
    receiver: IntegrationWebhookState,
    destination: Option<&str>,
    available: bool,
) -> Result<&str, MailWebhookStatusResponse> {
    use IntegrationWebhookState::*;
    let state = match (receiver, destination, available) {
        (Disabled, None, _) => "not_configured",
        (_, _, false) => "unavailable",
        (Disabled, Some(_), true) => "receiver_disabled",
        (PendingSecret, _, true) => "pending_secret",
        (Enabled, None, true) => "receiver_enabled",
        (Enabled, Some(id), true) => return Ok(id),
    };
    Err(MailWebhookStatusResponse {
        state: state.into(),
        message_events: Vec::new(),
    })
}

#[cfg(test)]
#[test]
fn webhook_status_separates_local_receiver_from_upstream_destination() {
    use IntegrationWebhookState::*;
    for (receiver, destination, available, expected) in [
        (Disabled, None, true, "not_configured"),
        (Disabled, Some("destination"), true, "receiver_disabled"),
        (PendingSecret, Some("destination"), true, "pending_secret"),
        (PendingSecret, None, true, "pending_secret"),
        (Enabled, None, true, "receiver_enabled"),
        (Enabled, Some("destination"), false, "unavailable"),
    ] {
        let status = webhook_status_lookup(receiver, destination, available).unwrap_err();
        assert_eq!(status.state, expected);
        assert!(status.message_events.is_empty());
    }
    assert_eq!(
        webhook_status_lookup(Enabled, Some("destination"), true).unwrap(),
        "destination"
    );
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/aliases",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    match nylas
        .client
        .grant_aliases_full(&cfg.settings, &acc.id, acc.email.as_deref())
        .await
    {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(e) => nylas_error_response(e),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/unread",
    operation_id = "mailUnread",
    request_body = MailUnreadRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailUnread", body = MailUnreadResponse))
)]
pub async fn post_unread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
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
    if let Some(ref message) = req.message {
        let (provider_message, provider_thread) =
            match resolve_message_ref(&nylas, &cfg, &scope, &acc.id, message, &req.thread).await {
                Ok(value) => value,
                Err(error) => return nylas_error_response(error),
            };
        let observed = Utc::now();
        if let Err(error) = nylas
            .client
            .update_message_unread(&cfg.settings, &acc.id, &provider_message, req.unread)
            .await
        {
            return nylas_error_response(error);
        }
        if let Some(ref archive) = nylas.archive
            && archive
                .patch_message_unread(
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
                    &provider_thread,
                    &provider_message,
                    observed,
                    req.unread,
                )
                .await
                .is_err()
        {
            tracing::error!("Could not mirror provider-confirmed message read state");
        }
        state
            .invalidate_mail_scope(
                &cfg.settings.application_id,
                cfg.settings.region_str(),
                &acc.id,
            )
            .await;
        return json_ok(StatusCode::OK, &MailUnreadResponse { unread: req.unread });
    }
    let provider_threads =
        match resolve_action_provider_threads(&nylas, &cfg, &scope, &acc.id, &req.thread).await {
            Ok(t) => t,
            Err(e) => return nylas_error_response(e),
        };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    for provider_thread in &provider_threads {
        let observed = Utc::now();
        if let Err(e) = nylas
            .client
            .update_unread(&cfg.settings, &acc.id, provider_thread, req.unread)
            .await
        {
            return nylas_error_response(e);
        }
        if let Some(ref archive) = nylas.archive
            && archive
                .patch_thread_unread(
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
                    provider_thread,
                    observed,
                    req.unread,
                )
                .await
                .is_err()
        {
            tracing::error!("Could not mirror provider-confirmed thread read state");
        }
    }
    state
        .invalidate_mail_scope(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        )
        .await;
    json_ok(StatusCode::OK, &MailUnreadResponse { unread: req.unread })
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/star",
    operation_id = "mailStar",
    request_body = MailStarRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailStar", body = MailStarResponse))
)]
pub async fn post_star(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_nylas_enabled(&cfg) {
        return response;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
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
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let provider_threads =
        match resolve_action_provider_threads(&nylas, &cfg, &scope, &acc.id, &req.thread).await {
            Ok(threads) => threads,
            Err(error) => return nylas_error_response(error),
        };
    let mut result = Ok(());
    // On partial success, preserve updates already confirmed by the provider
    // and invalidate their read models even though the full action failed.
    for provider_thread in &provider_threads {
        let observed = Utc::now();
        match nylas
            .client
            .update_thread_starred(&cfg.settings, &acc.id, provider_thread, req.starred)
            .await
        {
            Ok(_) => {
                if let Some(ref archive) = nylas.archive
                    && archive
                        .patch_thread_starred(
                            &cfg.settings.application_id,
                            cfg.settings.region_str(),
                            &acc.id,
                            provider_thread,
                            observed,
                            req.starred,
                        )
                        .await
                        .is_err()
                {
                    tracing::error!("Could not mirror provider-confirmed thread star state");
                }
            }
            Err(error) => {
                result = Err(error);
                break;
            }
        }
    }
    state
        .invalidate_mail_scope(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        )
        .await;
    if let Err(error) = result {
        return nylas_error_response(error);
    }
    json_ok(
        StatusCode::OK,
        &MailStarResponse {
            starred: req.starred,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/archive",
    operation_id = "mailArchive",
    request_body = MailThreadActionRequest,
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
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
    let provider_threads =
        match resolve_action_provider_threads(&nylas, &cfg, &scope, &acc.id, &req.thread).await {
            Ok(t) => t,
            Err(e) => return nylas_error_response(e),
        };
    for provider_thread in provider_threads {
        let target = crate::mail_worker::ReplyArchiveTarget {
            thread: provider_thread,
            inbox_folder: None,
            gmail: is_gmail_account(&acc),
        };
        if let Err(error) = crate::mail_worker::archive_verified_reply(
            &nylas.client,
            &cfg.settings,
            &acc.id,
            nylas.archive.as_ref(),
            &target,
        )
        .await
        {
            return nylas_error_response(error);
        }
    }
    state
        .invalidate_mail_scope(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        )
        .await;
    json_ok(StatusCode::OK, &MailArchivedResponse { archived: true })
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/spam",
    operation_id = "mailSpam",
    request_body = MailThreadActionRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailSpam", body = MailSpammedResponse))
)]
pub async fn post_spam(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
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
    let provider_threads =
        match resolve_action_provider_threads(&nylas, &cfg, &scope, &acc.id, &req.thread).await {
            Ok(t) => t,
            Err(e) => return nylas_error_response(e),
        };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    let junk_id = match find_folder_id(&nylas, &cfg.settings, &acc.id, "junk").await {
        Ok(id) => id,
        Err(e) => return nylas_error_response(e),
    };
    for provider_thread in &provider_threads {
        if let Err(e) = nylas
            .client
            .move_thread_to_folder(&cfg.settings, &acc.id, provider_thread, &junk_id)
            .await
        {
            return nylas_error_response(e);
        }
    }
    state
        .invalidate_mail_scope(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        )
        .await;
    json_ok(StatusCode::OK, &MailSpammedResponse { spammed: true })
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/trash",
    operation_id = "mailTrash",
    request_body = MailTrashRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailTrash", body = MailTrashResponse))
)]
pub async fn post_trash(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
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
    let provider_threads =
        match resolve_action_provider_threads(&nylas, &cfg, &scope, &acc.id, &req.thread).await {
            Ok(t) => t,
            Err(e) => return nylas_error_response(e),
        };
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    let target_attr = if req.restore == Some(true) {
        "inbox"
    } else {
        "trash"
    };
    let folder_id = match find_folder_id(&nylas, &cfg.settings, &acc.id, target_attr).await {
        Ok(id) => id,
        Err(e) => return nylas_error_response(e),
    };
    for provider_thread in &provider_threads {
        if let Err(e) = nylas
            .client
            .move_thread_to_folder(&cfg.settings, &acc.id, provider_thread, &folder_id)
            .await
        {
            return nylas_error_response(e);
        }
    }
    state
        .invalidate_mail_scope(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        )
        .await;
    if req.restore == Some(true) {
        json_ok(
            StatusCode::OK,
            &MailTrashResponse::Restored { restored: true },
        )
    } else {
        json_ok(
            StatusCode::OK,
            &MailTrashResponse::Trashed { trashed: true },
        )
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/send",
    operation_id = "mailSend",
    request_body = MailSendRequest,
    params(AccountQuery),
    responses((status = 200, description = "mailSend", body = MailSentResponse))
)]
pub async fn post_send(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (nylas, cfg, session) =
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
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let req = match parse_mail_body::<MailSendRequest>(
        &headers,
        &body,
        MAX_MAIL_SEND_BYTES,
        "invalid_mail_input",
    ) {
        Ok(r) if r.is_valid() => r,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
        Err(r) => return r,
    };

    let Some(caps) = REQUEST_KEY_RE.captures(&req.request_key) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    };
    let Some(ref archive) = nylas.archive else {
        // Never switch to an untracked inline send if the durable outbox is unavailable.
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed");
    };
    let queue = match mail_send_queue(archive) {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    match queue.find_mail_send(None, Some(&req.request_key)).await {
        Ok(Some(job)) => {
            if !mail_send_belongs_to(&job, &cfg, &owner_scope, Some(&acc.id)) {
                return json_error(StatusCode::CONFLICT, "mail_send_conflict");
            }
            if job
                .payload
                .as_ref()
                .and_then(|p| p["not_admitted"].as_bool())
                == Some(true)
            {
                return json_error(StatusCode::CONFLICT, "mail_send_intent_released");
            }
            return build_mail_send_accepted(&queue, &job, &headers).await;
        }
        Ok(None) => {}
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
    }
    if let Err(err) = require_nylas_enabled(&cfg) {
        return err;
    }
    let ts_ms: i64 = caps.get(1).unwrap().as_str().parse().unwrap_or(0);
    let age = Utc::now().timestamp_millis() - ts_ms;
    if !(-60_000..55 * 60_000).contains(&age) {
        return json_error(StatusCode::CONFLICT, "mail_send_expired");
    }
    if req.subject.chars().any(|c| c.is_control()) || req.body.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
    }

    let mut seen_emails = HashSet::new();
    let mut map_recipients =
        |list: &[getrich_core::contracts::MailSendRecipient]| -> Result<Vec<Value>, Response> {
            let mut out = Vec::new();
            for r in list {
                if r.email.chars().any(|c| c.is_control())
                    || !EMAIL_ADDR_RE.is_match(&r.email)
                    || r.name
                        .as_deref()
                        .is_some_and(|n| n.chars().any(|c| c.is_control()))
                {
                    return Err(json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"));
                }
                let lower = r.email.to_lowercase();
                if seen_emails.insert(lower) {
                    let mut m = Map::new();
                    m.insert("email".to_string(), Value::String(r.email.clone()));
                    if let Some(ref name) = r.name
                        && !name.is_empty()
                    {
                        m.insert("name".to_string(), Value::String(name.clone()));
                    }
                    out.push(Value::Object(m));
                }
            }
            Ok(out)
        };

    let to_arr = match map_recipients(&req.to) {
        Ok(v) if !v.is_empty() => v,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input"),
        Err(r) => return r,
    };
    let cc_arr = match req.cc.as_deref().map(&mut map_recipients).transpose() {
        Ok(v) => v.unwrap_or_default(),
        Err(r) => return r,
    };
    let bcc_arr = match req.bcc.as_deref().map(&mut map_recipients).transpose() {
        Ok(v) => v.unwrap_or_default(),
        Err(r) => return r,
    };

    let mut payload = Map::new();
    payload.insert("to".to_string(), Value::Array(to_arr));
    payload.insert("cc".to_string(), Value::Array(cc_arr));
    payload.insert("bcc".to_string(), Value::Array(bcc_arr));
    payload.insert("subject".to_string(), Value::String(req.subject.clone()));
    let mut mail_body = req.body.clone();

    let acc_email = acc.email.as_deref().unwrap_or("");
    let sender_addr = if let Some(requested_from) = req.from_email.as_deref().map(str::trim)
        && !requested_from.is_empty()
        && !requested_from.eq_ignore_ascii_case(acc_email)
    {
        if !valid_mailbox_address(requested_from)
            || !acc
                .aliases
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .any(|alias| alias.eq_ignore_ascii_case(requested_from))
        {
            return json_error(StatusCode::CONFLICT, "mail_send_alias_unverified");
        }
        let live_aliases = match nylas.client.grant_aliases(&cfg.settings, &acc.id).await {
            Ok(aliases) => aliases,
            Err(_) => return json_error(StatusCode::BAD_GATEWAY, "mail_send_alias_lookup_failed"),
        };
        let Some(alias) = live_aliases
            .into_iter()
            .find(|alias| alias.eq_ignore_ascii_case(requested_from))
        else {
            return json_error(StatusCode::CONFLICT, "mail_send_alias_unverified");
        };
        alias
    } else {
        acc_email.to_string()
    };
    let sender_name = acc
        .sender_name
        .as_deref()
        .filter(|n| !n.is_empty() && valid_mailbox_sender_name(n))
        .unwrap_or("");
    if (!sender_name.is_empty() || (!sender_addr.is_empty() && sender_addr != acc_email))
        && !sender_addr.is_empty()
    {
        let mut from_obj = Map::new();
        from_obj.insert("email".to_string(), Value::String(sender_addr));
        if !sender_name.is_empty() {
            from_obj.insert("name".to_string(), Value::String(sender_name.to_string()));
        }
        payload.insert(
            "from".to_string(),
            Value::Array(vec![Value::Object(from_obj)]),
        );
    }

    if let Some(reply_to) = acc.reply_to.as_deref().filter(|s| valid_mailbox_address(s)) {
        payload.insert(
            "reply_to".to_string(),
            serde_json::json!([{ "email": reply_to }]),
        );
    }

    let mut attachments_out = Vec::new();
    if let Some(ref files) = req.files {
        for f in files {
            if f.filename.is_empty() || f.filename.chars().any(|c| c.is_control()) {
                return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
            }
            let ct = f
                .content_type
                .as_deref()
                .filter(|c| MIME_TYPE_RE.is_match(c))
                .unwrap_or("application/octet-stream");
            let mut m = Map::new();
            m.insert("filename".to_string(), Value::String(f.filename.clone()));
            m.insert("content".to_string(), Value::String(f.content.clone()));
            m.insert("content_type".to_string(), Value::String(ct.to_string()));
            if let Some(ref cid) = f.content_id {
                let clean = cid.trim().trim_start_matches('<').trim_end_matches('>');
                if !is_valid_content_id(clean) {
                    return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
                }
                m.insert("content_id".to_string(), Value::String(clean.to_string()));
                if is_gmail_account(&acc) {
                    m.insert(
                        "content_disposition".to_string(),
                        Value::String("inline".into()),
                    );
                }
            }
            attachments_out.push(Value::Object(m));
        }
    }

    let mut archive_target = None;
    let mut reply_source: Option<(String, String)> = None;
    if req.kind != MailSendKind::New {
        let (Some(msg_id), Some(thread_id)) = (req.message.as_deref(), req.thread.as_deref())
        else {
            return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
        };
        let (pid, pthread) =
            match resolve_message_ref(&nylas, &cfg, &scope, &acc.id, msg_id, thread_id).await {
                Ok(v) => v,
                Err(e) => return nylas_error_response(e),
            };
        let msg_res = match nylas.client.message(&cfg.settings, &acc.id, &pid).await {
            Ok(v) => v,
            Err(e) => return nylas_error_response(e),
        };
        let orig = msg_res.get("data").cloned().unwrap_or(Value::Null);
        if orig.get("id").and_then(|v| v.as_str()) != Some(pid.as_str())
            || orig.get("thread_id").and_then(|v| v.as_str()) != Some(pthread.as_str())
        {
            return json_error(StatusCode::NOT_FOUND, "provider_not_found");
        }
        if req.kind == MailSendKind::Reply {
            reply_source = Some((pthread.clone(), pid.clone()));
            if req.archive_after_send == Some(true) {
                archive_target = Some(crate::mail_worker::ReplyArchiveTarget {
                    thread: pthread,
                    inbox_folder: None,
                    gmail: is_gmail_account(&acc),
                });
            }
            let is_imap = matches!(
                acc.provider.as_deref(),
                Some("imap") | Some("icloud") | Some("yahoo")
            );
            let reply_to = if is_imap {
                orig.get("headers")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| {
                        arr.iter().find(|h| {
                            h.get("name")
                                .and_then(|n| n.as_str())
                                .is_some_and(|n| n.eq_ignore_ascii_case("message-id"))
                        })
                    })
                    .and_then(|h| h.get("value"))
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
            } else {
                Some(pid.clone())
            };
            let Some(rt) = reply_to.filter(|s| !s.is_empty() && s.len() <= 998) else {
                return json_error(StatusCode::CONFLICT, "mail_reply_unavailable");
            };
            payload.insert("reply_to_message_id".to_string(), Value::String(rt));
        }
    }

    if !attachments_out.is_empty() {
        payload.insert("attachments".to_string(), Value::Array(attachments_out));
    }

    // Tracking pixel if requested
    let mut prepared_digest: Option<String> = None;
    if req.tracking == Some(true) {
        if !cfg.tracking_available {
            return json_error(StatusCode::CONFLICT, "mail_tracking_unavailable");
        }
        let (Some(pixel_origin), Some(archive), Some(crypto)) = (
            state.config.mail_pixel_origin.as_deref(),
            nylas.archive.as_ref(),
            state.crypto.as_ref(),
        ) else {
            return json_error(StatusCode::CONFLICT, "mail_tracking_unavailable");
        };
        let token = crypto.stable_id(
            "mail-open-v1",
            &[
                &cfg.settings.application_id,
                cfg.settings.region_str(),
                &acc.id,
                &req.request_key,
            ],
        );
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&nylas.handle_secret).unwrap();
        mac.update(token.as_bytes());
        let token_b64 =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        let digest = hex::encode(Sha256::digest(token_b64.as_bytes()));
        match archive
            .prepare_receipt(
                &cfg.settings.application_id,
                cfg.settings.region_str(),
                &acc.id,
                &digest,
            )
            .await
        {
            Ok(true) => {
                mail_body.push_str(&format!(
                    r#"<img src="{}/mail-open/{}.png" width="1" height="1" alt="" />"#,
                    pixel_origin.trim_end_matches('/'),
                    token_b64
                ));
                prepared_digest = Some(digest);
            }
            _ => return json_error(StatusCode::CONFLICT, "mail_tracking_unavailable"),
        }
    }

    payload.insert("body".to_string(), Value::String(mail_body));
    let payload_val = Value::Object(payload);
    if serde_json::to_vec(&payload_val)
        .map(|b| b.len())
        .unwrap_or(usize::MAX)
        > MAX_MAIL_SEND_BYTES
    {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "mail_size_limit");
    }

    let delay_secs = i64::from(req.delay_seconds.unwrap_or(0));
    let subject_ref = mail_send_subject(&acc.id, &req.request_key);
    let source = if let Some(ref draft) = req.draft {
        let (original, original_scope) =
            match resolve_scoped_account(&state, &nylas, &cfg, &draft.mailbox).await {
                Ok(v) => v,
                Err(response) => return response,
            };
        if draft.id.is_some() && original.id != acc.id {
            return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
        }
        let Ok(local_id) = uuid::Uuid::parse_str(&draft.local_id) else {
            return json_error(StatusCode::BAD_REQUEST, "invalid_mail_input");
        };
        Some((
            original_scope,
            getrich_db::jobs::MailDraftSendSource {
                owner_scope: owner_scope.clone(),
                app_id: cfg.settings.application_id.clone(),
                region: cfg.settings.region_str().to_owned(),
                grant_ref: original.id,
                local_draft_id: local_id,
                provider_draft_id: draft.id.clone(),
                provider_revision: draft.revision.clone(),
            },
        ))
    } else {
        None
    };
    let archive_snapshot = if let Some(target) = archive_target.as_ref() {
        crate::mail_worker::capture_reply_archive(
            &nylas.client,
            &cfg.settings,
            &acc.id,
            archive,
            target,
        )
        .await
    } else {
        None
    };
    let _draft_guard = if let Some((scope, source)) = &source {
        let guard = super::mail_drafts::draft_lock(scope, &source.local_draft_id.to_string())
            .lock()
            .await;
        match queue.find_mail_send(None, Some(&req.request_key)).await {
            Ok(Some(job)) if mail_send_belongs_to(&job, &cfg, &owner_scope, Some(&acc.id)) => {
                if job
                    .payload
                    .as_ref()
                    .and_then(|p| p["not_admitted"].as_bool())
                    == Some(true)
                {
                    return json_error(StatusCode::CONFLICT, "mail_send_intent_released");
                }
                return build_mail_send_accepted(&queue, &job, &headers).await;
            }
            Ok(Some(_)) => return json_error(StatusCode::CONFLICT, "mail_send_conflict"),
            Ok(None) => {}
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
        }
        let remote: Vec<_> = source.provider_draft_id.iter().cloned().collect();
        match queue
            .mail_draft_send_states(
                &source.owner_scope,
                &source.app_id,
                &source.region,
                &source.grant_ref,
                &[source.local_draft_id],
                &remote,
            )
            .await
        {
            Ok(states) if !states.is_empty() => {
                return json_error(StatusCode::CONFLICT, "mail_draft_send_active");
            }
            Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
            Ok(_) => {}
        }
        match super::mail_drafts::draft_send_version_matches(&nylas.client, &cfg.settings, source)
            .await
        {
            Ok(true) => {}
            Ok(false) => return json_error(StatusCode::CONFLICT, "mail_draft_conflict"),
            Err(e) if matches!(e.code, "provider_not_found" | "provider_auth") => {
                return json_error(StatusCode::CONFLICT, "mail_draft_conflict");
            }
            Err(_) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "mail_draft_check_unavailable",
                );
            }
        }
        Some(guard)
    } else {
        None
    };
    if let Some((ref src_thread, ref src_msg)) = reply_source {
        let conv_store =
            getrich_db::mail_conversations::MailConversationStore::new(archive.pool().clone());
        if let Err(err) = conv_store
            .record_send_intent(
                &cfg.settings.application_id,
                cfg.settings.region_str(),
                &acc.id,
                &req.request_key,
                src_thread,
                Some(src_msg),
            )
            .await
        {
            tracing::warn!("Failed to record mail send conversation intent: {err}");
        }
    }
    let restore_inbox_target = if req.kind == MailSendKind::Reply && archive_target.is_none() {
        reply_source
            .as_ref()
            .map(|(pthread, _)| crate::mail_worker::ReplyArchiveTarget {
                thread: pthread.clone(),
                inbox_folder: None,
                gmail: is_gmail_account(&acc),
            })
    } else {
        None
    };
    let job_payload = crate::mail_worker::MailSendPayload {
        owner_scope: Some(owner_scope.clone()),
        account_id: acc.id.clone(),
        app_id: cfg.settings.application_id.clone(),
        region: cfg.settings.region_str().to_string(),
        request_key: req.request_key.clone(),
        payload: payload_val,
        prepared_digest,
        archive_target,
        archive_snapshot,
        restore_inbox_target,
        source_thread: reply_source.as_ref().map(|(t, _)| t.clone()),
        source_message: reply_source.as_ref().map(|(_, m)| m.clone()),
    };
    let payload_json = match serde_json::to_value(&job_payload) {
        Ok(v) => v,
        Err(_) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "mail_send_queue_failed");
        }
    };
    // Provider revision lookup and preparation must not consume the user's
    // undo window. Start it only when the prepared intent enters admission.
    let run_at = Utc::now() + chrono::Duration::seconds(delay_secs);
    let planned = if let Some((_, source)) = &source {
        queue
            .enqueue_mail_from_draft(
                source,
                &subject_ref,
                &req.request_key,
                run_at,
                &payload_json,
            )
            .await
    } else {
        queue
            .enqueue_with_payload(
                crate::mail_worker::MAIL_SEND_KIND,
                &subject_ref,
                &req.request_key,
                run_at,
                3,
                Some(&payload_json),
            )
            .await
            .map(Some)
    };
    let outcome = match planned {
        Ok(Some(outcome)) => outcome,
        Ok(None) => return json_error(StatusCode::CONFLICT, "mail_draft_send_active"),
        Err(getrich_db::pool::DbError::DedupeConflict) => {
            return json_error(StatusCode::CONFLICT, "mail_send_conflict");
        }
        Err(error) => {
            tracing::warn!("Unable to admit mail send: {error}");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "mail_send_queue_failed");
        }
    };
    if !mail_send_belongs_to(&outcome.job, &cfg, &owner_scope, Some(&acc.id)) {
        return json_error(StatusCode::CONFLICT, "mail_send_conflict");
    }
    if outcome
        .job
        .payload
        .as_ref()
        .and_then(|p| p["not_admitted"].as_bool())
        == Some(true)
    {
        return json_error(StatusCode::CONFLICT, "mail_send_intent_released");
    }
    if outcome.created {
        if delay_secs == 0 {
            state
                .infra
                .emit_local_signal(getrich_infra::InfraSignal::QueueDue {
                    queue: outcome.job.queue.clone(),
                });
            let _ = queue.notify_due().await;
        } else if state.infra.dispatcher.is_enabled() {
            let dispatcher = state.infra.dispatcher.clone();
            let job_ref = getrich_infra::JobRef {
                job_id: outcome.job.id,
                workspace_id: outcome.job.workspace_id,
                queue: outcome.job.queue.clone(),
                job_type: outcome.job.kind.clone(),
                run_at_ms: outcome.job.run_at.timestamp_millis(),
                version: 1,
            };
            tokio::spawn(async move {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(150),
                    dispatcher.dispatch(&job_ref, getrich_infra::QueuePriority::High),
                )
                .await;
            });
        }
    }
    build_mail_send_accepted(&queue, &outcome.job, &headers).await
}

fn mail_send_subject(grant: &str, intent: &str) -> String {
    format!("nylas/{grant}/{intent}")
        .chars()
        .take(180)
        .collect()
}

pub(super) fn mail_send_queue(
    archive: &getrich_db::mail_archive::MailArchiveStore,
) -> Result<getrich_db::jobs::BackgroundJobQueue, Response> {
    getrich_db::jobs::BackgroundJobQueue::new(
        archive.pool().clone(),
        getrich_db::jobs::SYSTEM_WORKSPACE_ID,
        crate::mail_worker::MAIL_SEND_QUEUE,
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
    cfg: &LoadedNylasConfig,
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
        && p["app_id"].as_str() == Some(cfg.settings.application_id.as_str())
        && p["region"].as_str() == Some(cfg.settings.region_str())
        && p["account_id"].as_str().is_some_and(|grant| {
            account_hint.is_none_or(|hint| hint == grant)
                && cfg.accounts.iter().any(|account| account.id == grant)
        })
}

fn initial_undo_until(
    job: &getrich_db::jobs::BackgroundJob,
    headers: &HeaderMap,
) -> Option<String> {
    // Previous desktop bundles reject unknown response fields.
    let supported = headers
        .get("x-getrich-mail-send-protocol")
        .is_some_and(|value| value == "2" || value == "3");
    (supported && job.status == "pending" && job.attempts == 0 && job.run_at > Utc::now())
        .then(|| job.run_at.to_rfc3339())
}

async fn build_mail_send_accepted(
    queue: &getrich_db::jobs::BackgroundJobQueue,
    job: &getrich_db::jobs::BackgroundJob,
    headers: &HeaderMap,
) -> Response {
    let state = effective_send_state(&job.status, job.lease_until, job.mail_submission_started);
    let error_code = if matches!(job.status.as_str(), "succeeded" | "blocked" | "failed") {
        queue.latest_error_code(job.id).await.ok().flatten()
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
        },
    )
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
    path = "/api/integrations/nylas/mail/send-history",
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
    let (nylas, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(response) => return response,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Some(account) = cfg.accounts.iter().find(|acc| {
        account_opaque_id(
            state.crypto.as_ref(),
            &nylas,
            &cfg.settings.application_id,
            &acc.id,
        ) == q.account
    }) else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let queue = match mail_send_queue(archive) {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    let (rows, truncated) = match queue
        .list_mail_send_history(
            &owner_scope,
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &account.id,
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
            state: effective_send_state(&row.status, row.lease_until, row.mail_submission_started),
            submitted_at: row.created_at.to_rfc3339(),
            updated_at: row.updated_at.to_rfc3339(),
            error_code: row.error_code.filter(|code| {
                matches!(
                    code.as_str(),
                    "provider_limit"
                        | "provider_auth"
                        | "provider_not_found"
                        | "mail_not_connected"
                        | "mail_draft_conflict"
                        | "integration_disabled"
                        | "send_unconfirmed"
                        | "mail_sent_archive_failed"
                        | "mail_sent_archive_pending"
                )
            }),
            undo_until: (row.status == "pending" && row.attempts == 0 && row.run_at > Utc::now())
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
    path = "/api/integrations/nylas/mail/send/{jobId}",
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
    if state.sessions.as_ref().is_none_or(|s| !s.is_configured()) {
        return json_error(StatusCode::UNAUTHORIZED, "login_required");
    }
    let (nylas, cfg, session) =
        match guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let owner_scope = match mail_send_owner_scope(&state, session.as_ref()) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let id = uuid::Uuid::parse_str(&job_id).ok();
    let intent = REQUEST_KEY_RE.is_match(&job_id).then_some(job_id.as_str());
    if id.is_none() && intent.is_none() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let queue = match mail_send_queue(archive) {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    let job = match queue.find_mail_send(id, intent).await {
        Ok(Some(job)) if mail_send_belongs_to(&job, &cfg, &owner_scope, None) => job,
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
    };
    let send_state =
        effective_send_state(&job.status, job.lease_until, job.mail_submission_started);
    let error_code = if matches!(
        send_state,
        getrich_core::contracts::MailSendState::Sent
            | getrich_core::contracts::MailSendState::Failed
            | getrich_core::contracts::MailSendState::Unconfirmed
    ) {
        match queue.latest_error_code(job.id).await {
            Ok(code) => code,
            Err(_) if send_state == getrich_core::contracts::MailSendState::Sent => {
                return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed");
            }
            Err(_) => None,
        }
    } else {
        None
    };
    let include_thread_id = headers
        .get("x-getrich-mail-send-protocol")
        .is_some_and(|value| value == "3");
    let mut local_thread_id = None;
    let message_id = if send_state == getrich_core::contracts::MailSendState::Sent {
        let payload = job.payload.as_ref();
        let app_id = payload
            .and_then(|p| p.get("app_id"))
            .and_then(Value::as_str);
        let account_id = payload
            .and_then(|p| p.get("account_id"))
            .and_then(Value::as_str);
        let provider_msg = payload
            .and_then(|p| p.get("provider_message_id"))
            .and_then(Value::as_str);
        let provider_thread = payload
            .and_then(|p| p.get("provider_thread_id"))
            .and_then(Value::as_str);
        match (app_id, account_id, provider_msg, provider_thread) {
            (Some(app_id), Some(account_id), Some(msg_id), Some(thread_id))
                if !msg_id.is_empty() && !thread_id.is_empty() =>
            {
                let local = archive
                    .find_local_message_id(
                        app_id,
                        cfg.settings.region_str(),
                        account_id,
                        thread_id,
                        msg_id,
                    )
                    .await;
                match local {
                    Ok(Some(id)) => {
                        if include_thread_id {
                            let store = getrich_db::mail_conversations::MailConversationStore::new(
                                archive.pool().clone(),
                            );
                            local_thread_id = store
                                .resolve_target(
                                    app_id,
                                    cfg.settings.region_str(),
                                    account_id,
                                    thread_id,
                                )
                                .await
                                .ok()
                                .flatten()
                                .filter(|target| {
                                    target.provider_thread_id.as_deref() == Some(thread_id)
                                })
                                .and_then(|target| target.conversation_id.or(target.thread_id))
                                .map(|id| id.to_string());
                        }
                        Some(archived_message_ref(id))
                    }
                    Ok(None) => {
                        let scope = nylas.opaque_handle(&["scope", app_id, account_id]);
                        Some(nylas.opaque_handle(&["message", &scope, thread_id, msg_id]))
                    }
                    Err(error) => {
                        // A failed reader lookup must not turn an accepted send
                        // into an apparent failure or permit another submission.
                        tracing::warn!(error = %error, "Could not resolve accepted mail archive reference");
                        None
                    }
                }
            }
            _ => None,
        }
    } else {
        None
    };
    json_ok(
        StatusCode::OK,
        &getrich_core::contracts::MailSendStatusResponse {
            job_id: job.id.to_string(),
            state: send_state,
            error_code,
            undo_until: initial_undo_until(&job, &headers),
            message_id,
            thread_id: local_thread_id,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/send/{jobId}/cancel",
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
    let (nylas, cfg, session) =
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
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let queue = match mail_send_queue(archive) {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    match queue.find_mail_send(Some(id), None).await {
        Ok(Some(job)) if mail_send_belongs_to(&job, &cfg, &owner_scope, None) => {}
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
    path = "/api/integrations/nylas/mail/send/{jobId}/release",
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
    let (nylas, cfg, session) =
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
        account_opaque_id(
            state.crypto.as_ref(),
            &nylas,
            &cfg.settings.application_id,
            &account.id,
        ) == input.account
    }) else {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    };
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed");
    };
    let queue = match mail_send_queue(archive) {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    let scope = serde_json::json!({
        "owner_scope": owner_scope,
        "account_id": account.id,
        "app_id": cfg.settings.application_id,
        "region": cfg.settings.region_str(),
        "request_key": intent,
    });
    let job = match queue
        .release_unadmitted_mail_send(&mail_send_subject(&account.id, &intent), &intent, &scope)
        .await
    {
        Ok(job) => job,
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed"),
    };
    if !mail_send_belongs_to(&job, &cfg, &owner_scope, Some(&account.id)) {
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
    path = "/api/integrations/nylas/mail/sender-name",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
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
    let Some(ref pg) = cfg.pg_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    match pg.set_sender_name(&acc.id, trimmed).await {
        Ok(Some(saved)) => json_ok(
            StatusCode::OK,
            &MailSenderNameResponse { sender_name: saved },
        ),
        Ok(None) => json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/signature",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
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
    let Some(ref pg) = cfg.pg_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    match pg.set_mailbox_signature(&acc.id, &req.signature_html).await {
        Ok(Some(saved)) => json_ok(
            StatusCode::OK,
            &MailSignatureResponse {
                signature_html: saved,
            },
        ),
        Ok(None) => json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/sender-defaults",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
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
    let Some(ref pg) = cfg.pg_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };
    match pg
        .patch_mailbox_sender_profile(
            &acc.id,
            reply_to,
            req.aliases.as_deref(),
            req.default_new_signature,
            req.default_reply_signature,
            sender_name,
        )
        .await
    {
        Ok(Some(saved)) => json_ok(
            StatusCode::OK,
            &MailSenderDefaults {
                sender_name: sender_name.map(|_| saved.sender_name),
                reply_to: saved.reply_to,
                aliases: saved.aliases,
                default_new_signature: saved.default_new_signature,
                default_reply_signature: saved.default_reply_signature,
            },
        ),
        Ok(None) => json_error(StatusCode::CONFLICT, "mail_not_connected"),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/disconnect",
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
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let req = match parse_mail_body::<MailDisconnectRequest>(
        &headers,
        &body,
        MAX_BODY_BYTES,
        "mail_confirmation_mismatch",
    ) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let expected_email = acc.email.as_deref().unwrap_or("");
    if expected_email.is_empty()
        || !req
            .confirm_email
            .trim()
            .eq_ignore_ascii_case(expected_email)
    {
        return json_error(StatusCode::BAD_REQUEST, "mail_confirmation_mismatch");
    }
    let Some(ref pg) = cfg.pg_store else {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    };

    let mut tx = match pg.pool().await.begin().await {
        Ok(t) => t,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    let locked = match pg.lock_disconnect(&mut tx, &acc.id, expected_email).await {
        Ok(Some(already_disconnected)) => already_disconnected,
        Ok(None) => {
            let _ = tx.rollback().await;
            return json_error(StatusCode::CONFLICT, "mail_not_connected");
        }
        Err(_) => {
            let _ = tx.rollback().await;
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
        }
    };
    if !locked {
        if let Err(e) = nylas.client.revoke_grant(&cfg.settings, &acc.id).await {
            let _ = tx.rollback().await;
            return nylas_error_response(e);
        }
        match pg.finish_disconnect(&mut tx, &acc.id, expected_email).await {
            Ok(true) => {}
            _ => {
                let _ = tx.rollback().await;
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
            }
        }
    }
    if tx.commit().await.is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
    }
    nylas.picture_cache.invalidate_account("nylas", &acc.id);
    nylas.client.invalidate_folder_cache(
        &cfg.settings.application_id,
        cfg.settings.region_str(),
        &acc.id,
    );
    state
        .invalidate_mail_scope(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
        )
        .await;
    json_ok(
        StatusCode::OK,
        &MailDisconnectedResponse { disconnected: true },
    )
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
    path = "/api/integrations/nylas/mail/desktop-sync",
    operation_id = "mailDesktopSync",
    params(DesktopMailSyncQuery),
    responses((status = 200, description = "mailDesktopSync", body = DesktopMailSyncResponse))
)]
pub async fn get_desktop_sync(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<DesktopMailSyncQuery>,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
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
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = nylas.archive else {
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
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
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

        let (inline_ids, attachments, files) =
            project_attachments(&row, true, |id| archived_attachment_ref(&message_id, id));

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
