use std::sync::Arc;
use uuid::Uuid;

use getrich_core::contracts::{
    MailAliasesResponse, MailArchivedResponse, MailSendRequest, MailSpammedResponse,
    MailStarResponse, MailTrashResponse, MailUnreadResponse, Mailbox,
};
use getrich_core::crypto::CredentialCrypto;
use getrich_core::validation::is_thread_id;
use getrich_db::gmail::StoredGmailAccount;
use getrich_db::jobs::{BackgroundJobQueue, JobTime, SYSTEM_WORKSPACE_ID};
use getrich_integrations::gmail::types::{GmailError, GmailErrorKind, GmailSettings};
use getrich_integrations::gmail::{
    OutboundAttachment, OutboundMimeSpec, RequestPriority, build_outbound_mime, decode_base64url,
};

use crate::gmail_send::GmailSendJobPayload;
use crate::integration_settings::SavedGmailSettings;
use crate::state::AppState;

pub fn scopes_allow_send(scopes: &[String]) -> bool {
    scopes.iter().any(|s| {
        matches!(
            s.as_str(),
            "https://www.googleapis.com/auth/gmail.send"
                | "https://www.googleapis.com/auth/gmail.modify"
                | "https://www.googleapis.com/auth/gmail.compose"
                | "https://mail.google.com/"
        )
    })
}

pub fn gmail_account_opaque_id(crypto: Option<&CredentialCrypto>, grant_id: &str) -> String {
    if let Some(c) = crypto {
        c.stable_id("mail-account", &["gmail", grant_id])
    } else {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(format!("gmail:{grant_id}").as_bytes()))
    }
}

pub fn to_contract_mailbox(
    crypto: Option<&CredentialCrypto>,
    acct: StoredGmailAccount,
    can_write: bool,
    can_manage: bool,
    tracking_available: bool,
) -> Mailbox {
    let id = gmail_account_opaque_id(crypto, &acct.grant_id);
    Mailbox {
        id,
        email: acct.email,
        provider: "google".to_string(),
        can_write: Some(can_write && acct.auth_status == "active"),
        can_disconnect: Some(can_manage),
        can_set_sender_name: Some(can_manage),
        sender_name: Some(acct.sender_name),
        signature_html: Some(acct.signature_html),
        can_set_signature: Some(can_manage),
        reply_to: Some(acct.reply_to),
        aliases: Some(acct.aliases),
        default_new_signature: Some(acct.default_new_signature),
        default_reply_signature: Some(acct.default_reply_signature),
        can_set_sender_defaults: Some(can_manage),
        can_track: Some(tracking_available && can_write && acct.auth_status == "active"),
        auth_status: Some(acct.auth_status),
        reauth_reason: acct.reauth_reason,
    }
}

pub async fn resolve_gmail_account_by_opaque_id(
    state: &AppState,
    opaque_id: &str,
) -> Result<Option<(StoredGmailAccount, Uuid, Uuid)>, &'static str> {
    let Some(ref store) = state.gmail_store else {
        return Err("database_unavailable");
    };
    let accounts = store
        .list_accounts()
        .await
        .map_err(|_| "database_unavailable")?;
    for acct in accounts {
        let id = gmail_account_opaque_id(state.crypto.as_ref(), &acct.grant_id);
        if id == opaque_id {
            let scope = store
                .resolve_account_scope(&acct.grant_id)
                .await
                .map_err(|_| "database_unavailable")?;
            if let Some((ws, account_uuid, _, _)) = scope {
                return Ok(Some((acct, ws, account_uuid)));
            }
        }
    }
    Ok(None)
}

pub fn load_gmail_settings(
    state: &AppState,
) -> Result<(SavedGmailSettings, GmailSettings), &'static str> {
    let Some(admin) = state.integrations.as_ref() else {
        return Err("missing_configuration");
    };
    let saved = admin
        .gmail
        .borrow()
        .clone()
        .ok_or("missing_configuration")?;
    if !saved.enabled {
        return Err("integration_disabled");
    }
    let settings = saved.settings(admin.gmail_origin_override.clone());
    Ok((saved, settings))
}

pub async fn access_token_for_account(
    state: &AppState,
    settings: &GmailSettings,
    ws: Uuid,
    account_uuid: Uuid,
) -> Result<String, GmailError> {
    let store = state
        .gmail_store
        .as_ref()
        .expect("gmail_store checked before token lookup");
    state
        .gmail_token_manager
        .get_valid_access_token(
            store,
            &state.gmail_client,
            settings,
            ws,
            account_uuid,
            false,
        )
        .await
}

/// Execute only a read or an explicitly 401-rejected, replay-safe mutation.
/// This helper must never wrap messages.send/drafts.send or a create request.
async fn retry_definite_unauthorized<T, F, Fut, R, Rf>(
    token: String,
    mut request: F,
    refresh: R,
) -> Result<T, GmailError>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<T, GmailError>> + Send,
    R: FnOnce() -> Rf,
    Rf: std::future::Future<Output = Result<String, GmailError>> + Send,
{
    match request(token).await {
        Err(error) if error.status == Some(401) && !error.uncertain_submission => {
            request(refresh().await?).await
        }
        result => result,
    }
}

async fn checked_request_generation(
    state: &AppState,
    settings: &GmailSettings,
    ws: Uuid,
    account_uuid: Uuid,
    grant: &str,
    expected: Option<i32>,
) -> Result<i32, GmailError> {
    let (_, current) = load_gmail_settings(state).map_err(mutation_error)?;
    if current.client_id != settings.client_id || current.client_secret != settings.client_secret {
        return Err(mutation_error("mail_mutation_identity_changed"));
    }
    let identity = state
        .gmail_store
        .as_ref()
        .ok_or_else(|| mutation_error("storage_error"))?
        .resolve_account_identity(grant)
        .await
        .map_err(|_| mutation_error("storage_error"))?
        .ok_or_else(|| mutation_error("mail_not_connected"))?;
    if identity.0 != ws
        || identity.1 != account_uuid
        || expected.is_some_and(|generation| identity.5 != generation)
    {
        return Err(mutation_error("mail_mutation_identity_changed"));
    }
    if identity.3 != "active" {
        return Err(GmailError::new(
            GmailErrorKind::AuthRevoked,
            "mail_reauth_required",
            "Gmail mailbox needs reauthorization",
        ));
    }
    Ok(identity.5)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn authorized_request<T, F, Fut>(
    state: &AppState,
    settings: &GmailSettings,
    ws: Uuid,
    account_uuid: Uuid,
    grant: &str,
    expected: Option<i32>,
    mut request: F,
) -> Result<T, GmailError>
where
    F: FnMut(String) -> Fut + Send,
    Fut: std::future::Future<Output = Result<T, GmailError>> + Send,
    T: Send,
{
    let generation =
        checked_request_generation(state, settings, ws, account_uuid, grant, expected).await?;
    let store = state
        .gmail_store
        .as_ref()
        .ok_or_else(|| mutation_error("storage_error"))?;
    let manager = &state.gmail_token_manager;
    let client = &state.gmail_client;
    let credentials = manager
        .get_valid_credentials(store, client, settings, ws, account_uuid, false)
        .await?;
    if credentials.auth_generation != generation {
        return Err(mutation_error("mail_mutation_identity_changed"));
    }
    checked_request_generation(state, settings, ws, account_uuid, grant, Some(generation)).await?;
    let result = retry_definite_unauthorized(
        credentials.tokens.access_token.clone(),
        &mut request,
        || async {
            checked_request_generation(state, settings, ws, account_uuid, grant, Some(generation))
                .await?;
            let refreshed = manager
                .refresh_after_unauthorized(store, client, settings, &credentials)
                .await?;
            if refreshed.auth_generation != generation {
                return Err(mutation_error("mail_mutation_identity_changed"));
            }
            checked_request_generation(state, settings, ws, account_uuid, grant, Some(generation))
                .await?;
            Ok(refreshed.tokens.access_token)
        },
    )
    .await?;
    checked_request_generation(state, settings, ws, account_uuid, grant, Some(generation)).await?;
    Ok(result)
}

/// Shared authenticated Gmail reads: single-flight refresh on the exact 401
/// credential snapshot, no result from a superseded mailbox authorization.
pub async fn authenticated_read<T, F, Fut>(
    state: &AppState,
    settings: &GmailSettings,
    ws: Uuid,
    account_uuid: Uuid,
    grant: &str,
    request: F,
) -> Result<T, GmailError>
where
    F: FnMut(String) -> Fut + Send,
    Fut: std::future::Future<Output = Result<T, GmailError>> + Send,
    T: Send,
{
    authorized_request(state, settings, ws, account_uuid, grant, None, request).await
}

pub async fn fetch_gmail_aliases(
    state: &AppState,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
) -> Result<MailAliasesResponse, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(|code| {
        GmailError::new(
            getrich_integrations::gmail::types::GmailErrorKind::AuthRevoked,
            code,
            "Gmail integration not available",
        )
    })?;
    let settings = &settings;
    let res = authenticated_read(
        state,
        settings,
        ws,
        account_uuid,
        &account.grant_id,
        |token| async move {
            state
                .gmail_client
                .list_send_as(
                    settings,
                    &account.grant_id,
                    &token,
                    RequestPriority::Interactive,
                )
                .await
        },
    )
    .await?;
    let mut send_as_profiles = Vec::new();
    let mut provider_sender_name = None;
    let mut aliases = Vec::new();
    for sa in res.send_as {
        let is_primary =
            sa.is_primary == Some(true) || sa.send_as_email.eq_ignore_ascii_case(&account.email);
        let is_accepted = sa
            .verification_status
            .as_deref()
            .is_some_and(|s| s.eq_ignore_ascii_case("accepted"));
        if !is_primary && !is_accepted {
            continue;
        }
        let display_name = sa.display_name.filter(|name| !name.trim().is_empty());
        let reply_to = sa.reply_to_address.filter(|addr| !addr.trim().is_empty());
        let signature = sa.signature.filter(|sig| !sig.trim().is_empty());
        if is_primary && provider_sender_name.is_none() {
            provider_sender_name = display_name.clone();
        }
        if !is_primary {
            aliases.push(sa.send_as_email.clone());
        }
        send_as_profiles.push(getrich_core::contracts::MailSendAsProfile {
            email: sa.send_as_email,
            display_name,
            reply_to,
            signature,
            is_primary,
            is_default: sa.is_default == Some(true),
        });
    }
    Ok(MailAliasesResponse {
        aliases,
        provider_sender_name,
        send_as_profiles,
    })
}

/// An explicitly selected alias owns its own identity headers. An omitted
/// Reply-To means the alias itself, never the primary mailbox's override.
pub(crate) fn sender_identity_headers(
    alias: Option<&getrich_core::contracts::MailSendAsProfile>,
    primary_name: &str,
    primary_reply_to: &str,
) -> (Option<String>, Option<String>) {
    let clean = |value: &str| (!value.trim().is_empty()).then(|| value.to_owned());
    match alias {
        Some(profile) => (
            profile.display_name.as_deref().and_then(clean),
            profile.reply_to.as_deref().and_then(clean),
        ),
        None => (clean(primary_name), clean(primary_reply_to)),
    }
}

#[test]
fn alias_without_reply_to_does_not_inherit_primary_headers() {
    let alias = getrich_core::contracts::MailSendAsProfile {
        email: "alias@example.test".into(),
        display_name: None,
        reply_to: None,
        signature: None,
        is_primary: false,
        is_default: false,
    };
    assert_eq!(
        sender_identity_headers(Some(&alias), "Primary", "primary@example.test"),
        (None, None)
    );
    assert_eq!(
        sender_identity_headers(None, "Primary", "primary@example.test"),
        (Some("Primary".into()), Some("primary@example.test".into()))
    );
}

pub async fn fetch_raw_eml(
    state: &AppState,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
    external_message_id: &str,
) -> Result<Vec<u8>, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(|code| {
        GmailError::new(
            getrich_integrations::gmail::types::GmailErrorKind::AuthRevoked,
            code,
            "Gmail integration not available",
        )
    })?;
    let settings = &settings;
    let msg = authenticated_read(
        state,
        settings,
        ws,
        account_uuid,
        &account.grant_id,
        |token| async move {
            state
                .gmail_client
                .get_message(
                    settings,
                    &account.grant_id,
                    &token,
                    external_message_id,
                    "raw",
                    RequestPriority::Interactive,
                )
                .await
        },
    )
    .await?;
    let raw_b64 = msg.raw.ok_or_else(|| {
        GmailError::new(
            getrich_integrations::gmail::types::GmailErrorKind::InvalidResponse,
            "raw_mime_unavailable",
            "Gmail raw MIME missing",
        )
    })?;
    decode_base64url(&raw_b64).ok_or_else(|| {
        GmailError::new(
            getrich_integrations::gmail::types::GmailErrorKind::InvalidResponse,
            "raw_mime_unavailable",
            "Invalid base64url raw MIME",
        )
    })
}

pub async fn fetch_attachment_bytes(
    state: &AppState,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
    auth_generation: i64,
    external_message_id: &str,
    attachment_id: &str,
) -> Result<Vec<u8>, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(|code| {
        GmailError::new(
            getrich_integrations::gmail::types::GmailErrorKind::AuthRevoked,
            code,
            "Gmail integration not available",
        )
    })?;
    let settings = &settings;
    let generation = i32::try_from(auth_generation)
        .map_err(|_| mutation_error("mail_mutation_identity_changed"))?;
    authorized_request(
        state,
        settings,
        ws,
        account_uuid,
        &account.grant_id,
        Some(generation),
        |token| async move {
            let stable =
                getrich_integrations::gmail::mime::is_stable_message_part_ref(attachment_id);
            let is_synthetic_id = stable
                || attachment_id.starts_with("part-")
                || attachment_id.starts_with("embedded-");
            if !is_synthetic_id {
                match state
                    .gmail_client
                    .get_attachment(
                        settings,
                        &account.grant_id,
                        &token,
                        external_message_id,
                        attachment_id,
                        RequestPriority::Interactive,
                    )
                    .await
                {
                    Ok(att) => {
                        return att
                            .data
                            .as_deref()
                            .and_then(decode_base64url)
                            .ok_or_else(|| {
                                GmailError::new(
                                getrich_integrations::gmail::types::GmailErrorKind::InvalidResponse,
                                "invalid_response",
                                "Gmail attachment response did not contain valid data",
                            )
                            });
                    }
                    Err(err)
                        if err.kind
                            == getrich_integrations::gmail::types::GmailErrorKind::NotFound => {}
                    Err(err) => return Err(err),
                }
            }

            // A stable part ref needs a current retrieval token on a cold miss.
            // If that token itself rotates before GET, recover once by the same
            // immutable part ID; never substitute a name, MIME or ordinal match.
            for attempt in 0..=usize::from(stable) {
                let observed = if stable {
                    None
                } else {
                    mutation_plan_started_at(state).await.ok()
                };
                let msg = state
                    .gmail_client
                    .get_message(
                        settings,
                        &account.grant_id,
                        &token,
                        external_message_id,
                        "full",
                        RequestPriority::Interactive,
                    )
                    .await?;
                let source = if msg.id == external_message_id {
                    msg.payload.as_ref().and_then(|payload| {
                        getrich_integrations::gmail::resolve_attachment_source(
                            payload,
                            attachment_id,
                        )
                    })
                } else {
                    None
                };
                let provider_id = match source {
                    Some(getrich_integrations::gmail::AttachmentSource::Inline(bytes)) => {
                        return Ok(bytes);
                    }
                    Some(getrich_integrations::gmail::AttachmentSource::Provider(id)) => {
                        if !is_synthetic_id && id == attachment_id {
                            refresh_legacy_attachment_metadata(
                                state,
                                settings,
                                account,
                                ws,
                                account_uuid,
                                generation,
                                external_message_id,
                                observed,
                                &msg,
                            )
                            .await;
                            // Already attempted direct get_attachment for this exact ID and received 404.
                            return Err(GmailError::new(
                                getrich_integrations::gmail::types::GmailErrorKind::NotFound,
                                "provider_not_found",
                                "Attachment not present as downloadable data in this message",
                            ));
                        }
                        id
                    }
                    _ => {
                        if !stable {
                            refresh_legacy_attachment_metadata(
                                state,
                                settings,
                                account,
                                ws,
                                account_uuid,
                                generation,
                                external_message_id,
                                observed,
                                &msg,
                            )
                            .await;
                        }
                        return Err(GmailError::new(
                            getrich_integrations::gmail::types::GmailErrorKind::NotFound,
                            "provider_not_found",
                            "Attachment not present as downloadable data in this message",
                        ));
                    }
                };
                let att = match state
                    .gmail_client
                    .get_attachment(
                        settings,
                        &account.grant_id,
                        &token,
                        external_message_id,
                        &provider_id,
                        RequestPriority::Interactive,
                    )
                    .await
                {
                    Ok(att) => att,
                    Err(err)
                        if stable
                            && attempt == 0
                            && err.kind
                                == getrich_integrations::gmail::types::GmailErrorKind::NotFound =>
                    {
                        continue;
                    }
                    Err(err) => return Err(err),
                };
                let data = att.data.ok_or_else(|| {
                    GmailError::new(
                        getrich_integrations::gmail::types::GmailErrorKind::NotFound,
                        "provider_not_found",
                        "Attachment data missing",
                    )
                })?;
                return decode_base64url(&data).ok_or_else(|| {
                    GmailError::new(
                        getrich_integrations::gmail::types::GmailErrorKind::InvalidResponse,
                        "invalid_response",
                        "Invalid attachment base64url",
                    )
                });
            }
            unreachable!("bounded attachment read loop always returns on last attempt")
        },
    )
    .await
}

// A rotating legacy retrieval token cannot identify an old part safely. Repair
// the exact message's archive metadata, then let the reader expose fresh handles.
#[allow(clippy::too_many_arguments)]
async fn refresh_legacy_attachment_metadata(
    state: &AppState,
    settings: &GmailSettings,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
    generation: i32,
    message_id: &str,
    observed: Option<chrono::DateTime<chrono::Utc>>,
    msg: &getrich_integrations::gmail::types::MessageResource,
) {
    let (Some(observed), Some(history), Some(store)) =
        (observed, msg.history_id, state.gmail_store.as_ref())
    else {
        return;
    };
    if msg.id != message_id
        || msg.payload.is_none()
        || msg.label_ids.iter().any(|label| label == "DRAFT")
    {
        return;
    }
    let parsed = getrich_integrations::gmail::parse_gmail_message(msg);
    if parsed.attachments.is_empty() {
        return;
    }
    let parts = serde_json::Value::Array(
        parsed
            .attachments
            .iter()
            .map(|a| {
                serde_json::json!({
                    "id": a.stable_part_ref,
                    "filename": a.filename,
                    "content_type": a.mime_type,
                    "size": a.size,
                    "is_inline": a.is_inline,
                    "content_id": a.content_id,
                    "content_disposition": a.content_disposition,
                })
            })
            .collect(),
    );
    let changed = sqlx::query_scalar::<_, bool>(
        "SELECT facai.gmail_refresh_message_attachment_parts_guarded($1,$2,$3,$4,$5,$6,$7,$8::text::numeric,$9)"
    ).bind(ws).bind(account_uuid).bind(generation).bind(&settings.client_id)
      .bind(&account.grant_id).bind(message_id).bind(observed).bind(history.to_string())
      .bind(parts).fetch_one(store.pool()).await;
    if matches!(changed, Ok(true)) {
        crate::state::invalidate_mail_scope_durable(
            &state.infra,
            store.pool(),
            &settings.client_id,
            "google",
            &account.grant_id,
        )
        .await;
    }
}

#[derive(Debug, Clone)]
struct ActionMessageTarget {
    external_message_id: String,
    folder: String,
    unread: bool,
    starred: bool,
    label_ids: Vec<String>,
}

impl ActionMessageTarget {
    fn is_draft(&self) -> bool {
        self.folder.eq_ignore_ascii_case("draft") || self.label_ids.iter().any(|l| l == "DRAFT")
    }

    fn is_sent(&self) -> bool {
        self.label_ids.iter().any(|l| l == "SENT")
    }

    fn has_label(&self, label: &str) -> bool {
        self.label_ids.iter().any(|l| l == label)
    }

    fn in_inbox(&self) -> bool {
        self.has_label("INBOX") || self.folder.eq_ignore_ascii_case("inbox")
    }

    fn in_trash(&self) -> bool {
        self.has_label("TRASH") || self.folder.eq_ignore_ascii_case("trash")
    }

    fn in_spam(&self) -> bool {
        self.has_label("SPAM") || self.folder.eq_ignore_ascii_case("spam")
    }
}

async fn resolve_action_messages(
    state: &AppState,
    account: &StoredGmailAccount,
    settings: &GmailSettings,
    ws: Uuid,
    account_uuid: Uuid,
    generation: i32,
    thread_ref: &str,
) -> Result<Vec<ActionMessageTarget>, GmailError> {
    let Some(ref mail) = state.mail else {
        return Err(GmailError::new(
            GmailErrorKind::Unavailable,
            "mail_archive_unavailable",
            "Mail runtime unavailable",
        ));
    };

    let members = if is_thread_id(thread_ref) && uuid::Uuid::parse_str(thread_ref).is_ok() {
        let Some(ref archive) = mail.archive else {
            return Err(GmailError::new(
                GmailErrorKind::Unavailable,
                "mail_archive_unavailable",
                "Mail archive unavailable",
            ));
        };
        let rows = archive
            .resolve_gmail_action_threads(
                &settings.client_id,
                "google",
                &account.grant_id,
                thread_ref,
                true,
            )
            .await
            .map_err(|_| {
                GmailError::new(
                    GmailErrorKind::Unavailable,
                    "storage_error",
                    "Failed resolving mail thread",
                )
            })?;
        if rows.is_empty() {
            return Err(GmailError::new(
                GmailErrorKind::NotFound,
                "provider_not_found",
                "Thread not found in account scope",
            ));
        }
        rows
    } else {
        let scope = mail.opaque_handle(&["scope", &settings.client_id, &account.grant_id]);
        let now_ms = chrono::Utc::now().timestamp_millis();
        let Some(crate::state::HandleEntry::Thread {
            scope: h_scope,
            provider_id,
            ..
        }) = mail.handles.get(thread_ref, now_ms)
        else {
            return Err(GmailError::new(
                GmailErrorKind::NotFound,
                "mail_cursor_expired",
                "Thread handle expired or invalid",
            ));
        };
        if h_scope != scope {
            return Err(GmailError::new(
                GmailErrorKind::NotFound,
                "provider_not_found",
                "Thread handle out of account scope",
            ));
        }
        if let Some(ref archive) = mail.archive {
            let rows = archive
                .resolve_gmail_action_threads(
                    &settings.client_id,
                    "google",
                    &account.grant_id,
                    &provider_id,
                    false,
                )
                .await
                .map_err(|_| {
                    GmailError::new(
                        GmailErrorKind::Unavailable,
                        "storage_error",
                        "Failed resolving mail thread",
                    )
                })?;
            if rows.is_empty() {
                return fetch_live_thread_targets(
                    state,
                    account,
                    settings,
                    ws,
                    account_uuid,
                    generation,
                    &provider_id,
                )
                .await;
            }
            rows
        } else {
            return fetch_live_thread_targets(
                state,
                account,
                settings,
                ws,
                account_uuid,
                generation,
                &provider_id,
            )
            .await;
        }
    };

    let mut out = Vec::new();
    let mut missing_ext_threads: Vec<String> = Vec::new();
    for m in members {
        if let Some(ext_mid) = m.external_message_id {
            out.push(ActionMessageTarget {
                external_message_id: ext_mid,
                folder: m.folder.unwrap_or_else(|| "archive".to_string()),
                unread: m.unread,
                starred: m.starred,
                label_ids: m.label_ids,
            });
        } else if !missing_ext_threads.contains(&m.external_thread_id) {
            missing_ext_threads.push(m.external_thread_id);
        }
    }
    for ext_tid in missing_ext_threads {
        let mut live = fetch_live_thread_targets(
            state,
            account,
            settings,
            ws,
            account_uuid,
            generation,
            &ext_tid,
        )
        .await?;
        for item in live.drain(..) {
            if !out
                .iter()
                .any(|existing| existing.external_message_id == item.external_message_id)
            {
                out.push(item);
            }
        }
    }
    if out.is_empty() {
        return Err(GmailError::new(
            GmailErrorKind::NotFound,
            "provider_not_found",
            "No actionable messages found in thread",
        ));
    }
    Ok(out)
}

async fn fetch_live_thread_targets(
    state: &AppState,
    account: &StoredGmailAccount,
    settings: &GmailSettings,
    ws: Uuid,
    account_uuid: Uuid,
    generation: i32,
    external_thread_id: &str,
) -> Result<Vec<ActionMessageTarget>, GmailError> {
    let thread = authorized_request(
        state,
        settings,
        ws,
        account_uuid,
        &account.grant_id,
        Some(generation),
        |token| async move {
            state
                .gmail_client
                .get_thread(
                    settings,
                    &account.grant_id,
                    &token,
                    external_thread_id,
                    "minimal",
                    RequestPriority::Interactive,
                )
                .await
        },
    )
    .await?;
    Ok(thread
        .messages
        .into_iter()
        .map(|msg| {
            let unread = msg.label_ids.iter().any(|l| l == "UNREAD");
            let starred = msg.label_ids.iter().any(|l| l == "STARRED");
            let folder = if msg.label_ids.iter().any(|l| l == "DRAFT") {
                "draft"
            } else if msg.label_ids.iter().any(|l| l == "TRASH") {
                "trash"
            } else if msg.label_ids.iter().any(|l| l == "SPAM") {
                "spam"
            } else if msg.label_ids.iter().any(|l| l == "INBOX") {
                "inbox"
            } else if msg.label_ids.iter().any(|l| l == "SENT") {
                "sent"
            } else {
                "archive"
            }
            .to_string();
            ActionMessageTarget {
                external_message_id: msg.id,
                folder,
                unread,
                starred,
                label_ids: msg.label_ids,
            }
        })
        .collect())
}

const MUTATION_QUEUE: &str = "mail_mutations";
const MUTATION_KIND: &str = "mail.mutate";
const MUTATION_LEASE_MS: i64 = 120_000;

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct MutationIntent {
    grant_id: String,
    workspace_id: Uuid,
    account_id: Uuid,
    client_id: String,
    auth_generation: i32,
    #[serde(default)]
    owner_scope: String,
    #[serde(default)]
    thread_ref: Option<Uuid>,
    steps: Vec<MutationStep>,
    next_step: usize,
    #[serde(default)]
    failed_steps: usize,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum MutationStep {
    Labels {
        ids: Vec<String>,
        add: Vec<String>,
        remove: Vec<String>,
    },
    Trash {
        id: String,
        trashed: bool,
        // Old durable jobs preserve their original untrash semantics; newly
        // accepted restore actions explicitly move eligible mail to Inbox.
        #[serde(default)]
        restore_inbox: bool,
    },
    DiscardDraft {
        id: String,
        local_id: Uuid,
        revision: String,
        owner_scope: String,
    },
}

fn plan_trash_steps(messages: &[ActionMessageTarget], trashed: bool) -> Vec<MutationStep> {
    let targets: Vec<_> = messages
        .iter()
        .filter(|m| !m.is_draft() && m.in_trash() != trashed)
        .collect();
    // A mixed thread's incoming messages determine its Inbox membership.
    // Preserve the SENT-only siblings, except when there is no incoming
    // restore target and no existing Inbox member: an explicit restore must
    // still put this conversation in Inbox. Choose one exact SENT member
    // as representative, without removing its SENT label.
    let restore_sent_representative = !trashed
        && !targets.iter().any(|m| !m.is_sent())
        && !messages
            .iter()
            .any(|m| !m.is_draft() && !m.in_trash() && !m.in_spam() && m.in_inbox());
    let representative = restore_sent_representative
        .then(|| targets.last().map(|m| m.external_message_id.clone()))
        .flatten();
    targets
        .into_iter()
        .map(|m| MutationStep::Trash {
            id: m.external_message_id.clone(),
            trashed,
            restore_inbox: !trashed
                && (!m.is_sent()
                    || representative.as_deref() == Some(m.external_message_id.as_str())),
        })
        .collect()
}

fn label_steps(ids: Vec<String>, add: &[&str], remove: &[&str]) -> Vec<MutationStep> {
    ids.chunks(1000)
        .map(|chunk| MutationStep::Labels {
            ids: chunk.to_vec(),
            add: add.iter().map(|s| (*s).to_owned()).collect(),
            remove: remove.iter().map(|s| (*s).to_owned()).collect(),
        })
        .collect()
}

fn mutation_error(code: &'static str) -> GmailError {
    GmailError::new(
        GmailErrorKind::Unavailable,
        code,
        "Mail mutation did not reach confirmed completion",
    )
}

pub(crate) async fn mutation_generation(
    state: &AppState,
    account: &StoredGmailAccount,
) -> Result<i32, GmailError> {
    let identity = state
        .gmail_store
        .as_ref()
        .ok_or_else(|| mutation_error("storage_error"))?
        .resolve_account_identity(&account.grant_id)
        .await
        .map_err(|_| mutation_error("storage_error"))?
        .ok_or_else(|| mutation_error("mail_not_connected"))?;
    if identity.3 != "active" {
        return Err(mutation_error("mail_reauth_required"));
    }
    Ok(identity.5)
}

pub(crate) async fn submit_mutation(
    state: &AppState,
    account: &StoredGmailAccount,
    settings: &GmailSettings,
    expected_generation: i32,
    owner_scope: &str,
    thread_ref: Option<&str>,
    steps: Vec<MutationStep>,
) -> Result<(), GmailError> {
    dispatch_mutation(
        state,
        account,
        settings,
        expected_generation,
        owner_scope,
        thread_ref,
        steps,
        false,
    )
    .await
    .map(|_| ())
}

/// New clients receive a durable receipt after admission, without waiting on
/// Gmail latency. Legacy clients retain the original synchronous confirmation
/// and strict response shape; draft discard still uses that confirmation.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn dispatch_mutation(
    state: &AppState,
    account: &StoredGmailAccount,
    settings: &GmailSettings,
    expected_generation: i32,
    owner_scope: &str,
    thread_ref: Option<&str>,
    steps: Vec<MutationStep>,
    async_mode: bool,
) -> Result<Option<String>, GmailError> {
    if steps.is_empty() {
        return Ok(None);
    }
    let store = state
        .gmail_store
        .as_ref()
        .ok_or_else(|| mutation_error("storage_error"))?;
    let identity = store
        .resolve_account_identity(&account.grant_id)
        .await
        .map_err(|_| mutation_error("storage_error"))?
        .ok_or_else(|| mutation_error("mail_not_connected"))?;
    if identity.3 != "active" || identity.5 != expected_generation {
        return Err(mutation_error("mail_mutation_identity_changed"));
    }
    let intent = MutationIntent {
        grant_id: account.grant_id.clone(),
        workspace_id: identity.0,
        account_id: identity.1,
        client_id: settings.client_id.clone(),
        auth_generation: identity.5,
        owner_scope: owner_scope.to_owned(),
        thread_ref: thread_ref.and_then(|id| Uuid::parse_str(id).ok()),
        steps,
        next_step: 0,
        failed_steps: 0,
    };
    let queue = BackgroundJobQueue::new(store.pool().clone(), SYSTEM_WORKSPACE_ID, MUTATION_QUEUE)
        .map_err(|_| mutation_error("storage_error"))?;
    let key = Uuid::new_v4().to_string();
    let payload = serde_json::to_value(&intent).map_err(|_| mutation_error("storage_error"))?;
    let job = queue
        .enqueue_mail_mutation(&intent.account_id.to_string(), &key, &payload)
        .await
        .map_err(|_| mutation_error("storage_error"))?;
    let _ = queue.notify_due().await;
    if async_mode {
        return Ok(Some(job.id.to_string()));
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut signals = state.infra.subscribe_signals();
    let mut backoff_ms = 250u64;
    loop {
        if tokio::time::Instant::now() >= deadline {
            return Err(mutation_error("mail_mutation_pending"));
        }
        match queue.get(job.id).await {
            Ok(Some(j)) if j.status == "succeeded" => return Ok(None),
            Ok(Some(j)) if matches!(j.status.as_str(), "failed" | "blocked" | "cancelled") => {
                let code = queue.latest_error_code(job.id).await.ok().flatten();
                return Err(mutation_error(
                    if code.as_deref() == Some("mail_draft_conflict") {
                        "mail_draft_conflict"
                    } else {
                        "mail_mutation_partial"
                    },
                ));
            }
            Ok(Some(_)) => {}
            _ => return Err(mutation_error("mail_mutation_pending")),
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(mutation_error("mail_mutation_pending"));
        }
        let wait = std::time::Duration::from_millis(backoff_ms).min(remaining);
        let completed = tokio::time::timeout(wait, async {
            loop {
                match signals.recv().await {
                    Ok(getrich_infra::InfraSignal::JobCompleted { queue, job_id })
                        if queue == MUTATION_QUEUE && job_id == job.id.to_string() =>
                    {
                        return true;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        tokio::time::sleep(wait).await;
                        return false;
                    }
                    _ => {}
                }
            }
        })
        .await
        .unwrap_or(false);
        if !completed {
            backoff_ms = (backoff_ms * 2).min(1_000);
        }
    }
}

async fn check_mutation_identity(
    state: &AppState,
    intent: &MutationIntent,
) -> Result<GmailSettings, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(mutation_error)?;
    if settings.client_id != intent.client_id {
        return Err(mutation_error("mail_mutation_identity_changed"));
    }
    let identity = state
        .gmail_store
        .as_ref()
        .ok_or_else(|| mutation_error("storage_error"))?
        .resolve_account_identity(&intent.grant_id)
        .await
        .map_err(|_| mutation_error("storage_error"))?
        .ok_or_else(|| mutation_error("mail_mutation_identity_changed"))?;
    if identity.0 != intent.workspace_id
        || identity.1 != intent.account_id
        || identity.3 != "active"
        || identity.5 != intent.auth_generation
    {
        return Err(mutation_error("mail_mutation_identity_changed"));
    }
    Ok(settings)
}

async fn perform_mutation_step(
    state: &AppState,
    intent: &MutationIntent,
    step: &MutationStep,
) -> Result<(), GmailError> {
    let settings = check_mutation_identity(state, intent).await?;
    let settings = &settings;
    let outcome = authorized_request(
        state,
        settings,
        intent.workspace_id,
        intent.account_id,
        &intent.grant_id,
        Some(intent.auth_generation),
        |token| async move {
            perform_provider_mutation_step(state, settings, intent, step, &token).await
        },
    )
    .await?;
    check_mutation_identity(state, intent).await?;
    let Some((ids, add, remove)) = outcome else {
        state
            .invalidate_mail_scope(&settings.client_id, "google", &intent.grant_id)
            .await;
        return Ok(());
    };
    if let Some(archive) = state.mail.as_ref().and_then(|m| m.archive.as_ref()) {
        let add_refs: Vec<_> = add.iter().map(String::as_str).collect();
        let remove_refs: Vec<_> = remove.iter().map(String::as_str).collect();
        archive
            .patch_gmail_message_labels(
                &settings.client_id,
                "google",
                &intent.grant_id,
                &ids,
                &add_refs,
                &remove_refs,
            )
            .await
            .map_err(|_| mutation_error("storage_error"))?;
        if matches!(
            step,
            MutationStep::Trash {
                trashed: false,
                restore_inbox: true,
                ..
            }
        ) && !archive
            .set_gmail_workflow_archive(
                &settings.client_id,
                "google",
                &intent.grant_id,
                &ids,
                false,
                intent.auth_generation,
            )
            .await
            .map_err(|_| mutation_error("storage_error"))?
        {
            return Err(mutation_error("mail_mutation_identity_changed"));
        }
    }
    state
        .invalidate_mail_scope(&settings.client_id, "google", &intent.grant_id)
        .await;
    Ok(())
}

type MutationLabels = (Vec<String>, Vec<String>, Vec<String>);

async fn perform_provider_mutation_step(
    state: &AppState,
    settings: &GmailSettings,
    intent: &MutationIntent,
    step: &MutationStep,
    token: &str,
) -> Result<Option<MutationLabels>, GmailError> {
    let (ids, add, remove) = match step {
        MutationStep::Labels { ids, add, remove } => {
            let add_refs: Vec<_> = add.iter().map(String::as_str).collect();
            let remove_refs: Vec<_> = remove.iter().map(String::as_str).collect();
            state
                .gmail_client
                .batch_modify_messages(
                    settings,
                    &intent.grant_id,
                    token,
                    ids,
                    &add_refs,
                    &remove_refs,
                )
                .await?;
            (ids.clone(), add.clone(), remove.clone())
        }
        MutationStep::Trash {
            id,
            trashed,
            restore_inbox,
        } => {
            let mut result = if *trashed {
                state
                    .gmail_client
                    .trash_message(settings, &intent.grant_id, token, id)
                    .await
            } else {
                state
                    .gmail_client
                    .untrash_message(settings, &intent.grant_id, token, id)
                    .await
            }?;
            if result.id != *id || result.label_ids.iter().any(|label| label == "TRASH") != *trashed
            {
                return Err(GmailError::new(
                    GmailErrorKind::InvalidResponse,
                    "invalid_response",
                    "Gmail Trash operation returned unexpected labels or message identity",
                ));
            }
            if !*trashed
                && *restore_inbox
                && (!result.label_ids.iter().any(|label| label == "INBOX")
                    || result.label_ids.iter().any(|label| label == "SPAM"))
            {
                // Untrash alone restores Gmail's original labels, which may
                // still be archived or spam. Explicitly request Inbox after
                // rechecking authorization; do not invent a local INBOX.
                checked_request_generation(
                    state,
                    settings,
                    intent.workspace_id,
                    intent.account_id,
                    &intent.grant_id,
                    Some(intent.auth_generation),
                )
                .await?;
                result = state
                    .gmail_client
                    .modify_message_labels(
                        settings,
                        &intent.grant_id,
                        token,
                        id,
                        &["INBOX"],
                        &["SPAM"],
                    )
                    .await?;
                if result.id != *id
                    || !result.label_ids.iter().any(|label| label == "INBOX")
                    || result
                        .label_ids
                        .iter()
                        .any(|label| matches!(label.as_str(), "TRASH" | "SPAM"))
                {
                    return Err(GmailError::new(
                        GmailErrorKind::InvalidResponse,
                        "invalid_response",
                        "Gmail restore did not confirm Inbox membership",
                    ));
                }
            }
            // Only use confirmed provider folder labels. SENT, STARRED and
            // custom labels are not modified by this operation.
            let (add, remove): (Vec<_>, Vec<_>) = ["TRASH", "INBOX", "SPAM"]
                .into_iter()
                .map(str::to_owned)
                .partition(|label| result.label_ids.contains(label));
            (vec![id.clone()], add, remove)
        }
        MutationStep::DiscardDraft {
            id,
            local_id,
            revision,
            owner_scope,
        } => {
            crate::routes::mail_drafts::perform_durable_discard(
                state,
                settings,
                &intent.grant_id,
                token,
                id,
                *local_id,
                revision,
                owner_scope,
            )
            .await?;
            return Ok(None);
        }
    };
    Ok(Some((ids, add, remove)))
}

async fn execute_mutation_job(
    state: &AppState,
    queue: &BackgroundJobQueue,
    job: getrich_db::jobs::BackgroundJob,
) {
    let Some(lease) = job.lease_token else {
        return;
    };
    let intent = job
        .payload
        .clone()
        .and_then(|v| serde_json::from_value::<MutationIntent>(v).ok());
    let Some(intent) = intent else {
        let _ = queue
            .finish(job.id, lease, "failed", Some("invalid_mail_mutation"), None)
            .await;
        return;
    };
    let mut failed_steps = intent.failed_steps;
    for index in intent.next_step..intent.steps.len() {
        if !matches!(
            queue.renew(job.id, lease, MUTATION_LEASE_MS).await,
            Ok(true)
        ) {
            return;
        }
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(45),
            perform_mutation_step(state, &intent, &intent.steps[index]),
        )
        .await
        .unwrap_or_else(|_| Err(mutation_error("mail_mutation_timeout")));
        if let Err(error) = result {
            let retryable = error.is_retryable_read()
                && !matches!(
                    error.code,
                    "mail_mutation_identity_changed"
                        | "mail_not_connected"
                        | "mail_reauth_required"
                        | "mail_draft_conflict"
                        | "missing_configuration"
                );
            // Account generation and draft conflicts are terminal; never
            // operate on a changed identity or altered draft.
            if matches!(
                error.code,
                "mail_mutation_identity_changed"
                    | "mail_not_connected"
                    | "mail_reauth_required"
                    | "mail_draft_conflict"
                    | "missing_configuration"
            ) || error.is_auth_failure()
                || matches!(error.kind, GmailErrorKind::InsufficientScope)
            {
                let _ = queue
                    .finish(job.id, lease, "failed", Some(error.code), None)
                    .await;
                return;
            }
            if retryable && job.attempts < i32::from(job.max_attempts) {
                let backoff =
                    getrich_core::contracts::job_queue::compute_backoff_secs(job.attempts, 2, 120);
                let seconds = backoff.max(error.retry_after.map(|d| d.as_secs()).unwrap_or(0));
                let retry_at =
                    chrono::Utc::now() + chrono::Duration::seconds(seconds.min(3600) as i64);
                let _ = queue
                    .finish(job.id, lease, "failed", Some(error.code), Some(retry_at))
                    .await;
                return;
            }
            // One permanently failed target must not prevent later targets.
            // Persist the partial outcome before proceeding.
            failed_steps += 1;
        }
        if !matches!(
            queue
                .checkpoint_mail_mutation(job.id, lease, index + 1, failed_steps)
                .await,
            Ok(true)
        ) {
            return;
        }
    }
    let (status, error) = if failed_steps == 0 {
        ("succeeded", None)
    } else {
        ("failed", Some("mail_mutation_partial"))
    };
    if matches!(
        queue.finish(job.id, lease, status, error, None).await,
        Ok(Some(_))
    ) {
        let signal = getrich_infra::InfraSignal::JobCompleted {
            queue: MUTATION_QUEUE.to_owned(),
            job_id: job.id.to_string(),
        };
        state.infra.emit_local_signal(signal.clone());
        let _ = state.infra.events.publish(&signal).await;
    }
}

/// Multiple lanes share the same durable queue. Claiming enforces FIFO within
/// a mailbox, not across unrelated mailboxes or outgoing email tasks.
pub fn start_mutation_workers(
    state: &Arc<AppState>,
    pool: sqlx::PgPool,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let Ok(queue) = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, MUTATION_QUEUE)
        else {
            return;
        };
        let mut listener = sqlx::postgres::PgListener::connect_with(&pool).await.ok();
        if let Some(ref mut l) = listener
            && l.listen(&queue.notify_channel_name()).await.is_err()
        {
            listener = None;
        }
        let mut lanes = tokio::task::JoinSet::new();
        loop {
            if *stop.borrow() {
                break;
            }
            if load_gmail_settings(&state).is_ok() {
                while lanes.len() < 4 {
                    match queue.claim(&[MUTATION_KIND], MUTATION_LEASE_MS).await {
                        Ok(Some(job)) => {
                            let queue = queue.clone();
                            let state = Arc::clone(&state);
                            lanes.spawn(
                                async move { execute_mutation_job(&state, &queue, job).await },
                            );
                        }
                        Ok(None) => break,
                        Err(error) => {
                            tracing::warn!(%error, "Mail mutation claim failed");
                            break;
                        }
                    }
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {},
                result = stop.changed() => if result.is_err() || *stop.borrow() { break; },
                _ = lanes.join_next(), if !lanes.is_empty() => {},
                result = async { listener.as_mut().expect("notification listener").recv().await }, if listener.is_some() => {
                    if result.is_err() { listener = None; }
                }
            }
        }
        // No new work during shutdown. Cancel local futures; leases let the
        // next process resume from the last confirmed step.
        lanes.abort_all();
        while lanes.join_next().await.is_some() {}
    });
}

#[derive(Clone, Copy)]
enum MutationDomain {
    Read,
    Star,
    Folder,
}
impl MutationDomain {
    fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Star => "star",
            Self::Folder => "folder",
        }
    }
}

async fn mutation_plan_started_at(
    state: &AppState,
) -> Result<chrono::DateTime<chrono::Utc>, GmailError> {
    let store = state
        .gmail_store
        .as_ref()
        .ok_or_else(|| mutation_error("storage_error"))?;
    sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(store.pool())
        .await
        .map_err(|_| mutation_error("storage_error"))
}

async fn guard_pending_mutation_targets(
    state: &AppState,
    account: Uuid,
    thread_ref: &str,
    messages: &[ActionMessageTarget],
    domain: MutationDomain,
    started_at: chrono::DateTime<chrono::Utc>,
) -> Result<(), GmailError> {
    let store = state
        .gmail_store
        .as_ref()
        .ok_or_else(|| mutation_error("storage_error"))?;
    let queue = BackgroundJobQueue::new(store.pool().clone(), SYSTEM_WORKSPACE_ID, MUTATION_QUEUE)
        .map_err(|_| mutation_error("storage_error"))?;
    let ids = messages
        .iter()
        .map(|message| message.external_message_id.clone())
        .collect::<Vec<_>>();
    if queue
        .has_pending_mail_mutation_targets(
            &account.to_string(),
            thread_ref,
            &ids,
            domain.as_str(),
            started_at,
        )
        .await
        .map_err(|_| mutation_error("storage_error"))?
    {
        return Err(mutation_error("mail_mutation_busy"));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn apply_thread_unread(
    state: &AppState,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
    owner_scope: &str,
    thread_ref: &str,
    message_ext_id: Option<&str>,
    unread: bool,
    async_mode: bool,
) -> Result<MailUnreadResponse, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(|code| {
        GmailError::new(
            GmailErrorKind::AuthRevoked,
            code,
            "Gmail integration not available",
        )
    })?;
    let _plan_guard =
        crate::routes::mail_drafts::draft_lock("mail-mutation-plan", &account_uuid.to_string())
            .await
            .map_err(|_| mutation_error("mail_mutation_busy"))?;
    let plan_started_at = mutation_plan_started_at(state).await?;
    let generation = mutation_generation(state, account).await?;
    let messages = resolve_action_messages(
        state,
        account,
        &settings,
        ws,
        account_uuid,
        generation,
        thread_ref,
    )
    .await?;
    guard_pending_mutation_targets(
        state,
        account_uuid,
        thread_ref,
        &messages,
        MutationDomain::Read,
        plan_started_at,
    )
    .await?;

    let non_drafts: Vec<&ActionMessageTarget> = messages
        .iter()
        .filter(|m| !m.is_draft())
        .filter(|m| message_ext_id.is_none_or(|mid| m.external_message_id == mid))
        .collect();
    if non_drafts.is_empty() {
        return Ok(MailUnreadResponse {
            unread,
            mutation_id: None,
        });
    }
    let target_ids: Vec<String> = if unread {
        let candidates: Vec<String> = non_drafts
            .iter()
            .filter(|m| !m.in_trash() && !m.in_spam() && !m.unread && !m.has_label("UNREAD"))
            .map(|m| m.external_message_id.clone())
            .collect();
        if candidates.is_empty() {
            non_drafts
                .last()
                .map(|m| vec![m.external_message_id.clone()])
                .unwrap_or_default()
        } else {
            candidates
        }
    } else {
        non_drafts
            .iter()
            .filter(|m| m.unread || m.has_label("UNREAD"))
            .map(|m| m.external_message_id.clone())
            .collect()
    };
    let mutation_id = if !target_ids.is_empty() {
        let (add, rem): (&[&str], &[&str]) = if unread {
            (&["UNREAD"], &[])
        } else {
            (&[], &["UNREAD"])
        };
        dispatch_mutation(
            state,
            account,
            &settings,
            generation,
            owner_scope,
            Some(thread_ref),
            label_steps(target_ids, add, rem),
            async_mode,
        )
        .await?
    } else {
        None
    };
    Ok(MailUnreadResponse {
        unread,
        mutation_id,
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn apply_thread_star(
    state: &AppState,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
    owner_scope: &str,
    thread_ref: &str,
    starred: bool,
    async_mode: bool,
) -> Result<MailStarResponse, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(|code| {
        GmailError::new(
            GmailErrorKind::AuthRevoked,
            code,
            "Gmail integration not available",
        )
    })?;
    let _plan_guard =
        crate::routes::mail_drafts::draft_lock("mail-mutation-plan", &account_uuid.to_string())
            .await
            .map_err(|_| mutation_error("mail_mutation_busy"))?;
    let plan_started_at = mutation_plan_started_at(state).await?;
    let generation = mutation_generation(state, account).await?;
    let messages = resolve_action_messages(
        state,
        account,
        &settings,
        ws,
        account_uuid,
        generation,
        thread_ref,
    )
    .await?;
    guard_pending_mutation_targets(
        state,
        account_uuid,
        thread_ref,
        &messages,
        MutationDomain::Star,
        plan_started_at,
    )
    .await?;

    let non_drafts: Vec<&ActionMessageTarget> = messages.iter().filter(|m| !m.is_draft()).collect();
    if non_drafts.is_empty() {
        return Ok(MailStarResponse {
            starred,
            mutation_id: None,
        });
    }
    let target_ids: Vec<String> = if starred {
        if non_drafts
            .iter()
            .any(|m| m.starred || m.has_label("STARRED"))
        {
            Vec::new()
        } else {
            non_drafts
                .last()
                .map(|m| vec![m.external_message_id.clone()])
                .unwrap_or_default()
        }
    } else {
        non_drafts
            .iter()
            .filter(|m| m.starred || m.has_label("STARRED"))
            .map(|m| m.external_message_id.clone())
            .collect()
    };
    let mutation_id = if !target_ids.is_empty() {
        let (add, rem): (&[&str], &[&str]) = if starred {
            (&["STARRED"], &[])
        } else {
            (&[], &["STARRED"])
        };
        dispatch_mutation(
            state,
            account,
            &settings,
            generation,
            owner_scope,
            Some(thread_ref),
            label_steps(target_ids, add, rem),
            async_mode,
        )
        .await?
    } else {
        None
    };
    Ok(MailStarResponse {
        starred,
        mutation_id,
    })
}

pub async fn apply_thread_archive(
    state: &AppState,
    account: &StoredGmailAccount,
    _ws: Uuid,
    _account_uuid: Uuid,
    _owner_scope: &str,
    thread_ref: &str,
    archived: bool,
) -> Result<MailArchivedResponse, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(mutation_error)?;
    let generation = mutation_generation(state, account).await?;
    let mail = state
        .mail
        .as_ref()
        .ok_or_else(|| mutation_error("mail_archive_unavailable"))?;
    let archive = mail
        .archive
        .as_ref()
        .ok_or_else(|| mutation_error("mail_archive_unavailable"))?;
    // An internal workflow change must never require a Gmail API request. Freeze
    // only existing authorized members; a concurrent new inbound stays open.
    let (target, target_is_uuid) = if Uuid::parse_str(thread_ref).is_ok() {
        (thread_ref.to_owned(), true)
    } else {
        let scope = mail.opaque_handle(&["scope", &settings.client_id, &account.grant_id]);
        let Some(crate::state::HandleEntry::Thread {
            scope: h_scope,
            provider_id,
            ..
        }) = mail
            .handles
            .get(thread_ref, chrono::Utc::now().timestamp_millis())
        else {
            return Err(mutation_error("mail_cursor_expired"));
        };
        if h_scope != scope {
            return Err(mutation_error("provider_not_found"));
        }
        (provider_id, false)
    };
    let members = archive
        .resolve_gmail_action_threads(
            &settings.client_id,
            "google",
            &account.grant_id,
            &target,
            target_is_uuid,
        )
        .await
        .map_err(|_| mutation_error("storage_error"))?;
    let ids: Vec<_> = members
        .into_iter()
        .filter_map(|member| member.external_message_id)
        .collect();
    if ids.is_empty() {
        return Err(mutation_error("provider_not_found"));
    }
    if !archive
        .set_gmail_workflow_archive(
            &settings.client_id,
            "google",
            &account.grant_id,
            &ids,
            archived,
            generation,
        )
        .await
        .map_err(|_| mutation_error("storage_error"))?
    {
        return Err(mutation_error("mail_mutation_identity_changed"));
    }
    state
        .invalidate_mail_scope(&settings.client_id, "google", &account.grant_id)
        .await;
    Ok(MailArchivedResponse { archived })
}

#[allow(clippy::too_many_arguments)]
pub async fn apply_thread_spam(
    state: &AppState,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
    owner_scope: &str,
    thread_ref: &str,
    spammed: bool,
    async_mode: bool,
) -> Result<MailSpammedResponse, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(|code| {
        GmailError::new(
            GmailErrorKind::AuthRevoked,
            code,
            "Gmail integration not available",
        )
    })?;
    let _plan_guard =
        crate::routes::mail_drafts::draft_lock("mail-mutation-plan", &account_uuid.to_string())
            .await
            .map_err(|_| mutation_error("mail_mutation_busy"))?;
    let plan_started_at = mutation_plan_started_at(state).await?;
    let generation = mutation_generation(state, account).await?;
    let messages = resolve_action_messages(
        state,
        account,
        &settings,
        ws,
        account_uuid,
        generation,
        thread_ref,
    )
    .await?;
    guard_pending_mutation_targets(
        state,
        account_uuid,
        thread_ref,
        &messages,
        MutationDomain::Folder,
        plan_started_at,
    )
    .await?;

    let non_drafts: Vec<&ActionMessageTarget> = messages.iter().filter(|m| !m.is_draft()).collect();
    let steps = if spammed {
        label_steps(
            non_drafts
                .iter()
                .filter(|m| !m.in_spam())
                .map(|m| m.external_message_id.clone())
                .collect(),
            &["SPAM"],
            &["INBOX"],
        )
    } else {
        let mut steps = label_steps(
            non_drafts
                .iter()
                .filter(|m| m.in_spam() && !m.is_sent())
                .map(|m| m.external_message_id.clone())
                .collect(),
            &["INBOX"],
            &["SPAM"],
        );
        steps.extend(label_steps(
            non_drafts
                .iter()
                .filter(|m| m.in_spam() && m.is_sent())
                .map(|m| m.external_message_id.clone())
                .collect(),
            &[],
            &["SPAM"],
        ));
        steps
    };
    let mutation_id = dispatch_mutation(
        state,
        account,
        &settings,
        generation,
        owner_scope,
        Some(thread_ref),
        steps,
        async_mode,
    )
    .await?;
    Ok(MailSpammedResponse {
        spammed,
        mutation_id,
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn apply_thread_trash(
    state: &AppState,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
    owner_scope: &str,
    thread_ref: &str,
    trashed: bool,
    async_mode: bool,
) -> Result<MailTrashResponse, GmailError> {
    let (_, settings) = load_gmail_settings(state).map_err(|code| {
        GmailError::new(
            GmailErrorKind::AuthRevoked,
            code,
            "Gmail integration not available",
        )
    })?;
    let _plan_guard =
        crate::routes::mail_drafts::draft_lock("mail-mutation-plan", &account_uuid.to_string())
            .await
            .map_err(|_| mutation_error("mail_mutation_busy"))?;
    let generation = mutation_generation(state, account).await?;
    let plan_started_at = mutation_plan_started_at(state).await?;
    let messages = resolve_action_messages(
        state,
        account,
        &settings,
        ws,
        account_uuid,
        generation,
        thread_ref,
    )
    .await?;
    guard_pending_mutation_targets(
        state,
        account_uuid,
        thread_ref,
        &messages,
        MutationDomain::Folder,
        plan_started_at,
    )
    .await?;
    let steps = plan_trash_steps(&messages, trashed);
    let mutation_id = dispatch_mutation(
        state,
        account,
        &settings,
        generation,
        owner_scope,
        Some(thread_ref),
        steps,
        async_mode,
    )
    .await?;
    Ok(if trashed {
        MailTrashResponse::Trashed {
            trashed: true,
            mutation_id,
        }
    } else {
        MailTrashResponse::Restored {
            restored: true,
            mutation_id,
        }
    })
}

pub async fn disconnect_gmail_account(
    state: &AppState,
    account: &StoredGmailAccount,
    ws: Uuid,
    account_uuid: Uuid,
) -> Result<bool, &'static str> {
    let Some(ref store) = state.gmail_store else {
        return Err("database_unavailable");
    };
    // Serialize unlink with authorization callback, provider settings and
    // Watch renewal. Unlink is intentionally local-only: remote revoke/stop
    // may finish after a timeout and invalidate a newly authorized Google grant.
    // Wait for this mailbox's refresh outside the global configuration lock.
    // Watch also obtains credentials before taking the configuration lock;
    // callback commit never waits for a mailbox refresh lock.
    let _refresh = state
        .gmail_token_manager
        .lock_account_lifecycle(ws, account_uuid)
        .await;
    let _lifecycle = match state.integrations.as_ref() {
        Some(admin) => Some(admin.gmail_write.lock().await),
        None => None,
    };

    let Some((current_ws, current_acct, _, _, _, generation)) = store
        .resolve_account_identity(&account.grant_id)
        .await
        .map_err(|_| "database_unavailable")?
    else {
        return Ok(false);
    };
    if current_ws != ws || current_acct != account_uuid {
        return Ok(false);
    }
    // A missing/decryption-failed credential must not prevent a user from
    // unlinking a mailbox locally. In that case we cannot revoke it remotely.
    let creds = store
        .read_credentials(ws, account_uuid)
        .await
        .ok()
        .flatten();
    let version = creds.as_ref().map(|creds| creds.token_version);
    if !store
        .disconnect_account_guarded(&account.grant_id, ws, account_uuid, generation, version)
        .await
        .map_err(|_| "database_unavailable")?
    {
        return Ok(false);
    }

    // Only enqueue exact cache objects. The persistent cleanup worker performs
    // physical deletion after the transaction, outside mailbox lifecycle locks.
    if let Err(err) = sqlx::query_scalar::<_, String>(
        "SELECT object_key FROM facai.invalidate_mail_assets_for_account($1, $2, $3)",
    )
    .bind(ws)
    .bind(account_uuid)
    .bind(i64::from(generation))
    .fetch_all(store.pool())
    .await
    {
        tracing::warn!(error = %err, "mail asset invalidation failed; logical auth fence remains active");
    }

    // The account has no credentials and no runnable local jobs. Old Watch
    // deliveries are ignored, and Google's Watch expires naturally. Explicit
    // project-wide revocation is a separate action in Google Account settings.
    Ok(true)
}

pub struct GmailSendEnqueueContext<'a> {
    pub owner_scope: &'a str,
    pub app_id: &'a str,
    pub region: &'a str,
    pub intent_digest: &'a str,
    pub external_thread_id: Option<String>,
    pub reply_external_message_id: Option<String>,
    pub undo_seconds: i32,
}

type SendContact = (Option<String>, String);
type SendRecipients = (Vec<SendContact>, Vec<SendContact>, Vec<SendContact>);

/// Exact address matching (case-insensitive ASCII), not Gmail alias guessing.
fn normalized_send_recipients(
    to: &[getrich_core::contracts::MailSendRecipient],
    cc: &[getrich_core::contracts::MailSendRecipient],
    bcc: &[getrich_core::contracts::MailSendRecipient],
) -> Result<SendRecipients, &'static str> {
    let mut seen = std::collections::HashSet::new();
    let mut unique = |items: &[getrich_core::contracts::MailSendRecipient]| -> Vec<SendContact> {
        items
            .iter()
            .filter_map(|r| {
                let email = r.email.trim();
                if seen.insert(email.to_ascii_lowercase()) {
                    Some((r.name.clone(), email.to_owned()))
                } else {
                    None
                }
            })
            .collect()
    };
    let to = unique(to);
    let cc = unique(cc);
    // A publicly visible recipient also marked hidden is ambiguous. Never
    // silently leave them visible or silently remove their specified intent.
    if bcc
        .iter()
        .any(|r| seen.contains(&r.email.trim().to_ascii_lowercase()))
    {
        return Err("mail_recipient_visibility_conflict");
    }
    let mut hidden = std::collections::HashSet::new();
    let bcc = bcc
        .iter()
        .filter_map(|r| {
            let email = r.email.trim();
            if hidden.insert(email.to_ascii_lowercase()) {
                Some((r.name.clone(), email.to_owned()))
            } else {
                None
            }
        })
        .collect();
    Ok((to, cc, bcc))
}

// The legacy plain fallback flattens all whitespace. Mirror the reply's HTML
// nesting in text/plain without interpreting ordinary editorial blockquotes.
fn reply_text(html: &str) -> Option<String> {
    // Bound DOM and repeated formatting work on arbitrary submitted HTML. On
    // larger messages keep the original MIME fallback, never truncate the HTML.
    if html.len() > 1024 * 1024 || !html.contains("gmail_attr") {
        return None;
    }
    let doc = dom_query::Document::from(html);
    doc.select("script,style,template,head").remove();
    if !doc
        .select("body > div.gmail_quote > .gmail_attr + blockquote.gmail_quote")
        .exists()
    {
        return None;
    }
    let quotes = doc.select("blockquote.gmail_quote");
    // Convert inside-out. A text node under pre preserves the already-prefixed
    // lines when the enclosing quotation is formatted. Never reparse that text.
    let mut remaining = 4 * 1024 * 1024_usize;
    // Charge every quote (including empty ones) to the same work budget.
    // Formatting only a prefix silently changes the depth of later siblings.
    for quote in quotes.nodes().iter().rev() {
        remaining = remaining.checked_sub(1)?;
        let mut lines = String::new();
        for line in quote.formatted_text().lines() {
            remaining = remaining.checked_sub(line.len() + 3)?;
            lines.push_str("> ");
            lines.push_str(line);
            lines.push('\n');
        }
        quote.rename("pre");
        quote.set_text(lines.trim_end());
    }
    Some(
        doc.select("body")
            .formatted_text()
            .trim()
            .replace('\n', "\r\n"),
    )
}

fn insert_tracking_pixel(html: &mut String, pixel: &str, reply: bool) {
    const REPLY_START: &str = "<div dir=\"ltr\">";
    if reply && html.starts_with(REPLY_START) {
        // Keep the history container last, outside the newly authored content.
        html.insert_str(REPLY_START.len(), pixel);
    } else if let Some(idx) = html.rfind("</body>") {
        html.insert_str(idx, pixel);
    } else {
        html.push_str(pixel);
    }
}

pub fn schedule_scope(
    crypto: &CredentialCrypto,
    owner: &str,
    app: &str,
    region: &str,
    grant: &str,
    account: Uuid,
    generation: i32,
) -> String {
    crypto.stable_id(
        "mail-scheduled-send",
        &[
            owner,
            app,
            region,
            grant,
            &account.to_string(),
            &generation.to_string(),
        ],
    )
}

pub async fn enqueue_gmail_send(
    state: &AppState,
    account: &StoredGmailAccount,
    req: &MailSendRequest,
    ctx: GmailSendEnqueueContext<'_>,
) -> Result<(getrich_db::jobs::BackgroundJob, bool), &'static str> {
    let GmailSendEnqueueContext {
        owner_scope,
        app_id,
        region,
        intent_digest,
        external_thread_id,
        reply_external_message_id,
        undo_seconds,
    } = ctx;
    let (to_list, cc_list, bcc_list) = normalized_send_recipients(
        &req.to,
        req.cc.as_deref().unwrap_or_default(),
        req.bcc.as_deref().unwrap_or_default(),
    )?;
    if account.auth_status != "active" {
        return Err("provider_auth");
    }
    let Some(ref store) = state.gmail_store else {
        return Err("database_unavailable");
    };
    let (saved, settings) = load_gmail_settings(state)?;
    if !saved.enabled {
        return Err("integration_disabled");
    }
    let (ws, account_uuid, email, status, _, auth_gen) = store
        .resolve_account_identity(&account.grant_id)
        .await
        .map_err(|_| "database_unavailable")?
        .ok_or("mail_not_connected")?;
    if account_uuid != account.account_id
        || !email.eq_ignore_ascii_case(&account.email)
        || status != "active"
        || settings.client_id != app_id
    {
        return Err("identity_changed_reauth_required");
    }

    let creds = store
        .read_credentials(ws, account_uuid)
        .await
        .map_err(|_| "database_unavailable")?
        .ok_or("mail_not_connected")?;
    if !scopes_allow_send(&creds.tokens.scopes) {
        return Err("provider_auth");
    }

    let from_email = req
        .from_email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&account.email)
        .to_string();
    let mut selected_alias_profile: Option<getrich_core::contracts::MailSendAsProfile> = None;
    if !from_email.eq_ignore_ascii_case(&account.email) {
        let aliases = fetch_gmail_aliases(state, account, ws, account_uuid)
            .await
            .map_err(|e| e.code)?;
        let matched = aliases
            .send_as_profiles
            .into_iter()
            .find(|p| !p.is_primary && p.email.eq_ignore_ascii_case(&from_email));
        let Some(profile) = matched else {
            return Err("invalid_mail_input");
        };
        selected_alias_profile = Some(profile);
    }

    let mut credentials = state
        .gmail_token_manager
        .get_valid_credentials(
            store,
            &state.gmail_client,
            &settings,
            ws,
            account_uuid,
            false,
        )
        .await
        .map_err(|e| e.code)?;
    if credentials.auth_generation != auth_gen {
        return Err("identity_changed_reauth_required");
    }
    let access_token = credentials.tokens.access_token.as_str();

    // Resolve true RFC Message-ID & References ONLY for Reply (never inject reply headers on Forward).
    let mut in_reply_to: Option<String> = None;
    let mut references: Option<String> = None;
    if req.kind == getrich_core::contracts::MailSendKind::Reply
        && let Some(ref reply_mid) = reply_external_message_id
    {
        let msg = state
            .gmail_client
            .get_message(
                &settings,
                &account.grant_id,
                access_token,
                reply_mid,
                "metadata",
                RequestPriority::Interactive,
            )
            .await
            .map_err(|e| e.code)?;
        if let Some(payload) = msg.payload {
            let msg_id_hdr = payload
                .headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case("Message-ID"))
                .map(|h| h.value.trim().to_string())
                .filter(|s| !s.is_empty());
            let refs_hdr = payload
                .headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case("References"))
                .map(|h| h.value.trim().to_string())
                .filter(|s| !s.is_empty());
            if let Some(mid_val) = msg_id_hdr {
                references = Some(match refs_hdr {
                    Some(prev) => format!("{prev} {mid_val}"),
                    None => mid_val.clone(),
                });
                in_reply_to = Some(mid_val);
            }
        }
    }

    // Freeze known logical members at admission time. Archive is a local
    // workflow and later incoming messages must never be covered by this send.
    let baseline_last_message_id: Option<String> = None;
    let mut frozen_inbox_message_ids: Vec<String> = Vec::new();
    if req.archive_after_send.unwrap_or(false)
        && let Some(ref tid) = external_thread_id
    {
        let archive = state
            .mail
            .as_ref()
            .and_then(|mail| mail.archive.as_ref())
            .ok_or("mail_archive_unavailable")?;
        let members = archive
            .resolve_gmail_action_threads(
                &settings.client_id,
                "google",
                &account.grant_id,
                tid,
                false,
            )
            .await
            .map_err(|_| "storage_error")?;
        frozen_inbox_message_ids = members
            .into_iter()
            .filter_map(|member| {
                let labels = &member.label_ids;
                let eligible = !labels
                    .iter()
                    .any(|l| matches!(l.as_str(), "DRAFT" | "DRAFTS" | "SPAM" | "TRASH"))
                    && (!labels.iter().any(|l| l == "SENT") || labels.iter().any(|l| l == "INBOX"));
                if eligible {
                    member.external_message_id
                } else {
                    None
                }
            })
            .collect();
    }

    let draft_id = req.draft.as_ref().and_then(|d| d.id.clone());
    let draft_revision = req.draft.as_ref().and_then(|d| d.revision.clone());
    if let (Some(did), Some(draft_ref)) = (draft_id.as_deref(), req.draft.as_ref()) {
        let remote = crate::gmail_send::read_send_draft_preflight(
            &state.gmail_token_manager,
            store,
            &state.gmail_client,
            &settings,
            &account.grant_id,
            did,
            &mut credentials,
        )
        .await
        .map_err(|e| crate::gmail_send::draft_preflight_error_code(&e))?;
        let expected_local = Uuid::parse_str(&draft_ref.local_id).ok();
        let actual_local = crate::routes::mail_drafts::gmail_draft_local_id(&remote);
        let actual_rev = crate::routes::mail_drafts::gmail_draft_revision(&remote);
        if actual_rev.is_none() {
            return Err("invalid_response");
        }
        if expected_local != actual_local || draft_revision.as_deref() != actual_rev.as_deref() {
            return Err("mail_draft_conflict");
        }
    }

    let rfc_message_id = format!("{}@getrich.mail", Uuid::new_v4());

    let mut attachments = Vec::new();
    let mut total_raw_attachment_bytes: usize = 0;
    if let Some(ref files) = req.files {
        use base64::Engine as _;
        for f in files {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&f.content)
                .map_err(|_| "invalid_mail_input")?;
            total_raw_attachment_bytes = total_raw_attachment_bytes.saturating_add(bytes.len());
            if total_raw_attachment_bytes > getrich_core::contracts::MAIL_SEND_MAX_RAW_BYTES {
                return Err("mail_size_limit");
            }
            attachments.push(OutboundAttachment {
                filename: f.filename.clone(),
                content_type: f
                    .content_type
                    .clone()
                    .unwrap_or_else(|| "application/octet-stream".to_string()),
                bytes,
                content_id: f.content_id.clone(),
                is_inline: f.content_id.is_some(),
            });
        }
    }

    let mut staged_draft_ids: Option<(Uuid, Vec<Uuid>)> = None;
    if let Some(ref staged_refs) = req.staged_attachments
        && !staged_refs.is_empty()
    {
        let Some(ref draft_ref) = req.draft else {
            return Err("invalid_mail_input");
        };
        let local_draft_id =
            Uuid::parse_str(&draft_ref.local_id).map_err(|_| "invalid_mail_input")?;
        let staged_ids: Vec<Uuid> = staged_refs.iter().map(|s| s.id).collect();
        type StagedRow = (Uuid, String, String, Option<String>, i64, String, Vec<u8>);
        let rows: Vec<StagedRow> = sqlx::query_as(
            "SELECT id, filename, content_type, content_id, byte_size, sha256, content_bytes
             FROM facai.read_mail_staged_attachments_for_send($1, $2, $3, $4, $5, $6)",
        )
        .bind(ws)
        .bind(account_uuid)
        .bind(i64::from(auth_gen))
        .bind(owner_scope)
        .bind(local_draft_id)
        .bind(&staged_ids)
        .fetch_all(store.pool())
        .await
        .map_err(|err| {
            let msg = err.to_string();
            if msg.contains("identity_changed_reauth_required") {
                "identity_changed_reauth_required"
            } else {
                "invalid_mail_input"
            }
        })?;

        for expected in staged_refs {
            let Some((_, filename, content_type, content_id, byte_size, sha256, bytes)) =
                rows.iter().find(|r| r.0 == expected.id)
            else {
                return Err("invalid_mail_input");
            };
            if *byte_size < 0
                || (*byte_size as u64) != expected.byte_size
                || bytes.len() != expected.byte_size as usize
                || !sha256.eq_ignore_ascii_case(&expected.sha256)
            {
                return Err("invalid_mail_input");
            }
            total_raw_attachment_bytes = total_raw_attachment_bytes.saturating_add(bytes.len());
            if total_raw_attachment_bytes > getrich_core::contracts::MAIL_SEND_MAX_RAW_BYTES {
                return Err("mail_size_limit");
            }
            attachments.push(OutboundAttachment {
                filename: filename.clone(),
                content_type: content_type.clone(),
                bytes: bytes.clone(),
                content_id: content_id.clone(),
                is_inline: content_id.is_some(),
            });
        }
        staged_draft_ids = Some((local_draft_id, staged_ids));
    }
    if attachments.len() > getrich_core::contracts::MAIL_SEND_MAX_FILES {
        return Err("mail_size_limit");
    }

    let (from_name, reply_to) = sender_identity_headers(
        selected_alias_profile.as_ref(),
        &account.sender_name,
        &account.reply_to,
    );

    let reply = req.kind == getrich_core::contracts::MailSendKind::Reply;
    let mut body_html = req.body.clone();
    let mut tracking_token_digest: Option<String> = None;
    if req.tracking == Some(true) {
        let tracking_available = saved.tracking_enabled
            && state
                .integrations
                .as_ref()
                .is_some_and(|i| i.tracking_available);
        let pixel_origin = state.config.mail_pixel_origin.as_deref();
        let archive = state.mail.as_ref().and_then(|m| m.archive.as_ref());
        let (Some(origin), Some(archive)) = (pixel_origin.filter(|_| tracking_available), archive)
        else {
            return Err("mail_tracking_unavailable");
        };
        use base64::Engine as _;
        use rand::RngCore as _;
        use sha2::{Digest, Sha256};
        let mut raw = [0u8; 32];
        rand::rng().fill_bytes(&mut raw);
        let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        let digest = hex::encode(Sha256::digest(token.as_bytes()));
        let ready = archive
            .prepare_receipt(app_id, region, &account.grant_id, &digest)
            .await
            .map_err(|_| "database_unavailable")?;
        if !ready {
            return Err("mail_tracking_unavailable");
        }
        let img_tag = format!(
            "<img src=\"{}/mail-open/{}.png\" alt=\"\" width=\"1\" height=\"1\" style=\"display:none;width:1px;height:1px;border:0;\" />",
            origin.trim_end_matches('/'),
            token
        );
        insert_tracking_pixel(&mut body_html, &img_tag, reply);
        tracking_token_digest = Some(digest);
    }

    let attachment_digests: Vec<(String, String, Option<String>, String)> = {
        use sha2::{Digest, Sha256};
        attachments
            .iter()
            .map(|a| {
                (
                    a.filename.clone(),
                    a.content_type.clone(),
                    a.content_id.clone(),
                    hex::encode(Sha256::digest(&a.bytes)),
                )
            })
            .collect()
    };

    let spec = OutboundMimeSpec {
        from_email: from_email.clone(),
        from_name,
        to: to_list,
        cc: cc_list,
        bcc: bcc_list,
        reply_to,
        subject: req.subject.clone(),
        body_html,
        body_text: if reply { reply_text(&req.body) } else { None },
        rfc_message_id: rfc_message_id.clone(),
        in_reply_to,
        references,
        attachments,
    };

    let (raw_mime, raw_mime_b64) = build_outbound_mime(&spec).map_err(|e| e.code)?;
    if raw_mime.len() > getrich_core::contracts::MAIL_SEND_MAX_MIME_BYTES
        || raw_mime_b64.len() > getrich_core::contracts::MAIL_SEND_MAX_GMAIL_RAW_B64_BYTES
    {
        return Err("mail_size_limit");
    }
    let content_digest = {
        use sha2::{Digest, Sha256};
        let canonical = serde_json::json!({
            "kind": format!("{:?}", req.kind),
            "grant": account.grant_id,
            "from": from_email,
            "to": req.to,
            "cc": req.cc,
            "bcc": req.bcc,
            "subject": req.subject,
            "body": req.body,
            "thread": external_thread_id,
            "replyMessage": reply_external_message_id,
            "archive": req.archive_after_send.unwrap_or(false),
            "tracking": req.tracking.unwrap_or(false),
            "draft": req.draft.as_ref().map(|d| (&d.local_id, &d.id, &d.revision)),
            "files": attachment_digests,
        });
        hex::encode(Sha256::digest(canonical.to_string().as_bytes()))
    };

    let job_payload = GmailSendJobPayload {
        provider: "gmail".to_string(),
        owner_scope: owner_scope.to_string(),
        app_id: app_id.to_string(),
        region: region.to_string(),
        account_id: account.grant_id.clone(),
        account_grant: account.grant_id.clone(),
        account_uuid: Some(account_uuid),
        auth_generation: Some(auth_gen),
        request_key: req.request_key.clone(),
        content_digest: content_digest.clone(),
        intent_digest: intent_digest.to_owned(),
        rfc_message_id,
        gmail_rfc_message_id: None,
        from_email: Some(from_email.clone()),
        recipient_emails: spec
            .to
            .iter()
            .chain(spec.cc.iter())
            .chain(spec.bcc.iter())
            .map(|(_, email)| email.to_ascii_lowercase())
            .collect(),
        raw_mime_b64,
        thread_id: external_thread_id.clone(),
        draft_id: draft_id.clone(),
        draft_revision,
        tracking_token_digest,
        auto_archive_thread_id: if req.archive_after_send.unwrap_or(false) {
            external_thread_id
        } else {
            None
        },
        frozen_inbox_message_ids,
        baseline_last_message_id,
        submission_phase: "pending".to_string(),
        auth_retry_used: false,
        gmail_message_id: None,
        gmail_thread_id: None,
        provider_message_id: None,
        provider_thread_id: None,
        sent_copy_confirmed_at: None,
        archive_error: None,
        reconcile_attempt: 0,
        query_error_count: 0,
    };

    let queue = BackgroundJobQueue::new(store.pool().clone(), SYSTEM_WORKSPACE_ID, "mail_send")
        .map_err(|_| "database_unavailable")?;
    let subject_ref = format!("mail/{}/{}", account.account_id, req.request_key);
    let mut payload_val = serde_json::to_value(&job_payload).map_err(|_| "invalid_mail_input")?;
    let run_at = if let Some(raw) = &req.scheduled_at {
        let crypto = state.crypto.as_ref().ok_or("database_unavailable")?;
        let scope = schedule_scope(
            crypto,
            owner_scope,
            app_id,
            region,
            &account.grant_id,
            account_uuid,
            auth_gen,
        );
        payload_val["scheduledSend"] = getrich_db::jobs::scheduled::metadata(
            &scope,
            serde_json::json!({
                "subject": &spec.subject,
                "to": spec.to.iter().map(|(_, address)| address).collect::<Vec<_>>(),
                "kind": req.kind,
                "fileCount": spec.attachments.iter().filter(|f| !f.is_inline).count(),
            }),
        );
        // PostgreSQL rechecks the window at commit, after any lock waits.
        JobTime::At(
            getrich_core::contracts::scheduled_send::instant(raw).ok_or("invalid_mail_input")?,
        )
    } else {
        JobTime::AfterSeconds(undo_seconds.max(0) as u32)
    };

    let admission_error = |error| match error {
        getrich_db::pool::DbError::Sqlx(sqlx::Error::Database(err))
            if err.constraint() == Some("scheduled_send_window") =>
        {
            "invalid_mail_input"
        }
        _ => "database_unavailable",
    };
    let outcome = if let Some(ref draft) = req.draft {
        let local_draft_id = Uuid::parse_str(&draft.local_id).map_err(|_| "invalid_mail_input")?;
        let source = getrich_db::jobs::MailDraftSendSource {
            owner_scope: owner_scope.to_string(),
            app_id: app_id.to_string(),
            region: region.to_string(),
            grant_ref: account.grant_id.clone(),
            local_draft_id,
            provider_draft_id: draft.id.clone(),
            provider_revision: draft.revision.clone(),
        };
        // Even a text-only retry may have disposable generated parts left
        // behind by a crashed preparation. Fence/clear them in admission,
        // without touching the user's staged draft files.
        let staged = getrich_db::jobs::MailDraftStagedBinding {
            workspace_id: ws,
            account_id: account_uuid,
            auth_generation: i64::from(auth_gen),
            staged_ids: staged_draft_ids
                .as_ref()
                .map(|(_, ids)| ids.clone())
                .unwrap_or_default(),
        };
        queue
            .enqueue_mail_from_draft_with_staged(
                &source,
                &subject_ref,
                &req.request_key,
                run_at,
                &payload_val,
                Some(&staged),
            )
            .await
            .map_err(admission_error)?
            .ok_or("mail_draft_conflict")?
    } else {
        queue
            .enqueue_with_payload(
                "mail.send",
                &subject_ref,
                &req.request_key,
                run_at,
                12,
                Some(&payload_val),
            )
            .await
            .map_err(admission_error)?
    };

    if !outcome.created {
        let same_job = outcome.job.payload.as_ref().is_some_and(|p| {
            p.get("owner_scope").and_then(|v| v.as_str()) == Some(owner_scope)
                && p.get("account_id").and_then(|v| v.as_str()) == Some(account.grant_id.as_str())
                && p.get("app_id").and_then(|v| v.as_str()) == Some(app_id)
                && p.get("region").and_then(|v| v.as_str()) == Some(region)
                && p.get("not_admitted").and_then(|v| v.as_bool()) != Some(true)
                && if let Some(digest) = p.get("intentDigest").and_then(|v| v.as_str()) {
                    digest == intent_digest
                } else {
                    p.get("contentDigest").and_then(|v| v.as_str()) == Some(content_digest.as_str())
                }
        });
        if !same_job {
            return Err("mail_send_conflict");
        }
    }

    Ok((outcome.job, outcome.created))
}

#[cfg(test)]
#[test]
fn outbound_reply_mime_preserves_attribution_and_quote_depth() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let mut previous = String::new();
    for depth in 0..=2 {
        let mut html =
            format!("<div dir=\"ltr\"><p>Message {depth}</p><div>Signature {depth}</div></div>");
        if depth > 0 {
            html.push_str(&format!(r#"<br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Tue, Jan 5, 2027 at 9:15 AM Sender &lt;<a href="mailto:s@example.test">s@example.test</a>&gt; wrote:<br></div><blockquote class="gmail_quote">{previous}</blockquote></div>"#));
        }
        previous = html.clone();
        let text = reply_text(&html);
        insert_tracking_pixel(
            &mut html,
            r#"<img src="https://example.test/pixel">"#,
            depth > 0,
        );
        let parent = (depth > 0).then(|| format!("<m{}@example.test>", depth - 1));
        let refs = (depth > 0).then(|| {
            (0..depth)
                .map(|i| format!("<m{i}@example.test>"))
                .collect::<Vec<_>>()
                .join(" ")
        });
        let (raw, encoded) = build_outbound_mime(&OutboundMimeSpec {
            from_email: "s@example.test".into(),
            from_name: None,
            to: vec![(None, "t@example.test".into())],
            cc: vec![],
            bcc: vec![],
            reply_to: None,
            subject: "Fixture".into(),
            body_html: html.clone(),
            body_text: text,
            rfc_message_id: format!("m{depth}@example.test"),
            in_reply_to: parent.clone(),
            references: refs.clone(),
            attachments: vec![],
        })
        .unwrap();
        assert_eq!(decode_base64url(&encoded).unwrap(), raw);
        let mime = String::from_utf8(raw).unwrap();
        let part = |kind| {
            let encoded = mime
                .split_once(&format!("Content-Type: text/{kind};"))
                .unwrap()
                .1
                .split_once("\r\n\r\n")
                .unwrap()
                .1
                .split_once("\r\n--")
                .unwrap()
                .0;
            String::from_utf8(STANDARD.decode(encoded.replace("\r\n", "")).unwrap()).unwrap()
        };
        assert_eq!(part("html"), html);
        let plain = part("plain");
        assert!(plain.starts_with(&format!("Message {depth}")));
        assert!(!plain.contains("pixel"));
        if let Some(parent) = parent {
            assert!(mime.contains(&format!("In-Reply-To: {parent}\r\n")));
            assert!(mime.contains(&format!("References: {}\r\n", refs.unwrap())));
            assert!(html.ends_with("</blockquote></div>"));
            assert!(
                plain.contains("\r\nOn Tue, Jan 5, 2027 at 9:15 AM Sender <s@example.test> wrote:")
            );
            for i in 0..depth {
                let prefix = "> ".repeat(depth - i);
                assert!(
                    plain.contains(&format!("\r\n{prefix}Message {i}")),
                    "{plain}"
                );
                assert!(
                    plain.contains(&format!("\r\n{prefix}Signature {i}")),
                    "{plain}"
                );
            }
        } else {
            assert!(!mime.contains("In-Reply-To:") && !mime.contains("References:"));
        }
    }
    assert_eq!(reply_text("<blockquote>Editorial</blockquote>"), None);
}

#[cfg(test)]
#[test]
fn reply_text_preserves_sibling_and_deep_quotes_beyond_32() {
    let wrap = |text: &str| {
        format!(
            r#"<div class="gmail_quote"><div class="gmail_attr">Sender wrote:</div><blockquote class="gmail_quote">{text}</blockquote></div>"#
        )
    };
    let siblings = (0..40)
        .map(|n| wrap(&format!("item-{n}")))
        .collect::<String>();
    let plain = reply_text(&wrap(&siblings)).unwrap();
    assert_eq!(
        plain.lines().filter(|s| s.starts_with("> > item-")).count(),
        40
    );
    let deep = (0..40).fold("oldest".to_owned(), |body, _| wrap(&body));
    assert!(
        reply_text(&deep)
            .unwrap()
            .ends_with(&format!("{}oldest", "> ".repeat(40)))
    );
    let over_budget = (0..8).fold("x".repeat(600_000), |body, _| wrap(&body));
    assert!(reply_text(&over_budget).is_none());
    assert!(reply_text(&wrap(&"x".repeat(1024 * 1024))).is_none());
}

#[cfg(test)]
mod recipient_normalization_tests {
    use super::*;
    use getrich_core::contracts::MailSendRecipient;
    fn r(email: &str) -> MailSendRecipient {
        MailSendRecipient {
            email: email.into(),
            name: None,
        }
    }
    #[test]
    fn recipients_keep_to_priority_and_distinct_aliases_without_exposing_bcc() {
        let (to, cc, bcc) = normalized_send_recipients(
            &[r("customer@example.test"), r("CUSTOMER@example.test")],
            &[r("Customer@example.test"), r("customer+proof@example.test")],
            &[r("hidden@example.test"), r("HIDDEN@example.test")],
        )
        .unwrap();
        assert_eq!(to.len(), 1);
        assert_eq!(cc, vec![(None, "customer+proof@example.test".into())]);
        assert_eq!(bcc.len(), 1);
        assert_eq!(
            normalized_send_recipients(
                &[r("customer@example.test")],
                &[],
                &[r("CUSTOMER@example.test")]
            ),
            Err("mail_recipient_visibility_conflict")
        );
        assert_eq!(
            normalized_send_recipients(
                &[r("other@example.test")],
                &[r("Cc@example.test")],
                &[r("cc@example.test")]
            ),
            Err("mail_recipient_visibility_conflict")
        );
    }
}

#[cfg(test)]
mod request_401_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn only_definite_http_401_gets_one_application_retry() {
        for (status, uncertain, successes, expected_calls, expected_refreshes) in [
            (401, false, true, 2, 1),
            (401, false, false, 2, 1),
            (401, true, false, 1, 0),
            (403, false, false, 1, 0),
            (429, false, false, 1, 0),
            (503, false, false, 1, 0),
        ] {
            let calls = AtomicUsize::new(0);
            let refreshes = AtomicUsize::new(0);
            let result = retry_definite_unauthorized(
                "old".into(),
                |token| {
                    let n = calls.fetch_add(1, Ordering::SeqCst);
                    async move {
                        if n == 1 && successes {
                            assert_eq!(token, "fresh");
                            Ok(())
                        } else {
                            let mut e =
                                GmailError::new(GmailErrorKind::Unavailable, "fixture", "fixture");
                            e.status = Some(status);
                            e.uncertain_submission = uncertain;
                            Err(e)
                        }
                    }
                },
                || {
                    refreshes.fetch_add(1, Ordering::SeqCst);
                    async { Ok("fresh".into()) }
                },
            )
            .await;
            assert_eq!(result.is_ok(), successes);
            assert_eq!(calls.load(Ordering::SeqCst), expected_calls);
            assert_eq!(refreshes.load(Ordering::SeqCst), expected_refreshes);
        }
    }
}

#[cfg(test)]
mod trash_planning_tests {
    use super::*;

    fn target(id: &str, labels: &[&str]) -> ActionMessageTarget {
        ActionMessageTarget {
            external_message_id: id.into(),
            folder: "archive".into(),
            unread: false,
            starred: false,
            label_ids: labels.iter().map(|label| (*label).to_owned()).collect(),
        }
    }

    fn planned(messages: &[ActionMessageTarget], trashed: bool) -> Vec<(String, bool, bool)> {
        plan_trash_steps(messages, trashed)
            .into_iter()
            .map(|step| match step {
                MutationStep::Trash {
                    id,
                    trashed,
                    restore_inbox,
                } => (id, trashed, restore_inbox),
                _ => panic!("unexpected step"),
            })
            .collect()
    }

    #[test]
    fn restore_targets_inbox_without_relabeling_sent_siblings_or_drafts() {
        let members = [
            target("incoming", &["TRASH", "IMPORTANT"]),
            target("outgoing", &["TRASH", "SENT"]),
            target("draft", &["TRASH", "DRAFT"]),
            target("already-inbox", &["INBOX"]),
        ];
        assert_eq!(
            planned(&members, false),
            [
                ("incoming".into(), false, true),
                ("outgoing".into(), false, false),
            ]
        );
        assert_eq!(
            planned(&members, true),
            [("already-inbox".into(), true, false),]
        );
    }

    #[test]
    fn explicit_restore_of_only_sent_members_uses_one_inbox_representative() {
        let sent = [
            target("sent-1", &["TRASH", "SENT"]),
            target("sent-2", &["TRASH", "SENT"]),
        ];
        assert_eq!(
            planned(&sent, false),
            [
                ("sent-1".into(), false, false),
                ("sent-2".into(), false, true),
            ]
        );
        let mut mixed = sent.to_vec();
        mixed.push(target("already-inbox", &["INBOX"]));
        assert_eq!(
            planned(&mixed, false),
            [
                ("sent-1".into(), false, false),
                ("sent-2".into(), false, false),
            ]
        );
    }

    #[test]
    fn already_durable_legacy_restore_intent_remains_decodable() {
        let step: MutationStep = serde_json::from_value(serde_json::json!({
            "kind": "trash", "id": "legacy", "trashed": false,
        }))
        .unwrap();
        assert!(matches!(
            step,
            MutationStep::Trash {
                trashed: false,
                restore_inbox: false,
                ..
            }
        ));
    }
}
