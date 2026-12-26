use getrich_core::chat::ChatCoreError;
use reqwest::redirect::Policy;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::time::Duration;

pub(crate) const META_GRAPH_VERSION: &str = "v22.0";
const MAX_BODY: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
pub(crate) struct MetaGraphErrorEnvelope {
    pub(crate) error: MetaGraphErrorDetail,
}

#[derive(Deserialize)]
pub(crate) struct MetaGraphErrorDetail {
    pub(crate) code: Option<i64>,
    pub(crate) error_subcode: Option<i64>,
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
    mut response: reqwest::Response,
) -> Result<T, ChatCoreError> {
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?
    {
        if body.len() + chunk.len() > MAX_BODY {
            return Err(ChatCoreError::UpstreamUnavailable);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| ChatCoreError::UpstreamUnavailable)
}

/// 将 Meta Graph API 错误映射为公共 `ChatCoreError`，保留 Token 失效、限流与回复窗口语义。
pub(crate) fn map_meta_error(status: u16, detail: Option<MetaGraphErrorDetail>) -> ChatCoreError {
    if let Some(d) = detail {
        match d.code {
            // OAuthException 190: Invalid/expired access token
            Some(190) => return ChatCoreError::Unauthorized,
            // App/Page rate limits (4, 17, 32, 613)
            Some(4 | 17 | 32 | 613) => return ChatCoreError::RateLimited,
            // Messaging outside 24h standard window (subcode 2018278 / code 10)
            Some(10) if d.error_subcode == Some(2018278) => {
                return ChatCoreError::ReplyWindowClosed;
            }
            _ => {
                if d.error_subcode == Some(2018278) {
                    return ChatCoreError::ReplyWindowClosed;
                }
                if status == 429 {
                    return ChatCoreError::RateLimited;
                }
                return ChatCoreError::Refused {
                    status,
                    detail: None,
                };
            }
        }
    }
    match status {
        401 | 403 => ChatCoreError::Unauthorized,
        404 => ChatCoreError::InvalidTarget,
        429 => ChatCoreError::RateLimited,
        s if s >= 500 || s == 408 => ChatCoreError::UncertainDelivery,
        s => ChatCoreError::Refused {
            status: s,
            detail: None,
        },
    }
}

// IDs are values, never arbitrary URL path segments supplied by callers.
pub(crate) fn valid_meta_peer_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value.bytes().all(|b| b.is_ascii_digit())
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
