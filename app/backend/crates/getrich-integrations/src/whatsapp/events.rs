use super::{valid_id, valid_recipient};
use getrich_core::chat::{
    ChatAttachmentMeta, ChatChannel, ChatCoreError, ChatInteraction, ChatProviderKind, MediaUrl,
    MessageDeliveryStatus as Status, NormalizedWebhookEvent as Event,
    NormalizedWebhookEventKind as Kind,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}
fn list(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

pub fn parse_events(raw: &[u8], waba: &str, phone: &str) -> Result<Vec<Event>, ChatCoreError> {
    let data: Value = serde_json::from_slice(raw).map_err(|_| ChatCoreError::InvalidTarget)?;
    if data["object"] != "whatsapp_business_account" || !data["entry"].is_array() {
        return Err(ChatCoreError::InvalidTarget);
    }
    let mut events = Vec::new();
    for entry in list(&data["entry"]).filter(|entry| entry["id"] == waba) {
        for change in list(&entry["changes"]).filter(|c| c["field"] == "messages") {
            let v = &change["value"];
            if v["messaging_product"] != "whatsapp" || v["metadata"]["phone_number_id"] != phone {
                continue;
            }
            for (item, status) in list(&v["messages"])
                .map(|m| (m, false))
                .chain(list(&v["statuses"]).map(|s| (s, true)))
            {
                let Some(event) = normalize(item, status, v, phone) else {
                    continue;
                };
                // A send to a BSUID may later report both recipient IDs.
                // Apply status evidence at each signed key, never merge peers
                // or duplicate inbound messages, notifications or sends.
                if status
                    && let Some(bsuid) = text(&item["recipient_user_id"])
                        .filter(|s| s.contains('.') && valid_recipient(s))
                    && event.external_thread_key.as_deref() != Some(bsuid)
                {
                    let mut alias = event.clone();
                    alias.external_thread_key = Some(bsuid.to_owned());
                    alias.event_id = status_key(&event.event_id, bsuid);
                    events.push(alias);
                }
                events.push(event);
            }
        }
    }
    Ok(events)
}

fn status_key(base: &str, peer: &str) -> String {
    format!(
        "wa:status:{}",
        hex::encode(Sha256::digest(format!("{base}:{peer}")))
    )
}
fn normalize(row: &Value, receipt: bool, v: &Value, phone: &str) -> Option<Event> {
    if row.get("group_id").is_some() || row["recipient_type"] == "group" {
        return None;
    }
    let mid = text(&row["id"]).filter(|id| id.len() <= 512 && !id.chars().any(char::is_control))?;
    let seconds = text(&row["timestamp"])?.parse::<i64>().ok()?;
    let ms = seconds.checked_mul(1000)?;
    let now = chrono::Utc::now().timestamp_millis();
    if ms <= 0 || ms > now + 300_000 {
        return None;
    }
    // A small clock skew should not discard the customer's reply window or
    // extend it beyond the first observed receipt.
    let ms = ms.min(now);
    let (number, bsuid) = if receipt {
        ("recipient_id", "recipient_user_id")
    } else {
        ("from", "from_user_id")
    };
    let peer = text(&row[number])
        .filter(|s| valid_id(s) && valid_recipient(s))
        .or_else(|| text(&row[bsuid]).filter(|s| s.contains('.') && valid_recipient(s)))?;
    let mut event = Event {
        provider: ChatProviderKind::Meta,
        channel: Some(ChatChannel::Whatsapp),
        event_ms: Some(ms),
        event_id: String::new(),
        provider_account_id: Some(phone.into()),
        external_thread_key: Some(peer.into()),
        external_message_id: Some(mid.into()),
        kind: Kind::MessageReceived,
        attachments: Vec::new(),
        sender_name: None,
        interaction: None,
        message_preview: None,
    };
    let label = if receipt {
        let state = text(&row["status"])?;
        event.kind = Kind::MessageDeliveryUpdated(match state {
            "sent" => Status::Sent,
            "delivered" => Status::Delivered,
            "read" => Status::Read,
            "failed" => Status::Failed,
            _ => return None,
        });
        state
    } else {
        event.sender_name = list(&v["contacts"])
            .find(|c| c["wa_id"] == peer || c["user_id"] == peer)
            .and_then(|c| text(&c["profile"]["name"]))
            .map(|name| {
                name.chars()
                    .filter(|c| !c.is_control())
                    .take(100)
                    .collect::<String>()
            })
            .filter(|name| !name.trim().is_empty());
        let kind = text(&row["type"])?;
        let value = &row[kind];
        let content = match kind {
            "text" => text(&value["body"])?,
            "image" | "video" | "audio" | "document" | "sticker" => {
                let id = text(&value["id"]).filter(|v| valid_id(v))?;
                let mime = text(&value["mime_type"])
                    .filter(|mime| !mime.chars().any(char::is_control))
                    .unwrap_or("application/octet-stream");
                let filename =
                    crate::chat_media::safe_name(text(&value["filename"]).unwrap_or(kind));
                event.attachments.push(ChatAttachmentMeta {
                    id: id.to_owned(),
                    media_type: mime.split(';').next()?.chars().take(100).collect(),
                    filename,
                    byte_size: None,
                    width: None,
                    height: None,
                    url: None,
                    thumbnail_url: None,
                    source: Some(MediaUrl(id.into())),
                    external_only: false,
                });
                text(&value["caption"]).unwrap_or("")
            }
            "button" => text(&value["text"])?,
            "interactive" => text(&value["button_reply"]["title"])
                .or_else(|| text(&value["list_reply"]["title"]))
                .unwrap_or("[互动消息]"),
            "reaction" | "system" => return None,
            _ => "[暂不支持的 WhatsApp 消息]",
        };
        // PostgreSQL text cannot contain NUL. Preserve ordinary newlines and
        // tabs without making the webhook batch permanently uncommittable.
        event.message_preview = Some(content.chars().filter(|c| *c != '\0').take(4096).collect());
        if let Some(id) = text(&row["context"]["id"])
            .filter(|s| s.len() <= 512 && !s.chars().any(char::is_control))
        {
            event.interaction = Some(ChatInteraction {
                reply_to_external_message_id: Some(id.into()),
                ..Default::default()
            });
        }
        "received"
    };
    event.event_id = format!(
        "wa:{label}:{}",
        hex::encode(Sha256::digest(format!("{phone}:{mid}")))
    );
    if receipt && peer.contains('.') {
        event.event_id = status_key(&event.event_id, peer);
    }
    Some(event)
}

#[test]
fn normalize_caps_minor_clock_skew_and_rejects_far_future() {
    let now = chrono::Utc::now().timestamp();
    let message = |offset: i64| {
        serde_json::json!({"id":"wamid.skew","timestamp":(now+offset).to_string(),
        "from":"16505551234","type":"text","text":{"body":"test"}})
    };
    let event = normalize(&message(30), false, &Value::Null, "123").unwrap();
    assert!(
        event
            .event_ms
            .is_some_and(|t| t >= now * 1000 && t <= chrono::Utc::now().timestamp_millis())
    );
    assert!(normalize(&message(360), false, &Value::Null, "123").is_none());
}

#[test]
fn webhook_text_is_storable_without_losing_line_breaks() {
    let item = serde_json::json!({"id":"wamid.fixture","timestamp":"1700000000","from":"16505551234",
        "type":"image","image":{"id":"222","caption":"line\0\ntwo","mime_type":"image/\0png"},
        "context":{"id":"invalid\0"}});
    let payload =
        serde_json::json!({"contacts":[{"wa_id":"16505551234","profile":{"name":"A\0B"}}]});
    let event = normalize(&item, false, &payload, "123").unwrap();
    assert_eq!(event.sender_name.as_deref(), Some("AB"));
    assert_eq!(event.message_preview.as_deref(), Some("line\ntwo"));
    assert_eq!(event.attachments[0].media_type, "application/octet-stream");
    assert!(event.interaction.is_none());
}

#[test]
fn cloud_status_keeps_bsuid_evidence_when_phone_becomes_visible() {
    let parse = |number: Value| {
        let raw = serde_json::json!({"object":"whatsapp_business_account","entry":[{"id":"1","changes":[
            {"field":"messages","value":{"messaging_product":"whatsapp","metadata":{"phone_number_id":"2"},
             "statuses":[{"id":"wamid.fixture","timestamp":"1700000000","status":"delivered",
                 "recipient_id":number,"recipient_user_id":"US.12345678"}]}}
        ]}]});
        parse_events(raw.to_string().as_bytes(), "1", "2").unwrap()
    };
    let one = parse(Value::Null);
    let both = parse(serde_json::json!("16505551234"));
    assert_eq!(one.len(), 1);
    assert_eq!(both.len(), 2);
    assert_eq!(one[0].event_id, both[0].event_id);
    assert_ne!(both[0].event_id, both[1].event_id);
    assert!(
        both.iter()
            .all(|e| e.kind == Kind::MessageDeliveryUpdated(Status::Delivered))
    );
}
