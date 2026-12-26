//! Zernio 服务商专属协议及能力适配目录。
//!
//! 本目录负责 Zernio REST API v2 客户端、连接检查、账号列表、Webhook v2 验签与事件解析，
//! 以及实现 GetRich `ChatProviderAdapter` 契约的聊天适配器。
//! 未来若接入 Zernio 内容发布、广告、分析等能力，继续复用本目录的客户端与凭据管理。
//! 严禁将 Zernio 特有协议细节或响应格式迁移到公共 `getrich-core::chat` 或前端公共状态中。

pub mod accounts;
pub mod chat;
pub mod client;
pub mod error;
pub mod webhook;

pub use chat::ZernioChatAdapter;
pub use client::{ZernioClient, check_zernio_connection, check_zernio_connection_with_client};
pub use error::{ZernioReadError, ZernioSendError};

use getrich_core::contracts::SocialInboxChannel;

/// 校验 Zernio 资源 ID（仅允许 ASCII 字母数字、`-` 与 `_`，长度不超过 160）。
pub fn valid_zernio_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn platform(channel: SocialInboxChannel) -> &'static str {
    match channel {
        SocialInboxChannel::Instagram => "instagram",
        SocialInboxChannel::Facebook => "facebook",
        SocialInboxChannel::Whatsapp => "whatsapp",
    }
}

pub fn matches_inbox_platform(channel: SocialInboxChannel, value: &str) -> bool {
    platform(channel) == value
}

pub(crate) fn channel(platform: &str) -> Option<SocialInboxChannel> {
    match platform {
        "instagram" => Some(SocialInboxChannel::Instagram),
        "facebook" => Some(SocialInboxChannel::Facebook),
        "whatsapp" => Some(SocialInboxChannel::Whatsapp),
        _ => None,
    }
}

pub(crate) fn compact(text: Option<String>, limit: usize) -> Option<String> {
    text.map(|value| value.trim().chars().take(limit).collect::<String>())
        .filter(|value| !value.is_empty())
}

pub(crate) fn safe_picture_url(raw: Option<String>) -> Option<String> {
    let trimmed = raw?.trim().to_owned();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }
    let parsed = reqwest::Url::parse(&trimmed).ok()?;
    (parsed.scheme() == "https" && parsed.host_str().is_some()).then_some(trimmed)
}

pub(crate) fn timestamp(value: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| {
            time.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
}
