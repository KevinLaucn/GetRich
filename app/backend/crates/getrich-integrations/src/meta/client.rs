use getrich_core::chat::ChatCoreError;
use reqwest::redirect::Policy;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::time::Duration;

pub(super) const META_GRAPH_BASE: &str = "https://graph.facebook.com";
pub(crate) const META_GRAPH_VERSION: &str = "v27.0";
const MAX_BODY: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
pub(crate) struct MetaGraphErrorEnvelope {
    pub(crate) error: MetaGraphErrorDetail,
}

#[derive(Deserialize)]
pub(crate) struct MetaGraphErrorDetail {
    pub(crate) code: Option<i64>,
    pub(crate) error_subcode: Option<i64>,
    pub(crate) is_transient: Option<bool>,
}

/// 构造共享的安全 Meta Graph API HTTP 客户端（禁止重定向、8 秒超时）。
pub fn build_meta_http_client() -> Result<reqwest::Client, ChatCoreError> {
    crate::http_client_builder()
        .redirect(Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| ChatCoreError::UpstreamUnavailable)
}

/// 安全读取有限大小的 JSON 响应体。
pub(crate) async fn read_bounded_json<T: DeserializeOwned>(
    response: reqwest::Response,
) -> Result<T, ChatCoreError> {
    read_classified_json(response)
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)
}

pub(crate) fn transport_failure(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else {
        "transport"
    }
}

pub(super) async fn read_classified_json<T: DeserializeOwned>(
    mut response: reqwest::Response,
) -> Result<T, &'static str> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_failure)? {
        if body.len() + chunk.len() > MAX_BODY {
            return Err("response_too_large");
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| "invalid_response")
}

// Never surface reqwest's raw URL (OAuth code, secret or debug_token input).
pub(super) async fn graph_json<T: DeserializeOwned>(
    request: reqwest::RequestBuilder,
) -> Result<T, ChatCoreError> {
    let response = request
        .send()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let detail = read_bounded_json::<MetaGraphErrorEnvelope>(response)
            .await
            .ok()
            .map(|e| e.error);
        return Err(map_meta_error(status, detail));
    }
    read_bounded_json(response).await
}

/// Mint for this app on demand. Page tokens and BISU tokens cannot administer
/// an application or inspect another application's grants.
pub(super) async fn app_access_token(
    http: &reqwest::Client,
    base: &str,
    app_id: &str,
    app_secret: &str,
) -> Result<String, ChatCoreError> {
    if !valid_meta_peer_id(app_id) || app_secret.trim().is_empty() {
        return Err(ChatCoreError::InvalidTarget);
    }
    #[derive(Deserialize)]
    struct AppToken {
        access_token: String,
    }
    let token: AppToken = graph_json(
        http.get(format!("{base}/{META_GRAPH_VERSION}/oauth/access_token"))
            .query(&[
                ("client_id", app_id),
                ("client_secret", app_secret),
                ("grant_type", "client_credentials"),
            ]),
    )
    .await?;
    if token.access_token.trim().is_empty() {
        return Err(ChatCoreError::UpstreamUnavailable);
    }
    Ok(token.access_token)
}

/// 将 Meta Graph API 错误映射为公共 `ChatCoreError`，保留 Token 失效、限流与回复窗口语义。
pub(crate) fn map_meta_error(status: u16, detail: Option<MetaGraphErrorDetail>) -> ChatCoreError {
    // A proxy or transient provider error is not evidence of revoked authorization.
    // Send callers separately treat these responses as possibly accepted.
    if status >= 500 || status == 408 || (300..400).contains(&status) {
        return ChatCoreError::UncertainDelivery;
    }
    if status == 429 {
        return ChatCoreError::RateLimited;
    }
    if let Some(error) = detail {
        // Meta Graph Error Handling: code 190 = invalid/expired access token;
        // 10 and 200–299 = permissions. Recipient-specific 230/551 must not
        // invalidate the entire account. Do not invent mappings for undocumented
        // subcodes or assume every HTTP 403 is a revoked OAuth grant.
        if error.is_transient == Some(true) || matches!(error.code, Some(1 | 2)) {
            return ChatCoreError::UpstreamUnavailable;
        }
        if error.error_subcode == Some(2018278) {
            return ChatCoreError::ReplyWindowClosed;
        }
        match error.code {
            Some(190) => return ChatCoreError::Unauthorized,
            Some(4 | 17 | 32 | 613 | 80002 | 80006) => return ChatCoreError::RateLimited,
            Some(230 | 551) => return ChatCoreError::InvalidTarget,
            Some(10 | 200..=299) if error.error_subcode.is_none() => {
                return ChatCoreError::PermissionDenied;
            }
            _ => {}
        }
        return ChatCoreError::Refused {
            status,
            detail: None,
        };
    }
    // Without an authenticated provider error envelope, do not classify a
    // reverse-proxy 401/403 as an account-level OAuth revocation.
    match status {
        401 | 403 => ChatCoreError::UpstreamUnavailable,
        404 => ChatCoreError::InvalidTarget,
        _ => ChatCoreError::Refused {
            status,
            detail: None,
        },
    }
}

// IDs are values, never arbitrary URL path segments supplied by callers.
pub(crate) fn valid_meta_peer_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value.bytes().all(|b| b.is_ascii_digit())
}

pub(super) async fn mark_seen(
    http: &reqwest::Client,
    base: &str,
    auth: &getrich_core::chat::ProviderAuthContext,
    connection: &getrich_core::chat::ChannelConnection,
    peer: &str,
) -> Result<bool, ChatCoreError> {
    let account = connection
        .native_account_ref
        .as_deref()
        .unwrap_or(&connection.provider_account_id);
    if !valid_meta_peer_id(account) || !valid_meta_peer_id(peer) {
        return Err(ChatCoreError::InvalidTarget);
    }
    // Sender actions target the scoped person, never a Graph conversation ID.
    let request = http
        .post(graph_object_url(base, account, Some("messages"))?)
        .bearer_auth(&auth.access_token)
        .json(&serde_json::json!({"recipient":{"id":peer},"sender_action":"mark_seen"}));
    let result: serde_json::Value = graph_json(request).await?;
    if result["recipient_id"].as_str() != Some(peer) {
        return Err(ChatCoreError::UpstreamUnavailable);
    }
    Ok(true)
}

/// Graph conversation/message IDs are opaque. Append as one encoded URL
/// segment rather than guessing their alphabet or interpolating path syntax.
pub(crate) fn graph_object_url(
    base: &str,
    id: &str,
    edge: Option<&str>,
) -> Result<reqwest::Url, ChatCoreError> {
    if id.is_empty()
        || id.len() > 1024
        || id == "."
        || id == ".."
        || id.chars().any(char::is_control)
    {
        return Err(ChatCoreError::InvalidTarget);
    }
    let mut url = reqwest::Url::parse(base).map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    let mut path = url
        .path_segments_mut()
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    path.pop_if_empty().push(META_GRAPH_VERSION).push(id);
    if let Some(edge) = edge {
        path.push(edge);
    }
    drop(path);
    Ok(url)
}

pub(crate) fn validated_next_cursor(
    has_next: bool,
    after: Option<String>,
    current: Option<&str>,
) -> Result<Option<String>, ChatCoreError> {
    if !has_next {
        return Ok(None);
    }
    let after = after
        .filter(|s| !s.is_empty() && s.len() <= 8192 && Some(s.as_str()) != current)
        .ok_or(ChatCoreError::UpstreamUnavailable)?;
    Ok(Some(after))
}

// A failed read-only preflight happens before the provider POST was attempted.
// Distinguish it from an ambiguous send response.
pub(crate) fn preflight_send_error(error: ChatCoreError) -> ChatCoreError {
    match error {
        ChatCoreError::UncertainDelivery | ChatCoreError::UpstreamUnavailable => {
            ChatCoreError::PreflightUnavailable
        }
        other => other,
    }
}

pub(crate) async fn subscribe_account(
    http: &reqwest::Client,
    base: &str,
    account_id: &str,
    token: &str,
    fields: &str,
) -> Result<(), ChatCoreError> {
    if !valid_meta_peer_id(account_id) {
        return Err(ChatCoreError::InvalidTarget);
    }
    let resp = http
        .post(format!(
            "{base}/{META_GRAPH_VERSION}/{account_id}/subscribed_apps"
        ))
        .bearer_auth(token)
        .form(&[("subscribed_fields", fields)])
        .send()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        return Err(map_meta_error(
            status,
            read_bounded_json::<MetaGraphErrorEnvelope>(resp)
                .await
                .ok()
                .map(|e| e.error),
        ));
    }
    #[derive(Deserialize)]
    struct Subscription {
        success: bool,
    }
    if !read_bounded_json::<Subscription>(resp).await?.success {
        return Err(ChatCoreError::UpstreamUnavailable);
    }
    Ok(())
}

/// A token accepted by subscriber management may still lack messaging scopes.
/// Probe the actual conversation edge before representing the account as authorized.
pub(crate) async fn probe_conversations(
    http: &reqwest::Client,
    base: &str,
    account: &str,
    token: &str,
    platform: &str,
) -> Result<(), ChatCoreError> {
    if !valid_meta_peer_id(account) {
        return Err(ChatCoreError::InvalidTarget);
    }
    let response = http
        .get(format!(
            "{base}/{META_GRAPH_VERSION}/{account}/conversations"
        ))
        .bearer_auth(token)
        .query(&[("platform", platform), ("limit", "1"), ("fields", "id")])
        .send()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        return Err(map_meta_error(
            status,
            read_bounded_json::<MetaGraphErrorEnvelope>(response)
                .await
                .ok()
                .map(|e| e.error),
        ));
    }
    #[derive(Deserialize)]
    struct Conversations {
        #[serde(rename = "data")]
        _data: Vec<serde_json::Value>,
    }
    read_bounded_json::<Conversations>(response).await?;
    Ok(())
}

/// Classify only definitive credential failures. Temporary network failures or
/// limits are returned as errors to the lifecycle supervisor; they do not revoke
/// a valid connection.
pub(crate) fn classify_scoped_health(
    result: Result<(), ChatCoreError>,
) -> Result<getrich_core::chat::AuthorizationState, ChatCoreError> {
    use getrich_core::chat::AuthorizationState;
    match result {
        Ok(()) => Ok(AuthorizationState::Authorized),
        Err(ChatCoreError::Unauthorized) => Ok(AuthorizationState::Expired),
        Err(ChatCoreError::PermissionDenied) => Ok(AuthorizationState::InsufficientPermissions),
        Err(error) => Err(error),
    }
}

pub(super) fn message_text(text: Option<String>, unsupported: Option<bool>) -> Option<String> {
    text.filter(|s| !s.trim().is_empty())
        .or_else(|| (unsupported == Some(true)).then(|| "平台不支持显示此消息内容".into()))
}

/// A malformed or unrouteable conversation must not hide verified neighbours.
/// This is only for the inbox list. Account grants, individual lookups and
/// sending require complete, unambiguous identity checks.
pub(super) fn conversation_items<T: DeserializeOwned>(
    rows: Vec<serde_json::Value>,
    project: impl Fn(T) -> Result<getrich_core::chat::ChatConversation, ChatCoreError>,
) -> Result<Vec<getrich_core::chat::ChatConversation>, ChatCoreError> {
    let total = rows.len();
    let mut items = Vec::with_capacity(total);
    let mut failure = None;
    for row in rows {
        let result = serde_json::from_value(row)
            .map_err(|_| ChatCoreError::UpstreamUnavailable)
            .and_then(&project);
        match result {
            Ok(item) => items.push(item),
            Err(error) => failure = Some(error),
        }
    }
    if let Some(error) = failure {
        tracing::warn!(
            skipped = total - items.len(),
            "Skipped unrouteable Meta conversations"
        );
        if items.is_empty() {
            return Err(error);
        }
    }
    Ok(items)
}

/// A scoped conversation was verified before history retrieval. A message with
/// unrecognized/missing sender may be a system/deleted record; do not fail the
/// entire page or expose the unknown party's body as an ordinary customer reply.
pub(crate) fn history_message_fields(
    sender: Option<&str>,
    account: &str,
    peer: &str,
    text: Option<String>,
    timestamp: Option<String>,
) -> (
    getrich_core::chat::MessageDirection,
    String,
    String,
    getrich_core::chat::MessageDeliveryStatus,
) {
    use getrich_core::chat::{MessageDeliveryStatus, MessageDirection};
    let direction = match sender {
        Some(id) if id == account => MessageDirection::Outbound,
        Some(id) if id == peer => MessageDirection::Inbound,
        _ => MessageDirection::System,
    };
    let text = if direction == MessageDirection::System {
        "平台消息（发送者未验证，内容不可用）".to_owned()
    } else {
        text.unwrap_or_else(|| "此消息的内容当前无法从平台读取".to_owned())
    };
    let timestamp = timestamp
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_default();
    let delivery = if direction == MessageDirection::System {
        MessageDeliveryStatus::Unknown
    } else {
        MessageDeliveryStatus::Sent
    };
    (direction, text, timestamp, delivery)
}

fn photo_url(raw: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(raw).ok()?;
    let host = url.host_str()?;
    if raw.len() > 8192
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
        || !(host.ends_with(".fbcdn.net")
            || host.ends_with(".cdninstagram.com")
            || matches!(
                host,
                "fbcdn-profile-a.akamaihd.net" | "lookaside.fbsbx.com" | "lookaside.instagram.com"
            ))
        || url
            .query_pairs()
            .any(|(key, _)| key.eq_ignore_ascii_case("access_token"))
    {
        return None;
    }
    Some(url)
}

async fn profile_photo(
    peer: &str,
    url: &str,
    avatars: Option<&dyn getrich_core::chat::provider::ChatAvatarCache>,
) -> Option<String> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    static DOWNLOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(6);
    // The CDN signature rotates independently of the photo. Never use a
    // cached image if the current profile has no approved photo source.
    let source = photo_url(url)?;
    if let Some(cache) = avatars
        && let Some(bytes) = cache.get(peer, source.path()).await
    {
        return Some(format!("data:image/webp;base64,{}", STANDARD.encode(bytes)));
    }
    let permit = DOWNLOADS.try_acquire().ok()?;
    let bytes = crate::contact_avatar::download(url, photo_url).await?;
    drop(permit);
    if let Some(cache) = avatars {
        cache.put(peer, source.path(), &bytes).await;
    }
    Some(format!("data:image/webp;base64,{}", STANDARD.encode(bytes)))
}

/// Caller verifies the participant belongs to a two-party thread on this account.
pub(super) async fn peer_profile(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    peer: &str,
    instagram: bool,
    avatars: Option<&dyn getrich_core::chat::provider::ChatAvatarCache>,
) -> Result<getrich_core::contracts::ExternalContactProfile, ChatCoreError> {
    if !valid_meta_peer_id(peer) {
        return Err(ChatCoreError::InvalidTarget);
    }
    let fields = if instagram {
        "name,username,profile_pic"
    } else {
        "id,first_name,last_name,profile_pic"
    };
    let response = http
        .get(format!("{base}/{META_GRAPH_VERSION}/{peer}"))
        .bearer_auth(token)
        .query(&[("fields", fields)])
        .send()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let details = read_bounded_json::<MetaGraphErrorEnvelope>(response)
            .await
            .ok()
            .map(|e| e.error);
        return Err(map_meta_error(status, details));
    }
    #[derive(Deserialize)]
    struct Profile {
        id: Option<String>,
        name: Option<String>,
        first_name: Option<String>,
        last_name: Option<String>,
        username: Option<String>,
        profile_pic: Option<String>,
    }
    let profile: Profile = read_bounded_json(response).await?;
    // Instagram Login's documented payload can omit id. Never substitute a
    // display name or handle as an identifier.
    if (!instagram && profile.id.is_none()) || profile.id.as_deref().is_some_and(|id| id != peer) {
        return Err(ChatCoreError::InvalidTarget);
    }
    let clean = |value: String| {
        let value = value
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(160)
            .collect::<String>();
        (!value.is_empty()).then_some(value)
    };
    let display_name = if instagram {
        profile.name.and_then(clean)
    } else {
        clean(
            [profile.first_name, profile.last_name]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" "),
        )
    };
    let avatar_url = match profile.profile_pic {
        Some(url) => profile_photo(peer, &url, avatars).await,
        None => None,
    };
    Ok(getrich_core::contracts::ExternalContactProfile {
        external_id: peer.to_owned(),
        display_name,
        username: if instagram {
            profile.username.and_then(clean)
        } else {
            None
        },
        avatar_url,
    })
}

// The documented quote envelope is a sibling of message. Keep existing
// login, subscriptions and plain sends on their configured Graph version.
pub(crate) fn send_body(
    command: &getrich_core::chat::SendMessageCommand,
    instagram: bool,
) -> Result<serde_json::Value, ChatCoreError> {
    let mut body = serde_json::json!({"recipient":{"id":command.external_thread_key},"message":outbound(command,instagram)?});
    if !instagram {
        body["messaging_type"] = serde_json::json!("RESPONSE");
    }
    if let Some(options) = &command.interaction {
        if let Some(mid) = &options.reply_to_external_message_id {
            body["reply_to"] = serde_json::json!({"mid":mid});
        }
        if !options.quick_replies.is_empty() {
            body["message"]["quick_replies"]=serde_json::Value::Array(options.quick_replies.iter()
                .map(|b|serde_json::json!({"content_type":"text","title":b.title,"payload":b.payload})).collect());
        }
    }
    Ok(body)
}

pub(crate) fn interaction(
    reply: &serde_json::Value,
    chosen: &serde_json::Value,
) -> Option<getrich_core::chat::ChatInteraction> {
    getrich_core::chat::ChatInteraction::inbound(
        reply["mid"].as_str().map(str::to_owned),
        chosen["payload"].as_str().map(str::to_owned),
    )
}

pub(crate) fn outbound(
    command: &getrich_core::chat::SendMessageCommand,
    instagram: bool,
) -> Result<serde_json::Value, ChatCoreError> {
    if let Some(media) = &command.attachment {
        if !command.text.is_empty() || (instagram && media.kind == "file") {
            return Err(ChatCoreError::CapabilityUnsupported("media_combination"));
        }
        let url = &media.source.as_ref().ok_or(ChatCoreError::InvalidTarget)?.0;
        Ok(serde_json::json!({"attachment":{"type":media.kind,"payload":{"url":url}}}))
    } else {
        Ok(serde_json::json!({"text":command.text}))
    }
}

pub(crate) fn history_media(
    value: &serde_json::Value,
) -> Vec<getrich_core::chat::ChatAttachmentMeta> {
    value
        .get("data")
        .unwrap_or(value)
        .as_array()
        .into_iter()
        .flatten()
        .take(10)
        .map(|item| {
            let mut media =
                crate::chat_media::from_history(getrich_core::chat::ChatProviderKind::Meta, item);
            if media.media_type.starts_with("image/") {
                let dimension = |key: &str| {
                    item["image_data"][key]
                        .as_u64()
                        .filter(|v| (1..=8192).contains(v))
                        .map(|v| v as u32)
                };
                if let (Some(w), Some(h)) = (dimension("width"), dimension("height")) {
                    media.width = Some(w);
                    media.height = Some(h);
                }
            }
            media
        })
        .collect()
}

pub(crate) fn sort_history(items: &mut [getrich_core::chat::ChatMessage]) {
    // Unknown times retain stable provider order after known timestamps.
    items.sort_by(|a, b| match (a.sent_at.is_empty(), b.sent_at.is_empty()) {
        (false, false) => a.sent_at.cmp(&b.sent_at),
        (false, true) => std::cmp::Ordering::Less,
        (true, false) => std::cmp::Ordering::Greater,
        (true, true) => std::cmp::Ordering::Equal,
    });
}

#[cfg(test)]
mod error_contract_tests {
    #[tokio::test]
    async fn avatar_cache_is_only_consulted_with_an_approved_source_without_query() {
        struct Hit;
        #[async_trait::async_trait]
        impl getrich_core::chat::provider::ChatAvatarCache for Hit {
            async fn get(&self, peer: &str, path: &str) -> Option<Vec<u8>> {
                assert_eq!((peer, path), ("200", "/photo"));
                Some(vec![1, 2, 3])
            }
            async fn put(&self, _: &str, _: &str, _: &[u8]) {
                panic!("a hit should not be reuploaded")
            }
        }
        let valid = "https://a.cdninstagram.com/photo?signature=fixture";
        assert_eq!(
            super::profile_photo("200", valid, Some(&Hit))
                .await
                .as_deref(),
            Some("data:image/webp;base64,AQID")
        );
        let invalid = "https://example.invalid/photo";
        assert!(
            super::profile_photo("200", invalid, Some(&Hit))
                .await
                .is_none()
        );
    }

    #[test]
    fn profile_photos_require_a_provider_cdn_and_no_credentials() {
        for raw in [
            "https://scontent.xx.fbcdn.net/p",
            "https://a.cdninstagram.com/p",
        ] {
            assert!(super::photo_url(raw).is_some());
        }
        for raw in [
            "https://fbcdn.net.invalid/p",
            "http://a.fbcdn.net/p",
            "https://a.fbcdn.net:8443/p",
            "https://user@a.fbcdn.net/p",
            "https://a.fbcdn.net/?ACCESS_TOKEN=x",
        ] {
            assert!(super::photo_url(raw).is_none());
        }
    }

    #[test]
    fn media_envelopes_keep_channel_rules_and_hide_sources() {
        use getrich_core::chat::{MediaUrl, SendAttachment, SendMessageCommand};
        let mut cmd = SendMessageCommand {
            interaction: None,
            connection_id: uuid::Uuid::new_v4(),
            external_thread_key: "peer".into(),
            text: String::new(),
            idempotency_key: uuid::Uuid::new_v4().to_string(),
            attachment: None,
        };
        let url = "https://fixture.invalid/test";
        for kind in ["image", "video", "audio", "file"] {
            cmd.attachment = Some(SendAttachment {
                id: uuid::Uuid::new_v4(),
                kind,
                source: Some(MediaUrl(url.into())),
            });
            let payload = serde_json::json!({"attachment":{"type":kind,"payload":{"url":url}}});
            assert_eq!(super::outbound(&cmd, false).unwrap(), payload);
            if kind == "file" {
                assert!(super::outbound(&cmd, true).is_err());
            } else {
                assert_eq!(super::outbound(&cmd, true).unwrap(), payload);
            }
        }
        assert!(!format!("{cmd:?}").contains("fixture.invalid"));
        let list = super::history_media(
            &serde_json::json!({"data":[{"video_data":{"url":"https://cdninstagram.com/v"}}]}),
        );
        assert_eq!(list[0].media_type, "video/mp4");
        assert!(list[0].source.is_some());
    }

    use super::*;
    use getrich_core::chat::AuthorizationState;

    fn error(code: i64, subcode: Option<i64>, transient: bool) -> MetaGraphErrorDetail {
        MetaGraphErrorDetail {
            code: Some(code),
            error_subcode: subcode,
            is_transient: Some(transient),
        }
    }

    #[test]
    fn permission_revocation_is_distinct_from_peer_denial_and_transport_failure() {
        assert!(matches!(
            classify_scoped_health(Err(map_meta_error(400, Some(error(190, None, false))))),
            Ok(AuthorizationState::Expired)
        ));
        assert!(matches!(
            classify_scoped_health(Err(map_meta_error(400, Some(error(200, None, false))))),
            Ok(AuthorizationState::InsufficientPermissions)
        ));
        assert!(matches!(
            map_meta_error(400, Some(error(551, None, false))),
            ChatCoreError::InvalidTarget
        ));
        assert!(matches!(
            map_meta_error(400, Some(error(230, None, false))),
            ChatCoreError::InvalidTarget
        ));
        assert!(matches!(
            map_meta_error(400, Some(error(10, Some(2018278), false))),
            ChatCoreError::ReplyWindowClosed
        ));
        assert!(matches!(
            map_meta_error(400, Some(error(10, Some(2018065), false))),
            ChatCoreError::Refused { .. }
        ));
        assert!(
            classify_scoped_health(Err(map_meta_error(503, Some(error(190, None, false)))))
                .is_err()
        );
        assert!(classify_scoped_health(Err(map_meta_error(403, None))).is_err());
        assert!(
            classify_scoped_health(Err(map_meta_error(400, Some(error(190, None, true))))).is_err()
        );
    }
}
