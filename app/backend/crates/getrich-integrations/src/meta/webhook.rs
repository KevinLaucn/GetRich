use getrich_core::chat::{
    ChatChannel, ChatProviderKind, MessageDeliveryStatus, NormalizedWebhookEvent,
    NormalizedWebhookEventKind,
};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use subtle::ConstantTimeEq;

/// 校验 Meta `X-Hub-Signature-256: sha256=<hex>`（严格基于原始请求体）。
pub fn verify_meta_signature(
    app_secret: &str,
    signature_header: Option<&str>,
    raw_body: &[u8],
) -> bool {
    let Some(hex_sig) = signature_header.and_then(|s| s.strip_prefix("sha256=")) else {
        return false;
    };
    let Ok(expected) = hex::decode(hex_sig) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(app_secret.as_bytes()) else {
        return false;
    };
    mac.update(raw_body);
    mac.verify_slice(&expected).is_ok()
}

/// 校验 Meta Webhook GET Challenge（常量时间比对 verify_token）。
pub fn verify_meta_challenge<'a>(
    mode: Option<&str>,
    verify_token: Option<&str>,
    challenge: Option<&'a str>,
    expected_token: &str,
) -> Option<&'a str> {
    if mode != Some("subscribe") || expected_token.is_empty() {
        return None;
    }
    let token = verify_token?;
    if token.as_bytes().ct_eq(expected_token.as_bytes()).into() {
        challenge.filter(|c| !c.is_empty() && c.len() <= 512)
    } else {
        None
    }
}

#[derive(Deserialize)]
struct MetaWebhookPayload {
    object: String,
    #[serde(default)]
    entry: Vec<MetaEntry>,
}

#[derive(Deserialize)]
struct MetaEntry {
    id: String,
    #[serde(default)]
    messaging: Vec<MetaMessagingItem>,
}

#[derive(Deserialize)]
struct MetaMessagingItem {
    sender: Option<MetaActor>,
    recipient: Option<MetaActor>,
    message: Option<MetaInboundMessage>,
    delivery: Option<MetaDelivery>,
    read: Option<MetaRead>,
}

#[derive(Deserialize)]
struct MetaActor {
    id: String,
}

#[derive(Deserialize)]
struct MetaInboundMessage {
    mid: Option<String>,
    text: Option<String>,
    is_echo: Option<bool>,
}

#[derive(Deserialize)]
struct MetaDelivery {
    #[serde(default)]
    mids: Vec<String>,
}

#[derive(Deserialize)]
struct MetaRead {
    watermark: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("invalid Meta webhook payload")]
pub struct MetaWebhookParseError;

/// Match the provider-specific endpoint before normalizing events.
pub fn meta_webhook_channel(raw_body: &[u8]) -> Result<Option<ChatChannel>, MetaWebhookParseError> {
    #[derive(Deserialize)]
    struct Object {
        object: String,
    }
    let obj: Object = serde_json::from_slice(raw_body).map_err(|_| MetaWebhookParseError)?;
    Ok(match obj.object.as_str() {
        "page" => Some(ChatChannel::Facebook),
        "instagram" => Some(ChatChannel::Instagram),
        _ => None,
    })
}

/// 将已验签的 Meta Webhook 载荷解析为规范化事件列表。
pub fn parse_meta_webhook_events(
    raw_body: &[u8],
) -> Result<Vec<NormalizedWebhookEvent>, MetaWebhookParseError> {
    let payload: MetaWebhookPayload =
        serde_json::from_slice(raw_body).map_err(|_| MetaWebhookParseError)?;
    let channel = match payload.object.as_str() {
        "page" => ChatChannel::Facebook,
        "instagram" => ChatChannel::Instagram,
        _ => return Ok(Vec::new()),
    };
    let mut events = Vec::new();
    for entry in payload.entry {
        for item in entry.messaging {
            let sender_id = item.sender.as_ref().map(|s| s.id.clone());
            let recipient_id = item.recipient.as_ref().map(|r| r.id.clone());
            // Ignore metadata events without well-formed scoped identity; never
            // invent a deduplication key for messages without a provider ID.
            if let Some(msg) = item.message {
                let is_echo = sender_id.as_deref() == Some(entry.id.as_str());
                if msg.is_echo == Some(true) && !is_echo {
                    continue;
                }
                if (is_echo && recipient_id.as_deref().is_none_or(|id| id == entry.id))
                    || (!is_echo
                        && (recipient_id.as_deref() != Some(entry.id.as_str())
                            || sender_id.is_none()))
                {
                    continue;
                }
                let Some(mid) = msg.mid.filter(|id| !id.is_empty()) else {
                    continue;
                };
                events.push(NormalizedWebhookEvent {
                    provider: ChatProviderKind::Meta,
                    channel: Some(channel),
                    event_id: format!("message:{}:{mid}", entry.id),
                    provider_account_id: Some(entry.id.clone()),
                    external_thread_key: if is_echo { recipient_id } else { sender_id },
                    external_message_id: Some(mid),
                    sender_name: None,
                    message_preview: msg.text.map(|t| t.trim().chars().take(240).collect()),
                    kind: if is_echo {
                        NormalizedWebhookEventKind::MessageDeliveryUpdated(
                            MessageDeliveryStatus::Sent,
                        )
                    } else {
                        NormalizedWebhookEventKind::MessageReceived
                    },
                });
            } else if let Some(delivery) = item.delivery {
                if recipient_id.as_deref() != Some(entry.id.as_str()) || sender_id.is_none() {
                    continue;
                }
                for mid in delivery.mids.into_iter().filter(|mid| !mid.is_empty()) {
                    events.push(NormalizedWebhookEvent {
                        provider: ChatProviderKind::Meta,
                        channel: Some(channel),
                        event_id: format!("delivery:{}:{mid}", entry.id),
                        provider_account_id: Some(entry.id.clone()),
                        external_thread_key: sender_id.clone(),
                        external_message_id: Some(mid),
                        sender_name: None,
                        message_preview: None,
                        kind: NormalizedWebhookEventKind::MessageDeliveryUpdated(
                            MessageDeliveryStatus::Delivered,
                        ),
                    });
                }
            } else if let Some(read) = item.read {
                if recipient_id.as_deref() != Some(entry.id.as_str()) {
                    continue;
                }
                let (Some(wm), Some(peer)) = (read.watermark, sender_id.as_deref()) else {
                    continue;
                };
                events.push(NormalizedWebhookEvent {
                    provider: ChatProviderKind::Meta,
                    channel: Some(channel),
                    event_id: format!("read:{}:{peer}:{wm}", entry.id),
                    provider_account_id: Some(entry.id.clone()),
                    external_thread_key: sender_id,
                    external_message_id: None,
                    sender_name: None,
                    message_preview: None,
                    kind: NormalizedWebhookEventKind::MessageDeliveryUpdated(
                        MessageDeliveryStatus::Read,
                    ),
                });
            }
        }
    }
    Ok(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_meta_challenge_in_constant_time() {
        assert_eq!(
            verify_meta_challenge(
                Some("subscribe"),
                Some("tok-123"),
                Some("chal-99"),
                "tok-123"
            ),
            Some("chal-99")
        );
        assert_eq!(
            verify_meta_challenge(Some("subscribe"), Some("wrong"), Some("chal-99"), "tok-123"),
            None
        );
    }

    #[test]
    fn verifies_x_hub_signature_256_and_parses_page_and_ig_events() {
        let secret = "meta-app-secret";
        let body = br#"{"object":"instagram","entry":[{"id":"ig-1","messaging":[{"sender":{"id":"u-1"},"recipient":{"id":"ig-1"},"message":{"mid":"m-1","text":"hi"}}]}]}"#;
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(body);
        let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
        assert!(verify_meta_signature(secret, Some(&sig), body));
        assert!(!verify_meta_signature(
            secret,
            Some("sha256=deadbeef"),
            body
        ));

        let events = parse_meta_webhook_events(body).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].channel, Some(ChatChannel::Instagram));
        assert_eq!(events[0].provider, ChatProviderKind::Meta);
        assert_eq!(events[0].kind, NormalizedWebhookEventKind::MessageReceived);
    }
    #[test]
    fn rejects_missing_ids_and_wrong_account_binding_without_synthetic_receipts() {
        let body = br#"{"object":"page","entry":[{"id":"100","messaging":[
          {"sender":{"id":"200"},"recipient":{"id":"999"},"message":{"mid":"cross","text":"cross"}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"text":"missing mid"}},
          {"sender":{"id":"100"},"recipient":{"id":"200"},"message":{"mid":"m2","is_echo":true,"text":"reply"}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"m3","text":"inbound"}}
        ]}]}"#;
        assert_eq!(meta_webhook_channel(body), Ok(Some(ChatChannel::Facebook)));
        let events = parse_meta_webhook_events(body).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].external_thread_key.as_deref(), Some("200"));
        assert_eq!(events[1].external_thread_key.as_deref(), Some("200"));
        assert_eq!(
            events[0].kind,
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Sent)
        );
        assert_eq!(events[1].kind, NormalizedWebhookEventKind::MessageReceived);
    }
}
