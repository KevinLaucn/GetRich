use getrich_core::chat::{
    ChatChannel, ChatProviderKind, MessageDeliveryStatus, NormalizedWebhookEvent,
    NormalizedWebhookEventKind,
};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::{Digest, Sha256};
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
    entry: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct MetaEntry {
    id: String,
    #[serde(default)]
    messaging: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct MetaMessagingItem {
    timestamp: Option<i64>,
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
    #[serde(default)]
    reply_to: serde_json::Value,
    #[serde(default)]
    quick_reply: serde_json::Value,
    is_deleted: Option<bool>,
    is_unsupported: Option<bool>,
    mid: Option<String>,
    text: Option<String>,
    is_echo: Option<bool>,
    is_self: Option<bool>,
    #[serde(default)]
    attachments: serde_json::Value,
}

#[derive(Deserialize)]
struct MetaDelivery {
    #[serde(default)]
    mids: Vec<serde_json::Value>,
    watermark: Option<i64>,
}

#[derive(Deserialize)]
struct MetaRead {
    watermark: Option<i64>,
    mid: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("invalid Meta webhook payload")]
pub struct MetaWebhookParseError;

/// Unified Login examples include both a single envelope and arrays. Require
/// every envelope to match the same endpoint before any event can be routed.
fn envelopes(raw_body: &[u8]) -> Result<MetaWebhookPayload, MetaWebhookParseError> {
    if raw_body.iter().find(|c| !c.is_ascii_whitespace()) != Some(&b'[') {
        return serde_json::from_slice(raw_body).map_err(|_| MetaWebhookParseError);
    }
    let batch: Vec<MetaWebhookPayload> =
        serde_json::from_slice(raw_body).map_err(|_| MetaWebhookParseError)?;
    let mut batch = batch.into_iter();
    let mut first = batch.next().ok_or(MetaWebhookParseError)?;
    for item in batch {
        if item.object != first.object {
            return Err(MetaWebhookParseError);
        }
        first.entry.extend(item.entry);
    }
    Ok(first)
}

/// Match the provider-specific endpoint before normalizing events.
pub fn meta_webhook_channel(raw_body: &[u8]) -> Result<Option<ChatChannel>, MetaWebhookParseError> {
    Ok(match envelopes(raw_body)?.object.as_str() {
        "page" => Some(ChatChannel::Facebook),
        "instagram" => Some(ChatChannel::Instagram),
        _ => None,
    })
}

// Preserve existing receipt identifiers for ordinary Meta events, but use a
// length-delimited digest for opaque IDs that cannot fit the database contract.
// This is a receipt key only: do not truncate/rewrite provider message identity.
fn bounded_event_id(kind: &str, parts: &[&str]) -> String {
    let raw = format!("{kind}:{}", parts.join(":"));
    if raw.len() <= 512 && !raw.contains('\0') {
        return raw;
    }
    let mut digest = Sha256::new();
    digest.update(kind.as_bytes());
    for part in parts {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    format!("{kind}-sha256:{}", hex::encode(digest.finalize()))
}

fn usable_thread(value: Option<String>) -> Option<String> {
    // Preserve the durable notice even when a malformed peer cannot be routed
    // to a conversation. Do not manufacture a different provider thread ID.
    value.filter(|id| super::client::valid_meta_peer_id(id))
}

/// 将已验签的 Meta Webhook 载荷解析为规范化事件列表。
pub fn parse_meta_webhook_events(
    raw_body: &[u8],
) -> Result<Vec<NormalizedWebhookEvent>, MetaWebhookParseError> {
    let payload = envelopes(raw_body)?;
    let channel = match payload.object.as_str() {
        "page" => ChatChannel::Facebook,
        "instagram" => ChatChannel::Instagram,
        _ => return Ok(Vec::new()),
    };
    let mut events = Vec::new();
    let mut malformed = 0usize;
    for raw_entry in payload.entry {
        let Ok(entry) = serde_json::from_value::<MetaEntry>(raw_entry) else {
            malformed += 1;
            continue;
        };
        for raw_item in entry.messaging {
            let Ok(item) = serde_json::from_value::<MetaMessagingItem>(raw_item) else {
                malformed += 1;
                continue;
            };
            let sender_id = item.sender.as_ref().map(|s| s.id.clone());
            let recipient_id = item.recipient.as_ref().map(|r| r.id.clone());
            // Ignore metadata events without well-formed scoped identity; never
            // invent a deduplication key for messages without a provider ID.
            if let Some(msg) = item.message {
                // Dashboard self-tests must not activate a pending connection,
                // open a reply window, or notify operators.
                if msg.is_self == Some(true) {
                    continue;
                }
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
                let Some(mid) = msg.mid.filter(|id| !id.trim().is_empty()) else {
                    malformed += 1;
                    continue;
                };
                let text = super::client::message_text(msg.text, msg.is_unsupported);
                // Instagram archives this value before the notification layer
                // builds its own bounded snippet. Do not clip the stored text.
                let message_preview = if channel == ChatChannel::Instagram {
                    text.filter(|_| msg.is_deleted != Some(true))
                        .map(|mut body| {
                            body.retain(|c| c != '\0');
                            body
                        })
                } else {
                    text.map(|t| t.trim().chars().filter(|c| *c != '\0').take(240).collect())
                };
                events.push(NormalizedWebhookEvent {
                    interaction: super::client::interaction(&msg.reply_to, &msg.quick_reply),
                    event_ms: item.timestamp,
                    provider: ChatProviderKind::Meta,
                    channel: Some(channel),
                    event_id: bounded_event_id(
                        if msg.is_deleted == Some(true) {
                            "delete"
                        } else {
                            "message"
                        },
                        &[&entry.id, &mid],
                    ),
                    provider_account_id: Some(entry.id.clone()),
                    external_thread_key: usable_thread(if is_echo {
                        recipient_id
                    } else {
                        sender_id
                    }),
                    external_message_id: Some(mid),
                    sender_name: None,
                    attachments: super::client::history_media(&msg.attachments),
                    message_preview,
                    kind: if msg.is_deleted == Some(true) {
                        NormalizedWebhookEventKind::MessageDeleted
                    } else if is_echo {
                        NormalizedWebhookEventKind::MessageDeliveryUpdated(
                            MessageDeliveryStatus::Sent,
                        )
                    } else {
                        NormalizedWebhookEventKind::MessageReceived
                    },
                });
            } else if let Some(delivery) = item.delivery {
                if channel != ChatChannel::Facebook
                    || recipient_id.as_deref() != Some(entry.id.as_str())
                    || sender_id.is_none()
                {
                    continue;
                }
                // Page delivery reports can include both per-message IDs and
                // a cumulative *exclusive* timestamp. Chat Core stores an
                // inclusive through_ms (as used by the Page read event).
                if let Some(ms) = delivery.watermark.filter(|&ms| ms > 1)
                    && let Some(peer) = usable_thread(sender_id.clone())
                {
                    events.push(NormalizedWebhookEvent {
                        interaction: None,
                        event_ms: None,
                        provider: ChatProviderKind::Meta,
                        channel: Some(channel),
                        event_id: bounded_event_id(
                            "delivered-through",
                            &[&entry.id, &peer, &ms.to_string()],
                        ),
                        provider_account_id: Some(entry.id.clone()),
                        external_thread_key: Some(peer),
                        external_message_id: None,
                        sender_name: None,
                        message_preview: None,
                        attachments: Vec::new(),
                        kind: NormalizedWebhookEventKind::DeliveryWatermark {
                            status: MessageDeliveryStatus::Delivered,
                            through_ms: ms - 1,
                        },
                    });
                }
                for raw_mid in delivery.mids {
                    let Some(mid) = raw_mid
                        .as_str()
                        .filter(|mid| !mid.is_empty())
                        .map(str::to_owned)
                    else {
                        malformed += 1;
                        continue;
                    };
                    events.push(NormalizedWebhookEvent {
                        interaction: None,
                        event_ms: None,
                        provider: ChatProviderKind::Meta,
                        channel: Some(channel),
                        event_id: bounded_event_id("delivery", &[&entry.id, &mid]),
                        provider_account_id: Some(entry.id.clone()),
                        external_thread_key: usable_thread(sender_id.clone()),
                        external_message_id: Some(mid),
                        sender_name: None,
                        message_preview: None,
                        attachments: Vec::new(),
                        kind: NormalizedWebhookEventKind::MessageDeliveryUpdated(
                            MessageDeliveryStatus::Delivered,
                        ),
                    });
                }
            } else if let Some(read) = item.read {
                if recipient_id.as_deref() != Some(entry.id.as_str()) {
                    continue;
                }
                let Some(peer) = usable_thread(sender_id) else {
                    continue;
                };
                let (event_id, external_message_id, kind) = match channel {
                    ChatChannel::Instagram => {
                        // A dashboard self-test may also produce a read event
                        // without message.is_self. It has no distinct customer.
                        if peer == entry.id {
                            continue;
                        }
                        let Some(mid) = read.mid.filter(|s| !s.trim().is_empty()) else {
                            continue;
                        };
                        (
                            bounded_event_id("seen", &[&entry.id, &peer, &mid]),
                            Some(mid),
                            NormalizedWebhookEventKind::MessageDeliveryUpdated(
                                MessageDeliveryStatus::Read,
                            ),
                        )
                    }
                    ChatChannel::Facebook => {
                        let Some(ms) = read.watermark.filter(|&ms| ms > 0) else {
                            continue;
                        };
                        (
                            bounded_event_id("read", &[&entry.id, &peer, &ms.to_string()]),
                            None,
                            NormalizedWebhookEventKind::DeliveryWatermark {
                                status: MessageDeliveryStatus::Read,
                                through_ms: ms,
                            },
                        )
                    }
                    _ => continue,
                };
                events.push(NormalizedWebhookEvent {
                    interaction: None,
                    event_ms: None,
                    provider: ChatProviderKind::Meta,
                    channel: Some(channel),
                    event_id,
                    provider_account_id: Some(entry.id.clone()),
                    external_thread_key: Some(peer),
                    external_message_id,
                    sender_name: None,
                    message_preview: None,
                    attachments: Vec::new(),
                    kind,
                });
            }
        }
    }
    if malformed > 0 {
        // Do not log raw messages, identifiers or secrets.
        tracing::warn!(malformed, "Skipped malformed Meta webhook items");
    }
    Ok(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unified_login_batches_exclude_self_tests_and_reject_mixed_channels() {
        let body = br#"[{"object":"instagram","entry":[{"id":"100","messaging":[
            {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"test","is_self":true}},
            {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"real"}}
        ]}]},{"object":"instagram","entry":[{"id":"300","messaging":[
            {"sender":{"id":"400"},"recipient":{"id":"300"},"read":{"mid":"seen"}}
        ]}]}]"#;
        assert_eq!(meta_webhook_channel(body), Ok(Some(ChatChannel::Instagram)));
        let events = parse_meta_webhook_events(body).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].external_message_id.as_deref(), Some("real"));
        assert_eq!(events[1].provider_account_id.as_deref(), Some("300"));
        assert_eq!(events[1].external_message_id.as_deref(), Some("seen"));
        let mixed = br#"[{"object":"instagram"},{"object":"page"}]"#;
        assert!(meta_webhook_channel(mixed).is_err());
        assert!(parse_meta_webhook_events(mixed).is_err());
    }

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
    fn instagram_self_seen_and_blank_message_ids_do_not_confirm_real_delivery() {
        let body = br#"{"object":"instagram","entry":[{"id":"100","messaging":[
          {"sender":{"id":"100"},"recipient":{"id":"100"},"read":{"mid":"self"}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"  ","text":"no identity"}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"read":{"mid":"real"}}
        ]}]}"#;
        let events = parse_meta_webhook_events(body).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].external_message_id.as_deref(), Some("real"));
    }

    #[test]
    fn receipts_keep_instagram_message_ids_separate_from_page_watermarks() {
        let ig = parse_meta_webhook_events(
            br#"{"object":"instagram","entry":[{"id":"100","messaging":[
          {"sender":{"id":"200"},"recipient":{"id":"100"},"read":{"mid":"IG-mid"}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"read":{"watermark":1000}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"delivery":{"mids":["fb-only"]}}
        ]}]}"#,
        )
        .unwrap();
        assert_eq!(ig.len(), 1);
        assert_eq!(ig[0].external_message_id.as_deref(), Some("IG-mid"));
        assert_eq!(
            ig[0].kind,
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Read)
        );
        let page = parse_meta_webhook_events(
            br#"{"object":"page","entry":[{"id":"100","messaging":[
          {"sender":{"id":"200"},"recipient":{"id":"100"},"delivery":{"watermark":2000}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"read":{"watermark":1000}},
          {"sender":{"id":"200"},"recipient":{"id":"999"},"read":{"watermark":3000}}
        ]}]}"#,
        )
        .unwrap();
        assert_eq!(page.len(), 2);
        assert_eq!(
            page[0].kind,
            NormalizedWebhookEventKind::DeliveryWatermark {
                status: MessageDeliveryStatus::Delivered,
                through_ms: 1999
            }
        );
        assert_eq!(
            page[1].kind,
            NormalizedWebhookEventKind::DeliveryWatermark {
                status: MessageDeliveryStatus::Read,
                through_ms: 1000
            }
        );
    }

    #[test]
    fn page_delivery_combines_message_ids_with_the_exclusive_watermark() {
        let events = parse_meta_webhook_events(
            br#"{"object":"page","entry":[{"id":"100","messaging":[
              {"sender":{"id":"200"},"recipient":{"id":"100"},"delivery":{"mids":["m3"],"watermark":2500}}
            ]}]}"#,
        )
        .unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].external_thread_key.as_deref(), Some("200"));
        assert_eq!(
            events[0].kind,
            NormalizedWebhookEventKind::DeliveryWatermark {
                status: MessageDeliveryStatus::Delivered,
                through_ms: 2499
            }
        );
        assert_eq!(events[1].external_message_id.as_deref(), Some("m3"));
        assert_eq!(
            events[1].kind,
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Delivered)
        );
    }

    #[test]
    fn bounds_opaque_receipt_ids_and_isolates_malformed_batch_items() {
        let long_mid = "m".repeat(1024);
        let payload = serde_json::json!({"object":"page","entry":[{"id":"100","messaging":[
            {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":long_mid,"text":"a\0b"}},
            {"sender":{"id":"200"},"recipient":{"id":"100"},"message":42},
            {"sender":{"id":"200"},"recipient":{"id":"100"},"delivery":{"mids":[5,"ok-delivery"]}},
            {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"m-normal","text":"after"}}
        ]}]});
        let events = parse_meta_webhook_events(payload.to_string().as_bytes()).unwrap();
        assert_eq!(events.len(), 3);
        assert!(events[0].event_id.starts_with("message-sha256:"));
        assert!(events[0].event_id.len() <= 512);
        assert_eq!(
            events[0].external_message_id.as_deref(),
            Some(long_mid.as_str())
        );
        assert_eq!(events[0].message_preview.as_deref(), Some("ab"));
        assert_eq!(events[1].event_id, "delivery:100:ok-delivery");
        assert_eq!(events[2].event_id, "message:100:m-normal");
        assert_eq!(
            events[0].event_id,
            bounded_event_id("message", &["100", &long_mid])
        );
        let a = bounded_event_id("message", &["100", "bad\0mid"]);
        assert!(!a.contains('\0'));
        assert_ne!(a, bounded_event_id("message", &["100", "badmid"]));
    }

    #[test]
    fn instagram_history_preserves_full_text_and_classifies_echo_and_deletion() {
        let long = format!("  {}\n尾行  ", "甲".repeat(300));
        let payload = serde_json::json!({"object":"instagram","entry":[{"id":"100","messaging":[
            {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"a","text":long}},
            {"sender":{"id":"100"},"recipient":{"id":"200"},"message":{"mid":"b","text":long,"is_echo":true}},
            {"sender":{"id":"100"},"recipient":{"id":"200"},"message":{"mid":"b","text":"discard","is_deleted":true}}
        ]}]});
        let events = parse_meta_webhook_events(payload.to_string().as_bytes()).unwrap();
        assert_eq!(events.len(), 3);
        assert!(
            events
                .iter()
                .all(|e| e.external_thread_key.as_deref() == Some("200"))
        );
        assert_eq!(events[0].kind, NormalizedWebhookEventKind::MessageReceived);
        assert_eq!(events[0].message_preview.as_deref(), Some(long.as_str()));
        assert_eq!(
            events[1].kind,
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Sent)
        );
        assert_eq!(events[1].message_preview.as_deref(), Some(long.as_str()));
        assert_eq!(events[2].kind, NormalizedWebhookEventKind::MessageDeleted);
        assert!(events[2].message_preview.is_none());
    }

    #[test]
    fn unsupported_events_do_not_hide_real_text_or_create_blank_previews() {
        let body = br#"{"object":"instagram","entry":[{"id":"100","messaging":[
          {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"m1","text":" ","is_unsupported":true}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"m2","text":"caption","is_unsupported":true}}
        ]}]}"#;
        let events = parse_meta_webhook_events(body).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(
            events[0].message_preview.as_deref(),
            Some("平台不支持显示此消息内容")
        );
        assert_eq!(events[1].message_preview.as_deref(), Some("caption"));
    }

    #[test]
    fn rejects_missing_ids_and_wrong_account_binding_without_synthetic_receipts() {
        let body = br#"{"object":"page","entry":[{"id":"100","messaging":[
          {"sender":{"id":"200"},"recipient":{"id":"999"},"message":{"mid":"cross","text":"cross"}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"text":"missing mid"}},
          {"sender":{"id":"100"},"recipient":{"id":"200"},"message":{"mid":"m2","is_echo":true,"text":"reply"}},
          {"sender":{"id":"200"},"recipient":{"id":"100"},"timestamp":1767225601000,
            "message":{"mid":"m3","text":"inbound","reply_to":{"mid":"m2"},"quick_reply":{"payload":"yes"}}}
        ]}]}"#;
        assert_eq!(meta_webhook_channel(body), Ok(Some(ChatChannel::Facebook)));
        let events = parse_meta_webhook_events(body).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].external_thread_key.as_deref(), Some("200"));
        assert_eq!(events[1].external_thread_key.as_deref(), Some("200"));
        let chosen = events[1].interaction.as_ref().unwrap();
        assert_eq!(events[1].event_ms, Some(1767225601000));
        assert_eq!(chosen.reply_to_external_message_id.as_deref(), Some("m2"));
        assert_eq!(chosen.quick_reply_payload.as_deref(), Some("yes"));
        assert_eq!(
            events[0].kind,
            NormalizedWebhookEventKind::MessageDeliveryUpdated(MessageDeliveryStatus::Sent)
        );
        assert_eq!(events[1].kind, NormalizedWebhookEventKind::MessageReceived);
    }
}
