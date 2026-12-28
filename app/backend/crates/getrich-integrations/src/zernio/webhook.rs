use super::{channel, valid_zernio_id};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use getrich_core::chat::{
    ChatChannel, ChatProviderKind, MessageDeliveryStatus, NormalizedWebhookEvent,
    NormalizedWebhookEventKind,
};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;

const MAX_CLOCK_SKEW_SECS: u64 = 300;

/// 解析并校验 Zernio Webhook v2 签名密钥。
/// 支持 Standard Webhooks `whsec_<base64>` 与 24..=256 字节可打印 ASCII 字面量密钥。
pub fn signing_key(secret: &str) -> Option<Vec<u8>> {
    if let Some(encoded) = secret.strip_prefix("whsec_") {
        return STANDARD
            .decode(encoded)
            .or_else(|_| STANDARD_NO_PAD.decode(encoded))
            .ok()
            .filter(|key| (16..=256).contains(&key.len()));
    }
    ((24..=256).contains(&secret.len()) && secret.bytes().all(|byte| (0x21..=0x7e).contains(&byte)))
        .then(|| secret.as_bytes().to_vec())
}

pub fn valid_secret(secret: &str) -> bool {
    signing_key(secret).is_some()
}

/// 校验 Zernio Webhook v2 请求头签名（`webhook-id`、`webhook-timestamp`、`webhook-signature`）与原始请求体。
pub fn verify_webhook_signature<'a>(
    webhook_id: Option<&'a str>,
    timestamp: Option<&str>,
    signature_header: Option<&str>,
    raw_body: &[u8],
    key: &[u8],
    now_unix_secs: i64,
) -> Option<&'a str> {
    let id = webhook_id.filter(|id| valid_zernio_id(id))?;
    let time = timestamp?;
    if time.is_empty() || time.len() > 18 || !time.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if time.parse::<i64>().ok()?.abs_diff(now_unix_secs) > MAX_CLOCK_SKEW_SECS {
        return None;
    }
    let signatures = signature_header.filter(|s| s.len() <= 1024)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(key).ok()?;
    mac.update(id.as_bytes());
    mac.update(b".");
    mac.update(time.as_bytes());
    mac.update(b".");
    mac.update(raw_body);
    signatures
        .split_ascii_whitespace()
        .any(|value| {
            value
                .strip_prefix("v1,")
                .and_then(|v| STANDARD.decode(v).ok())
                .is_some_and(|signature| mac.clone().verify_slice(&signature).is_ok())
        })
        .then_some(id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawEvent {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    api_version: u8,
    #[serde(default)]
    test: bool,
    data: Option<EventData>,
}

#[derive(Deserialize)]
struct EventData {
    #[serde(default)]
    metadata: serde_json::Value,
    object: Option<MessageScope>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageScope {
    sent_at: Option<String>,
    created_at: Option<String>,
    #[serde(default)]
    metadata: serde_json::Value,
    account_id: String,
    platform: Option<String>,
    #[serde(alias = "messageId")]
    id: Option<String>,
    conversation_id: Option<String>,
    direction: Option<String>,
    sender_name: Option<String>,
    sender_username: Option<String>,
    #[serde(default)]
    attachments: serde_json::Value,
    #[serde(alias = "message", alias = "body")]
    text: Option<String>,
}

pub fn is_message_event(kind: &str) -> bool {
    matches!(
        kind,
        "message.received"
            | "message.sent"
            | "message.delivered"
            | "message.read"
            | "message.failed"
            | "message.edited"
            | "message.deleted"
            | "message.played"
            | "message.held"
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("invalid Zernio webhook payload")]
pub struct ZernioWebhookParseError;

/// 将已验签的 Zernio v2 原始 JSON 载荷解析为规范化 `NormalizedWebhookEvent`。
/// 返回 `Ok(None)` 表示该事件类型无需业务处理（应返回 204）。
pub fn parse_webhook_event(
    raw_body: &[u8],
    verified_id: &str,
) -> Result<Option<NormalizedWebhookEvent>, ZernioWebhookParseError> {
    let event: RawEvent = serde_json::from_slice(raw_body).map_err(|_| ZernioWebhookParseError)?;
    if event.api_version != 2 || event.id != verified_id {
        return Err(ZernioWebhookParseError);
    }
    if event.kind == "webhook.test" || (event.test && is_message_event(&event.kind)) {
        return Ok(Some(NormalizedWebhookEvent {
            provider: ChatProviderKind::Zernio,
            interaction: None,
            event_ms: None,
            channel: None,
            event_id: event.id,
            provider_account_id: None,
            external_thread_key: None,
            external_message_id: None,
            sender_name: None,
            message_preview: None,
            attachments: Vec::new(),
            kind: NormalizedWebhookEventKind::WebhookTest,
        }));
    }
    if !is_message_event(&event.kind) {
        return Ok(None);
    }
    let data = event.data.ok_or(ZernioWebhookParseError)?;
    let object = data.object.ok_or(ZernioWebhookParseError)?;
    // An explicitly unsupported platform must not be treated as an absent hint.
    if object
        .platform
        .as_deref()
        .is_some_and(|value| channel(value).is_none())
    {
        return Ok(None);
    }
    let parsed_channel = object
        .platform
        .as_deref()
        .and_then(channel)
        .map(|c| match c {
            getrich_core::contracts::SocialInboxChannel::Facebook => ChatChannel::Facebook,
            getrich_core::contracts::SocialInboxChannel::Instagram => ChatChannel::Instagram,
            getrich_core::contracts::SocialInboxChannel::Whatsapp => ChatChannel::Whatsapp,
        });
    let kind = match event.kind.as_str() {
        "message.received" if object.direction.as_deref() != Some("outgoing") => {
            NormalizedWebhookEventKind::MessageReceived
        }
        "message.sent" | "message.received" => {
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Sent)
        }
        "message.delivered" => {
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Delivered)
        }
        "message.read" | "message.played" => {
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Read)
        }
        "message.failed" => {
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Failed)
        }
        "message.edited" => NormalizedWebhookEventKind::MessageEdited,
        "message.deleted" => NormalizedWebhookEventKind::MessageDeleted,
        _ => NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Unknown),
    };
    let sender_name = object
        .sender_name
        .as_deref()
        .or(object.sender_username.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(120).collect());
    let message_preview = object
        .text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(240).collect());
    Ok(Some(NormalizedWebhookEvent {
        provider: ChatProviderKind::Zernio,
        channel: parsed_channel,
        event_id: event.id,
        provider_account_id: Some(object.account_id),
        external_thread_key: object.conversation_id.filter(|s| valid_zernio_id(s)),
        external_message_id: object
            .id
            .filter(|s| s.len() <= 1024 && getrich_core::chat::interaction::bounded(s, 1024)),
        event_ms: object
            .sent_at
            .as_deref()
            .or(object.created_at.as_deref())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.timestamp_millis()),
        interaction: super::interaction(&data.metadata)
            .or_else(|| super::interaction(&object.metadata)),
        sender_name,
        message_preview,
        attachments: object
            .attachments
            .as_array()
            .into_iter()
            .flatten()
            .take(10)
            .map(|part| crate::chat_media::from_history(ChatProviderKind::Zernio, part))
            .collect(),
        kind,
    }))
}
