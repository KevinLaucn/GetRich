pub mod dsn;
pub mod mime;
pub mod oauth;
mod other_contacts;
pub mod quota;
pub mod types;

#[cfg(test)]
mod tests;

use std::time::{Duration, SystemTime};

use reqwest::Client;
use reqwest::redirect::Policy;
use serde::de::DeserializeOwned;

use self::oauth::GoogleJwksCache;
use self::quota::{GmailQuotaLimiter, GmailQuotaMethod, GmailRequestPriority};
use self::types::{
    AttachmentResource, BatchModifyMessagesRequest, DraftListResponse, DraftMessagePayload,
    DraftResource, GmailError, GmailErrorKind, GmailLabel, HistoryListResponse, ListLabelsResponse,
    ListMessagesResponse, ListSendAsResponse, MessageResource, ModifyLabelsRequest,
    SendMessageRequest, ThreadResource, WatchRequest, WatchResponse,
};

pub use self::dsn::{DsnFailureKind, ParsedDsnRecipient, ParsedDsnReport, parse_dsn_message};

pub use self::mime::{
    AttachmentSource, OutboundAttachment, OutboundMimeSpec, ParsedAddress, ParsedAttachment,
    ParsedGmailMessage, build_outbound_mime, decode_base64url, find_inline_part_bytes,
    normalize_rfc_message_id, parse_gmail_message, resolve_attachment_source,
};
pub use self::oauth::{
    GooglePubSubJwtClaims, PkceChallenge, build_authorization_url, exchange_code, fetch_userinfo,
    generate_pkce_challenge, refresh_access_token, revoke_token,
};
pub use self::quota::{GmailQuotaLimiter as QuotaLimiter, GmailRequestPriority as RequestPriority};
pub use self::types::{
    GMAIL_REQUIRED_SCOPES, GmailPushPayload, GmailSettings, GmailUserProfile, PubSubPushEnvelope,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

fn gmail_draft_resource_url(
    settings: &GmailSettings,
    draft_id: &str,
) -> Result<url::Url, GmailError> {
    let invalid = || {
        GmailError::new(
            GmailErrorKind::InvalidResponse,
            "invalid_response",
            "Invalid Gmail drafts endpoint or identifier",
        )
    };
    if draft_id.is_empty() || draft_id == "." || draft_id == ".." {
        return Err(invalid());
    }
    let mut url = url::Url::parse(&format!(
        "{}/users/me/drafts",
        settings.endpoints().gmail_api_base
    ))
    .map_err(|_| invalid())?;
    url.path_segments_mut()
        .map_err(|_| invalid())?
        .push(draft_id);
    Ok(url)
}

#[derive(Debug, Clone, Default)]
pub struct ListMessagesParams<'a> {
    pub query: Option<&'a str>,
    pub label_ids: &'a [&'a str],
    pub max_results: u32,
    pub page_token: Option<&'a str>,
    pub include_spam_trash: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct ListHistoryParams<'a> {
    pub start_history_id: u64,
    pub page_token: Option<&'a str>,
    pub max_results: u32,
}

#[derive(Clone)]
pub struct GmailClient {
    inner: Client,
    /// Sending crosses an irreversible external submission boundary and must
    /// never be retried or redirected automatically at the HTTP transport layer.
    send_client: Client,
    quota: GmailQuotaLimiter,
    jwks: GoogleJwksCache,
    other_contacts: other_contacts::OtherContactsCache,
}

impl std::fmt::Debug for GmailClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GmailClient").finish_non_exhaustive()
    }
}

impl Default for GmailClient {
    fn default() -> Self {
        Self::new()
    }
}

impl GmailClient {
    pub fn new() -> Self {
        let inner = crate::http_client_builder()
            .timeout(REQUEST_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(Policy::none())
            // Retry decisions belong to callers, including the durable send
            // and mutation schedulers, not this shared HTTP client.
            .retry(reqwest::retry::never())
            .build()
            .expect("Gmail HTTP client initialization");
        let send_client = crate::http_client_builder()
            .timeout(REQUEST_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(Policy::none())
            // Reqwest otherwise allows automatic retries of protocol NACKs.
            // An armed submission fence must not replay its HTTP request.
            .retry(reqwest::retry::never())
            .build()
            .expect("Gmail send HTTP client initialization");
        Self {
            inner,
            send_client,
            quota: GmailQuotaLimiter::new(),
            jwks: GoogleJwksCache::new(),
            other_contacts: Default::default(),
        }
    }

    pub fn http(&self) -> &Client {
        &self.inner
    }

    pub fn quota(&self) -> &GmailQuotaLimiter {
        &self.quota
    }

    /// Gmail's HTTP/1.1 edge requires an explicit zero-length body for
    /// bodyless POST methods (otherwise it can reject the request with 411).
    fn empty_post(&self, url: &str, access_token: &str) -> reqwest::RequestBuilder {
        self.inner
            .post(url)
            .header(reqwest::header::CONTENT_LENGTH, "0")
            .bearer_auth(access_token)
    }

    /// Small token-budget waits are fine; provider cooldowns are handed
    /// back to the caller's durable scheduler instead of parking a worker.
    async fn acquire_request(
        &self,
        mailbox_key: &str,
        method: GmailQuotaMethod,
        priority: GmailRequestPriority,
    ) -> Result<quota::GmailInflightPermit, GmailError> {
        let start = std::time::Instant::now();
        loop {
            match self.quota.try_acquire_permit(mailbox_key, method, priority) {
                Ok(permit) => return Ok(permit),
                Err(wait) if start.elapsed().saturating_add(wait) <= Duration::from_secs(2) => {
                    tokio::time::sleep(wait).await
                }
                Err(wait) => {
                    let mut err = GmailError::new(
                        GmailErrorKind::RateLimited,
                        "provider_limit",
                        "Gmail quota admission deferred",
                    );
                    err.retry_after = Some(wait);
                    return Err(err);
                }
            }
        }
    }

    pub async fn verify_pubsub_jwt(
        &self,
        settings: &GmailSettings,
        bearer_token: &str,
        expected_audience: &str,
        expected_service_account_email: &str,
    ) -> Result<GooglePubSubJwtClaims, GmailError> {
        let endpoints = settings.endpoints();
        self.jwks
            .verify_pubsub_jwt(
                &self.inner,
                &endpoints.oauth_certs_url,
                bearer_token,
                expected_audience,
                expected_service_account_email,
            )
            .await
    }

    pub async fn get_profile(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        priority: GmailRequestPriority,
    ) -> Result<GmailUserProfile, GmailError> {
        let _permit = self
            .acquire_request(mailbox_key, GmailQuotaMethod::UsersGetProfile, priority)
            .await?;
        let url = format!("{}/users/me/profile", settings.endpoints().gmail_api_base);
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn list_send_as(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        priority: GmailRequestPriority,
    ) -> Result<ListSendAsResponse, GmailError> {
        let _permit = self
            .acquire_request(mailbox_key, GmailQuotaMethod::SendAsList, priority)
            .await?;
        let url = format!(
            "{}/users/me/settings/sendAs",
            settings.endpoints().gmail_api_base
        );
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn list_labels(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        priority: GmailRequestPriority,
    ) -> Result<Vec<GmailLabel>, GmailError> {
        let _permit = self
            .acquire_request(mailbox_key, GmailQuotaMethod::LabelsList, priority)
            .await?;
        let url = format!("{}/users/me/labels", settings.endpoints().gmail_api_base);
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        let parsed: ListLabelsResponse = self.decode_response(mailbox_key, res, false).await?;
        Ok(parsed.labels)
    }

    pub async fn list_messages(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        params_in: ListMessagesParams<'_>,
        priority: GmailRequestPriority,
    ) -> Result<ListMessagesResponse, GmailError> {
        let _permit = self
            .acquire_request(mailbox_key, GmailQuotaMethod::MessagesList, priority)
            .await?;
        let url = format!("{}/users/me/messages", settings.endpoints().gmail_api_base);
        let mut params: Vec<(&str, String)> = vec![
            (
                "maxResults",
                params_in.max_results.clamp(1, 500).to_string(),
            ),
            ("includeSpamTrash", params_in.include_spam_trash.to_string()),
        ];
        if let Some(q) = params_in.query.filter(|s| !s.trim().is_empty()) {
            params.push(("q", q.to_string()));
        }
        for label in params_in.label_ids {
            params.push(("labelIds", (*label).to_string()));
        }
        if let Some(token) = params_in.page_token.filter(|s| !s.is_empty()) {
            params.push(("pageToken", token.to_string()));
        }
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .query(&params)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn get_message(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        message_id: &str,
        format: &str,
        priority: GmailRequestPriority,
    ) -> Result<MessageResource, GmailError> {
        let method = match format {
            "minimal" | "metadata" => GmailQuotaMethod::MessagesGetMinimal,
            _ => GmailQuotaMethod::MessagesGetFull,
        };
        let _permit = self.acquire_request(mailbox_key, method, priority).await?;
        let url = format!(
            "{}/users/me/messages/{message_id}",
            settings.endpoints().gmail_api_base
        );
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .query(&[("format", format)])
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    /// Fetch current label state without loading MIME or attachment bytes.
    /// Gmail may omit historyId in minimal format: the caller must then fetch
    /// a full resource rather than deriving a version from the event hint.
    pub async fn get_message_label_snapshot(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        message_id: &str,
        priority: GmailRequestPriority,
    ) -> Result<types::MessageLabelSnapshot, GmailError> {
        let url = format!(
            "{}/users/me/messages/{message_id}",
            settings.endpoints().gmail_api_base
        );
        for format in ["minimal", "metadata"] {
            let _permit = self
                .acquire_request(mailbox_key, GmailQuotaMethod::MessagesGetMinimal, priority)
                .await?;
            let res = self
                .inner
                .get(&url)
                .bearer_auth(access_token)
                .query(&[("format", format), ("fields", "id,historyId,labelIds")])
                .send()
                .await
                .map_err(|e| transport_error(e, false))?;
            let snapshot: types::MessageLabelSnapshot =
                self.decode_response(mailbox_key, res, false).await?;
            // The minimal format officially may omit historyId; try metadata
            // with explicit fields before the costly full MIME fallback.
            if format == "metadata"
                || snapshot.id != message_id
                || (snapshot.history_id.is_some() && snapshot.label_ids.is_some())
            {
                return Ok(snapshot);
            }
        }
        unreachable!("minimal/metadata loop always returns on the final request")
    }

    pub async fn get_attachment(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        message_id: &str,
        attachment_id: &str,
        priority: GmailRequestPriority,
    ) -> Result<AttachmentResource, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::MessagesAttachmentsGet,
                priority,
            )
            .await?;
        let url = format!(
            "{}/users/me/messages/{message_id}/attachments/{attachment_id}",
            settings.endpoints().gmail_api_base
        );
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn get_thread(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        thread_id: &str,
        format: &str,
        priority: GmailRequestPriority,
    ) -> Result<ThreadResource, GmailError> {
        let method = match format {
            "minimal" | "metadata" => GmailQuotaMethod::ThreadsGetMinimal,
            _ => GmailQuotaMethod::ThreadsGetFull,
        };
        let _permit = self.acquire_request(mailbox_key, method, priority).await?;
        let url = format!(
            "{}/users/me/threads/{thread_id}",
            settings.endpoints().gmail_api_base
        );
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .query(&[("format", format)])
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn list_history(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        params_in: ListHistoryParams<'_>,
        priority: GmailRequestPriority,
    ) -> Result<HistoryListResponse, GmailError> {
        let cooldown_gen = self
            .acquire_request(mailbox_key, GmailQuotaMethod::HistoryList, priority)
            .await?;
        let url = format!("{}/users/me/history", settings.endpoints().gmail_api_base);
        let mut params = vec![
            ("startHistoryId", params_in.start_history_id.to_string()),
            (
                "maxResults",
                params_in.max_results.clamp(1, 500).to_string(),
            ),
        ];
        if let Some(token) = params_in.page_token.filter(|s| !s.is_empty()) {
            params.push(("pageToken", token.to_string()));
        }
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .query(&params)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response_with_gen(
            mailbox_key,
            res,
            false,
            GmailEndpointKind::HistoryList,
            cooldown_gen.generation(),
        )
        .await
    }

    pub async fn watch(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        topic_name: &str,
    ) -> Result<WatchResponse, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::UsersWatch,
                GmailRequestPriority::BackgroundSync,
            )
            .await?;
        let url = format!("{}/users/me/watch", settings.endpoints().gmail_api_base);
        let body = WatchRequest {
            topic_name: topic_name.to_string(),
            label_ids: Vec::new(),
            label_filter_behavior: None,
        };
        let res = self
            .inner
            .post(&url)
            .bearer_auth(access_token)
            .json(&body)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn stop_watch(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
    ) -> Result<(), GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::UsersStop,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = format!("{}/users/me/stop", settings.endpoints().gmail_api_base);
        let res = self
            .empty_post(&url, access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        let status = res.status().as_u16();
        if (200..300).contains(&status) {
            Ok(())
        } else {
            Err(self
                .map_http_error(mailbox_key, res, false, GmailEndpointKind::Standard)
                .await)
        }
    }

    pub async fn modify_message_labels(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        message_id: &str,
        add_labels: &[&str],
        remove_labels: &[&str],
    ) -> Result<MessageResource, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::MessagesModify,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = format!(
            "{}/users/me/messages/{message_id}/modify",
            settings.endpoints().gmail_api_base
        );
        let payload = ModifyLabelsRequest {
            add_label_ids: add_labels.iter().map(|s| (*s).to_string()).collect(),
            remove_label_ids: remove_labels.iter().map(|s| (*s).to_string()).collect(),
        };
        let res = self
            .inner
            .post(&url)
            .bearer_auth(access_token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn batch_modify_messages(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        message_ids: &[String],
        add_labels: &[&str],
        remove_labels: &[&str],
    ) -> Result<(), GmailError> {
        if message_ids.is_empty() || (add_labels.is_empty() && remove_labels.is_empty()) {
            return Ok(());
        }
        let url = format!(
            "{}/users/me/messages/batchModify",
            settings.endpoints().gmail_api_base
        );
        for chunk in message_ids.chunks(1000) {
            let cooldown_gen = self
                .acquire_request(
                    mailbox_key,
                    GmailQuotaMethod::MessagesBatchModify,
                    GmailRequestPriority::Interactive,
                )
                .await?;
            let payload = BatchModifyMessagesRequest {
                ids: chunk.to_vec(),
                add_label_ids: add_labels.iter().map(|s| (*s).to_string()).collect(),
                remove_label_ids: remove_labels.iter().map(|s| (*s).to_string()).collect(),
            };
            let res = self
                .inner
                .post(&url)
                .bearer_auth(access_token)
                .json(&payload)
                .send()
                .await
                .map_err(|e| transport_error(e, false))?;
            let status = res.status().as_u16();
            if (200..300).contains(&status) {
                self.quota
                    .clear_cooldown_if_unmodified(mailbox_key, cooldown_gen.generation())
                    .await;
            } else {
                return Err(self
                    .map_http_error(mailbox_key, res, false, GmailEndpointKind::Standard)
                    .await);
            }
        }
        Ok(())
    }

    pub async fn trash_message(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        message_id: &str,
    ) -> Result<MessageResource, GmailError> {
        let cooldown_gen = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::MessagesTrash,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = format!(
            "{}/users/me/messages/{message_id}/trash",
            settings.endpoints().gmail_api_base
        );
        let res = self
            .empty_post(&url, access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response_with_gen(
            mailbox_key,
            res,
            false,
            GmailEndpointKind::Standard,
            cooldown_gen.generation(),
        )
        .await
    }

    pub async fn untrash_message(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        message_id: &str,
    ) -> Result<MessageResource, GmailError> {
        let cooldown_gen = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::MessagesUntrash,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = format!(
            "{}/users/me/messages/{message_id}/untrash",
            settings.endpoints().gmail_api_base
        );
        let res = self
            .empty_post(&url, access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response_with_gen(
            mailbox_key,
            res,
            false,
            GmailEndpointKind::Standard,
            cooldown_gen.generation(),
        )
        .await
    }

    pub async fn trash_thread(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        thread_id: &str,
    ) -> Result<ThreadResource, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::ThreadsTrash,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = format!(
            "{}/users/me/threads/{thread_id}/trash",
            settings.endpoints().gmail_api_base
        );
        let res = self
            .empty_post(&url, access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn untrash_thread(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        thread_id: &str,
    ) -> Result<ThreadResource, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::ThreadsUntrash,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = format!(
            "{}/users/me/threads/{thread_id}/untrash",
            settings.endpoints().gmail_api_base
        );
        let res = self
            .empty_post(&url, access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    /// Reserve a send permit before the durable submission boundary.
    pub async fn admit_send(&self, mailbox_key: &str) -> Result<u64, Duration> {
        self.quota
            .try_acquire(
                mailbox_key,
                GmailQuotaMethod::MessagesSend,
                GmailRequestPriority::Send,
            )
            .await
    }

    /// Submit the approved MIME using a quota permit already acquired before
    /// arming the fence; never sleep between the fence and the network call.
    /// The optional draft ID consumes the draft in the same request as raw MIME.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_admitted(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        draft_id: Option<&str>,
        raw_base64url: &str,
        thread_id: Option<&str>,
        generation: u64,
    ) -> Result<MessageResource, GmailError> {
        let (path, payload) = if let Some(id) = draft_id {
            (
                "drafts/send",
                serde_json::json!({"id":id,"message":DraftMessagePayload {
                    raw:raw_base64url.to_string(), thread_id:thread_id.map(str::to_string)
                }}),
            )
        } else {
            (
                "messages/send",
                serde_json::json!(SendMessageRequest {
                    raw: raw_base64url.to_string(),
                    thread_id: thread_id.map(str::to_string)
                }),
            )
        };
        let url = format!("{}/users/me/{path}", settings.endpoints().gmail_api_base);
        let response = self
            .send_client
            .post(url)
            .bearer_auth(access_token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| transport_error(e, true))?;
        self.decode_response_with_gen(
            mailbox_key,
            response,
            true,
            GmailEndpointKind::Standard,
            generation,
        )
        .await
    }

    pub async fn create_draft(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        raw_base64url: &str,
        thread_id: Option<&str>,
    ) -> Result<DraftResource, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::DraftsCreate,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = format!("{}/users/me/drafts", settings.endpoints().gmail_api_base);
        let payload = serde_json::json!({
            "message": DraftMessagePayload {
                raw: raw_base64url.to_string(),
                thread_id: thread_id.map(str::to_string),
            }
        });
        let res = self
            .inner
            .post(&url)
            .bearer_auth(access_token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn update_draft(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        draft_id: &str,
        raw_base64url: &str,
        thread_id: Option<&str>,
    ) -> Result<DraftResource, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::DraftsUpdate,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = gmail_draft_resource_url(settings, draft_id)?;
        let payload = serde_json::json!({
            "message": DraftMessagePayload {
                raw: raw_base64url.to_string(),
                thread_id: thread_id.map(str::to_string),
            }
        });
        let res = self
            .inner
            .put(url)
            .bearer_auth(access_token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn get_draft(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        draft_id: &str,
    ) -> Result<DraftResource, GmailError> {
        let mut draft = self
            .get_draft_format(settings, mailbox_key, access_token, draft_id, "full")
            .await?;
        if let Some(message) = draft.message.as_mut() {
            self.hydrate_external_body(
                settings,
                mailbox_key,
                access_token,
                message,
                GmailRequestPriority::Interactive,
            )
            .await?;
        }
        Ok(draft)
    }

    /// List rows need headers, not body bytes or an inferred revision.
    pub async fn get_draft_metadata(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        draft_id: &str,
    ) -> Result<DraftResource, GmailError> {
        self.get_draft_format(settings, mailbox_key, access_token, draft_id, "metadata")
            .await
    }

    async fn get_draft_format(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        draft_id: &str,
        format: &str,
    ) -> Result<DraftResource, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                if format == "metadata" {
                    GmailQuotaMethod::DraftsGetMetadata
                } else {
                    GmailQuotaMethod::DraftsGet
                },
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = gmail_draft_resource_url(settings, draft_id)?;
        let res = self
            .inner
            .get(url)
            .bearer_auth(access_token)
            .query(&[("format", format)])
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    /// A Gmail text/plain or text/html body can be stored in an attachment.
    /// Recover the original encoded bytes into the MIME part, retaining its
    /// Content-Type/charset. Never turn an unavailable body into empty text.
    pub async fn hydrate_external_body(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        message: &mut MessageResource,
        priority: GmailRequestPriority,
    ) -> Result<(), GmailError> {
        fn install(part: &mut types::MessagePart, mime: &str, id: &str, data: &str) -> usize {
            let mut count = 0;
            if part
                .mime_type
                .as_deref()
                .is_some_and(|v| v.eq_ignore_ascii_case(mime))
                && let Some(body) = part.body.as_mut()
                && body.attachment_id.as_deref() == Some(id)
            {
                body.data = Some(data.to_owned());
                body.attachment_id = None;
                count += 1;
            }
            count
                + part
                    .parts
                    .iter_mut()
                    .map(|sub| install(sub, mime, id, data))
                    .sum::<usize>()
        }
        let invalid = || {
            GmailError::new(
                GmailErrorKind::InvalidResponse,
                "invalid_response",
                "Gmail message body unavailable or malformed",
            )
        };
        let parsed = parse_gmail_message(message);
        if parsed.body_parse_error {
            return Err(invalid());
        }
        const HYDRATE_BODY_BUDGET: Duration = Duration::from_secs(20);
        let deadline = tokio::time::Instant::now() + HYDRATE_BODY_BUDGET;
        for (mime, id) in parsed.external_body_parts {
            let attachment = tokio::time::timeout_at(
                deadline,
                self.get_attachment(
                    settings,
                    mailbox_key,
                    access_token,
                    &message.id,
                    &id,
                    priority,
                ),
            )
            .await
            .map_err(|_| {
                GmailError::new(
                    GmailErrorKind::TransportTimeout,
                    "provider_unavailable",
                    "External message body hydration exceeded hard deadline",
                )
            })?
            .map_err(|err| {
                if err.kind == GmailErrorKind::NotFound {
                    invalid()
                } else {
                    err
                }
            })?;
            let data = attachment.data.as_deref().ok_or_else(invalid)?;
            let bytes = decode_base64url(data).ok_or_else(invalid)?;
            if attachment
                .size
                .is_some_and(|n| n >= 0 && n as usize != bytes.len())
            {
                return Err(invalid());
            }
            if message
                .payload
                .as_mut()
                .is_none_or(|p| install(p, &mime, &id, data) != 1)
            {
                return Err(invalid());
            }
        }
        let parsed = parse_gmail_message(message);
        if parsed.body_parse_error || !parsed.external_body_parts.is_empty() {
            return Err(invalid());
        }
        Ok(())
    }

    pub async fn list_drafts(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        page_token: Option<&str>,
        query: Option<&str>,
        max_results: Option<u32>,
    ) -> Result<DraftListResponse, GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::DraftsList,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = format!("{}/users/me/drafts", settings.endpoints().gmail_api_base);
        let mut params: Vec<(&str, String)> = Vec::new();
        if let Some(token) = page_token {
            params.push(("pageToken", token.to_string()));
        }
        if let Some(q) = query {
            params.push(("q", q.to_string()));
        }
        if let Some(max) = max_results {
            params.push(("maxResults", max.to_string()));
        }
        let res = self
            .inner
            .get(&url)
            .bearer_auth(access_token)
            .query(&params)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        self.decode_response(mailbox_key, res, false).await
    }

    pub async fn delete_draft(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        draft_id: &str,
    ) -> Result<(), GmailError> {
        let _permit = self
            .acquire_request(
                mailbox_key,
                GmailQuotaMethod::DraftsDelete,
                GmailRequestPriority::Interactive,
            )
            .await?;
        let url = gmail_draft_resource_url(settings, draft_id)?;
        let res = self
            .inner
            .delete(url)
            .bearer_auth(access_token)
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        let status = res.status().as_u16();
        if (200..300).contains(&status) || status == 404 {
            Ok(())
        } else {
            Err(self
                .map_http_error(mailbox_key, res, false, GmailEndpointKind::Standard)
                .await)
        }
    }

    /// Reconciles an uncertain send by searching for a unique message in SENT
    /// carrying the exact `rfc822msgid:<id>` header.
    pub async fn find_sent_message_by_rfc_msgid(
        &self,
        settings: &GmailSettings,
        mailbox_key: &str,
        access_token: &str,
        rfc_message_id: &str,
    ) -> Result<Option<MessageResource>, GmailError> {
        let clean = rfc_message_id.trim().trim_matches(|c| c == '<' || c == '>');
        let query = format!("rfc822msgid:<{clean}>");
        let list = self
            .list_messages(
                settings,
                mailbox_key,
                access_token,
                ListMessagesParams {
                    query: Some(&query),
                    label_ids: &["SENT"],
                    max_results: 2,
                    page_token: None,
                    include_spam_trash: true,
                },
                GmailRequestPriority::Interactive,
            )
            .await?;

        if list.messages.len() > 1 || list.next_page_token.is_some() {
            return Err(GmailError::new(
                GmailErrorKind::InvalidResponse,
                "invalid_response",
                "Multiple Gmail messages matched unique rfc822msgid",
            ));
        }
        let Some(mref) = list.messages.into_iter().next() else {
            return Ok(None);
        };
        let msg = self
            .get_message(
                settings,
                mailbox_key,
                access_token,
                &mref.id,
                "metadata",
                GmailRequestPriority::Interactive,
            )
            .await?;
        let has_sent_label = msg.label_ids.iter().any(|l| l == "SENT");
        let header_matches = msg
            .payload
            .as_ref()
            .and_then(|p| {
                p.headers
                    .iter()
                    .find(|h| h.name.eq_ignore_ascii_case("Message-ID"))
            })
            .map(|h| h.value.trim().trim_matches(|c| c == '<' || c == '>'))
            == Some(clean);
        if !has_sent_label || !header_matches {
            return Ok(None);
        }
        Ok(Some(msg))
    }

    // People API has its own quota. Do not feed optional avatar requests into
    // the Gmail mail/send cooldown state. The read-only scopes are optional.
    pub async fn warm_contact_picture_search(
        &self,
        settings: &GmailSettings,
        access_token: &str,
    ) -> Result<(), GmailError> {
        self.fetch_people_search(settings, access_token, "").await?;
        Ok(())
    }

    pub async fn lookup_contact_picture_url(
        &self,
        settings: &GmailSettings,
        access_token: &str,
        email: &str,
    ) -> Result<Option<String>, GmailError> {
        let target = email.trim().to_ascii_lowercase();
        if target.is_empty() {
            return Ok(None);
        }
        let parsed = self
            .fetch_people_search(settings, access_token, &target)
            .await?;
        Ok(extract_matching_person_photo(&parsed, &target))
    }

    async fn fetch_people_search(
        &self,
        settings: &GmailSettings,
        access_token: &str,
        query: &str,
    ) -> Result<PeopleSearchResponse, GmailError> {
        let endpoints = settings.endpoints();
        let base = endpoints.people_api_base.trim_end_matches('/');
        let url = reqwest::Url::parse_with_params(
            &format!("{base}/people:searchContacts"),
            &[
                ("query", query),
                ("readMask", "photos,emailAddresses"),
                ("pageSize", "10"),
            ],
        )
        .map_err(|_| {
            GmailError::new(
                GmailErrorKind::BadRequest,
                "invalid_mail_input",
                "Invalid People search URL",
            )
        })?;
        let res = self
            .inner
            .get(url)
            .bearer_auth(access_token)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|e| transport_error(e, false))?;
        let status = res.status().as_u16();
        if !(200..300).contains(&status) {
            let (kind, code) = match status {
                401 => (GmailErrorKind::AuthRevoked, "provider_auth"),
                403 => (GmailErrorKind::InsufficientScope, "provider_forbidden"),
                429 => (GmailErrorKind::RateLimited, "provider_limit"),
                _ => (GmailErrorKind::Unavailable, "provider_unavailable"),
            };
            let mut error = GmailError::new(kind, code, "People search failed");
            error.status = Some(status);
            return Err(error);
        }
        let body = crate::oauth::read_oauth_body(res).await.map_err(|_| {
            GmailError::new(
                GmailErrorKind::Unavailable,
                "provider_unavailable",
                "People response unavailable",
            )
        })?;
        serde_json::from_slice(&body).map_err(|_| {
            GmailError::new(
                GmailErrorKind::InvalidResponse,
                "invalid_response",
                "Invalid People response",
            )
        })
    }

    async fn decode_response<T: DeserializeOwned>(
        &self,
        mailbox_key: &str,
        res: reqwest::Response,
        is_send: bool,
    ) -> Result<T, GmailError> {
        let current_gen = self.quota.cooldown_gen(mailbox_key).await;
        self.decode_response_with_gen(
            mailbox_key,
            res,
            is_send,
            GmailEndpointKind::Standard,
            current_gen,
        )
        .await
    }

    async fn decode_response_with_gen<T: DeserializeOwned>(
        &self,
        mailbox_key: &str,
        res: reqwest::Response,
        is_send: bool,
        endpoint: GmailEndpointKind,
        cooldown_gen: u64,
    ) -> Result<T, GmailError> {
        let status = res.status().as_u16();
        if (200..300).contains(&status) {
            self.quota
                .clear_cooldown_if_unmodified(mailbox_key, cooldown_gen)
                .await;
            let text = res.text().await.map_err(|_| {
                let mut err = GmailError::new(
                    GmailErrorKind::InvalidResponse,
                    "invalid_response",
                    "Failed reading Gmail response body",
                );
                err.uncertain_submission = is_send;
                err
            })?;
            serde_json::from_str::<T>(&text).map_err(|e| {
                let mut err = GmailError::new(
                    GmailErrorKind::InvalidResponse,
                    "invalid_response",
                    format!("Malformed Gmail JSON response: {e}"),
                );
                err.uncertain_submission = is_send;
                err
            })
        } else {
            Err(self
                .map_http_error(mailbox_key, res, is_send, endpoint)
                .await)
        }
    }

    async fn map_http_error(
        &self,
        mailbox_key: &str,
        res: reqwest::Response,
        is_send: bool,
        endpoint: GmailEndpointKind,
    ) -> GmailError {
        let status = res.status().as_u16();
        let retry_after = res
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_retry_after);
        let body = res.text().await.unwrap_or_default();
        let reason = extract_google_error_reason(&body);
        let safe_detail = extract_safe_google_error_detail(&body, reason.as_deref());

        let (kind, code, uncertain) = match status {
            401 => (GmailErrorKind::AuthRevoked, "provider_auth", false),
            403 => match reason.as_deref() {
                Some("rateLimitExceeded")
                | Some("userRateLimitExceeded")
                | Some("quotaExceeded")
                | Some("dailyLimitExceeded")
                | Some("sharingRateLimitExceeded") => {
                    (GmailErrorKind::QuotaExceeded, "provider_limit", false)
                }
                Some("insufficientPermissions")
                | Some("insufficientScope")
                | Some("forbidden")
                | Some("domainPolicy")
                | Some("orgPolicy")
                | Some("accessNotConfigured") => {
                    (GmailErrorKind::InsufficientScope, "provider_auth", false)
                }
                _ => (
                    GmailErrorKind::InsufficientScope,
                    "provider_forbidden",
                    false,
                ),
            },
            404 => {
                if endpoint == GmailEndpointKind::HistoryList {
                    (GmailErrorKind::HistoryExpired, "mail_cursor_expired", false)
                } else {
                    (GmailErrorKind::NotFound, "provider_not_found", false)
                }
            }
            400 => (GmailErrorKind::BadRequest, "invalid_mail_input", false),
            411 => (
                GmailErrorKind::BadRequest,
                "provider_request_rejected",
                false,
            ),
            413 => (GmailErrorKind::PayloadTooLarge, "mail_size_limit", false),
            429 => (GmailErrorKind::RateLimited, "provider_limit", false),
            500..=599 => (GmailErrorKind::Unavailable, "provider_unavailable", is_send),
            _ => (GmailErrorKind::Unavailable, "provider_unavailable", is_send),
        };

        if matches!(
            kind,
            GmailErrorKind::RateLimited | GmailErrorKind::QuotaExceeded
        ) {
            let is_daily = reason.as_deref() == Some("dailyLimitExceeded");
            let is_app_quota = matches!(
                reason.as_deref(),
                Some("dailyLimitExceeded" | "quotaExceeded")
            );
            let default_secs = if is_daily { 900 } else { 15 };
            let cooldown = retry_after.unwrap_or_else(|| Duration::from_secs(default_secs));
            self.quota.note_rate_limit(mailbox_key, cooldown).await;
            if is_app_quota {
                self.quota.note_app_rate_limit(cooldown).await;
            }
        }

        let effective_retry_after = if matches!(
            kind,
            GmailErrorKind::RateLimited | GmailErrorKind::QuotaExceeded
        ) {
            let is_daily = reason.as_deref() == Some("dailyLimitExceeded");
            retry_after.or_else(|| is_daily.then(|| Duration::from_secs(900)))
        } else {
            retry_after
        };

        GmailError {
            kind,
            code,
            status: Some(status),
            retry_after: effective_retry_after,
            message: format!("Gmail HTTP {status}: {safe_detail}"),
            uncertain_submission: uncertain,
        }
    }
}

fn transport_error(err: reqwest::Error, is_send: bool) -> GmailError {
    let is_timeout = err.is_timeout();
    GmailError {
        kind: if is_timeout {
            GmailErrorKind::TransportTimeout
        } else {
            GmailErrorKind::Unavailable
        },
        code: "provider_unavailable",
        status: None,
        retry_after: None,
        message: format!("Gmail transport error: {}", err.without_url()),
        uncertain_submission: is_send,
    }
}

fn parse_retry_after(raw: &str) -> Option<Duration> {
    let trimmed = raw.trim();
    if let Ok(secs) = trimmed.parse::<u64>() {
        return Some(Duration::from_secs(secs.min(3600)));
    }
    // HTTP-date accepts IMF-fixdate, obsolete RFC 850, and ANSI C asctime.
    // Preserve the existing one-second minimum for dates and one-hour cap.
    let date = httpdate::parse_http_date(trimmed).ok()?;
    let seconds = date
        .duration_since(SystemTime::now())
        .unwrap_or_default()
        .as_secs()
        .clamp(1, 3600);
    Some(Duration::from_secs(seconds))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GmailEndpointKind {
    HistoryList,
    Standard,
}

#[cfg(test)]
fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn is_whitelisted_google_reason(reason: &str) -> bool {
    matches!(
        reason,
        "rateLimitExceeded"
            | "userRateLimitExceeded"
            | "quotaExceeded"
            | "dailyLimitExceeded"
            | "sharingRateLimitExceeded"
            | "insufficientPermissions"
            | "insufficientScope"
            | "forbidden"
            | "domainPolicy"
            | "orgPolicy"
            | "accessNotConfigured"
            | "notFound"
            | "invalidArgument"
            | "failedPrecondition"
            | "backendError"
            | "internalError"
            | "authError"
            | "badRequest"
            | "deleted_client"
            | "invalid_client"
            | "unauthorized_client"
            | "invalid_grant"
    )
}

#[cfg(test)]
pub(crate) fn mod_for_test_extract_safe_error(body: &str, reason: Option<&str>) -> String {
    extract_safe_google_error_detail(body, reason)
}

fn extract_safe_google_error_detail(body: &str, reason: Option<&str>) -> String {
    if serde_json::from_str::<serde_json::Value>(body).is_ok() {
        return match reason {
            Some(r) if is_whitelisted_google_reason(r) => r.to_string(),
            _ => "google_api_error".to_string(),
        };
    }
    if body.trim_start().starts_with('<') {
        return "google_http_html_error".to_string();
    }
    "google_api_non_json_error".to_string()
}

fn extract_google_error_reason(body: &str) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    val.pointer("/error/errors/0/reason")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| {
            val.pointer("/error/status")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeopleSearchResponse {
    #[serde(default)]
    results: Vec<PeopleSearchResult>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeopleSearchResult {
    person: Option<PeoplePerson>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeoplePerson {
    #[serde(default)]
    email_addresses: Vec<PeopleEmailAddress>,
    #[serde(default)]
    photos: Vec<PeoplePhoto>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeopleEmailAddress {
    value: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeoplePhoto {
    url: Option<String>,
    default: Option<bool>,
    metadata: Option<PeopleFieldMetadata>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeopleFieldMetadata {
    primary: Option<bool>,
}

pub fn sanitize_https_avatar_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    let host = parsed.host_str()?;
    // Only Google-controlled image hosts, not arbitrary/tracking URLs returned
    // with contact data. The image is loaded by the browser without referrer.
    if parsed.scheme() != "https"
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || !(host == "googleusercontent.com" || host.ends_with(".googleusercontent.com"))
    {
        return None;
    }
    Some(parsed.to_string())
}

fn extract_matching_person_photo(
    response: &PeopleSearchResponse,
    target_email: &str,
) -> Option<String> {
    for result in &response.results {
        let Some(person) = result.person.as_ref() else {
            continue;
        };
        let email_matches = person.email_addresses.iter().any(|entry| {
            entry
                .value
                .as_deref()
                .is_some_and(|v| v.trim().eq_ignore_ascii_case(target_email))
        });
        if !email_matches {
            continue;
        }
        if let Some(photo) = person_photo(person) {
            return Some(photo);
        }
    }
    None
}

fn person_photo(person: &PeoplePerson) -> Option<String> {
    let photos = || {
        person
            .photos
            .iter()
            .filter(|photo| !photo.default.unwrap_or(false))
    };
    photos()
        .filter(|photo| {
            photo
                .metadata
                .as_ref()
                .and_then(|meta| meta.primary)
                .unwrap_or(false)
        })
        .filter_map(|photo| photo.url.as_deref())
        .find_map(sanitize_https_avatar_url)
        .or_else(|| {
            photos()
                .filter_map(|photo| photo.url.as_deref())
                .find_map(sanitize_https_avatar_url)
        })
}
