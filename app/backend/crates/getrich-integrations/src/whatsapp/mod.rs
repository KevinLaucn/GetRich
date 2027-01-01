//! WhatsApp Cloud API. No redirects, provider URLs in errors, or automatic POST retries.
mod events;
mod templates;
pub use events::parse_events;
pub use templates::{Template, render_template, template_create, template_identity};

use crate::meta::client::{
    META_GRAPH_VERSION, MetaGraphErrorEnvelope, map_meta_error, read_bounded_json,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use getrich_core::chat::{
    ChatCoreError as Error, SendMessageCommand, capabilities::CHAT_FILE_BYTES,
};
use reqwest::{Client, RequestBuilder, Url};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub fn valid_id(id: &str) -> bool {
    (1..=32).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

pub fn valid_recipient(id: &str) -> bool {
    if let Some((country, suffix)) = id.split_once('.') {
        let suffix = suffix.strip_prefix("ENT.").unwrap_or(suffix);
        return country.len() == 2
            && country.bytes().all(|b| b.is_ascii_uppercase())
            && (1..=128).contains(&suffix.len())
            && suffix.bytes().all(|b| b.is_ascii_alphanumeric());
    }
    (6..=15).contains(&id.len()) && valid_id(id) && !id.starts_with('0')
}

pub struct Cloud<'a> {
    http: &'a Client,
    token: &'a str,
    base: &'a str,
}

impl<'a> Cloud<'a> {
    pub fn new(http: &'a Client, token: &'a str) -> Self {
        Self {
            http,
            token,
            base: "https://graph.facebook.com",
        }
    }

    fn endpoint(&self, id: &str, edge: &str) -> Result<String, Error> {
        if !valid_id(id) || self.token.trim().is_empty() {
            return Err(Error::InvalidTarget);
        }
        Ok(format!("{}/{META_GRAPH_VERSION}/{id}{edge}", self.base))
    }

    async fn request(&self, req: RequestBuilder, writes: bool) -> Result<Value, Error> {
        let uncertain = |_| {
            if writes {
                Error::UncertainDelivery
            } else {
                Error::UpstreamUnavailable
            }
        };
        let res = req
            .bearer_auth(self.token)
            .send()
            .await
            .map_err(uncertain)?;
        let status = res.status();
        if !status.is_success() {
            let detail = read_bounded_json::<MetaGraphErrorEnvelope>(res)
                .await
                .ok()
                .map(|v| v.error);
            let code = detail.as_ref().and_then(|v| v.code);
            if status.is_server_error() || status.is_redirection() || status.as_u16() == 408 {
                return Err(if writes {
                    Error::UncertainDelivery
                } else {
                    Error::UpstreamUnavailable
                });
            }
            // Expose only stable local reasons. Graph may include the recipient or
            // message content in its error text, which must never leave this layer.
            let refused = |reason: &str| Error::Refused {
                status: status.as_u16(),
                detail: Some(reason.to_owned()),
            };
            return Err(match code {
                _ if status.as_u16() == 429 => Error::RateLimited,
                Some(131005) => Error::PermissionDenied,
                Some(131030) => refused("whatsapp_recipient_not_allowed"),
                Some(132000 | 132012) => refused("whatsapp_template_parameters"),
                Some(132001 | 132015 | 132016) => refused("whatsapp_template_changed"),
                Some(131047) => Error::ReplyWindowClosed,
                Some(130429 | 131056 | 131048) => Error::RateLimited,
                _ => map_meta_error(status.as_u16(), detail),
            });
        }
        read_bounded_json(res).await.map_err(|_| {
            if writes {
                Error::UncertainDelivery
            } else {
                Error::UpstreamUnavailable
            }
        })
    }

    // Rebuild each page from the fixed Graph origin. Never follow a returned paging URL.
    async fn page(
        &self,
        id: &str,
        edge: &str,
        fields: &str,
        after: Option<&str>,
    ) -> Result<(Vec<Value>, Option<String>), Error> {
        let mut req = self
            .http
            .get(self.endpoint(id, edge)?)
            .query(&[("fields", fields), ("limit", "50")]);
        if let Some(cursor) = after {
            if cursor.is_empty() || cursor.len() > 2048 {
                return Err(Error::InvalidTarget);
            }
            req = req.query(&[("after", cursor)]);
        }
        let mut value = self.request(req, false).await?;
        let next = if !value["paging"]["next"].is_null() {
            if !value["paging"]["next"]
                .as_str()
                .is_some_and(|v| !v.is_empty())
            {
                return Err(Error::UpstreamUnavailable);
            }
            Some(
                value["paging"]["cursors"]["after"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 2048 && Some(*s) != after)
                    .ok_or(Error::UpstreamUnavailable)?
                    .to_owned(),
            )
        } else {
            None
        };
        let items = value["data"]
            .as_array_mut()
            .ok_or(Error::UpstreamUnavailable)?;
        Ok((std::mem::take(items), next))
    }

    pub async fn verify_number(&self, waba: &str, phone: &str) -> Result<String, Error> {
        let mut after = None;
        for _ in 0..20 {
            let (rows, next) = self
                .page(
                    waba,
                    "/phone_numbers",
                    "id,display_phone_number",
                    after.as_deref(),
                )
                .await?;
            // Only absence from a complete, well-formed listing is evidence
            // that the current grant lost this number. A 404 or malformed row isn't.
            if rows
                .iter()
                .any(|row| !row["id"].as_str().is_some_and(valid_id))
            {
                return Err(Error::UpstreamUnavailable);
            }
            if let Some(row) = rows.iter().find(|r| r["id"] == phone) {
                return row["display_phone_number"]
                    .as_str()
                    .filter(|v| !v.is_empty() && v.len() <= 64)
                    .map(str::to_owned)
                    .ok_or(Error::UpstreamUnavailable);
            }
            if next.is_none() {
                return Err(Error::Conflict("whatsapp_phone_missing"));
            }
            after = next;
        }
        Err(Error::UpstreamUnavailable)
    }

    async fn send(
        &self,
        phone: &str,
        recipient: &str,
        mut payload: Value,
    ) -> Result<(String, Option<String>, bool), Error> {
        if !valid_recipient(recipient) {
            return Err(Error::InvalidTarget);
        }
        payload["messaging_product"] = json!("whatsapp");
        payload["recipient_type"] = json!("individual");
        payload[if recipient.contains('.') {
            "recipient"
        } else {
            "to"
        }] = json!(recipient);
        let response = self
            .request(
                self.http
                    .post(self.endpoint(phone, "/messages")?)
                    .json(&payload),
                true,
            )
            .await?;
        let canonical = response["contacts"][0]["wa_id"]
            .as_str()
            .filter(|id| valid_id(id) && valid_recipient(id))
            .map(str::to_owned);
        let mid = response["messages"][0]["id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 512)
            .map(str::to_owned)
            .ok_or(Error::UncertainDelivery)?;
        let held = response["messages"][0]["message_status"] == "held_for_quality_assessment";
        Ok((mid, canonical, held))
    }
}

fn reply_payload(command: &SendMessageCommand) -> Result<Value, Error> {
    let text = &command.text;
    let mut payload = if let Some(file) = &command.attachment {
        let link = &file.source.as_ref().ok_or(Error::InvalidTarget)?.0;
        if !Url::parse(link).is_ok_and(|url| url.scheme() == "https" && url.has_host()) {
            return Err(Error::InvalidTarget);
        }
        let kind = match file.kind {
            "image" | "video" | "audio" => file.kind,
            "file" | "document" => "document",
            _ => return Err(Error::CapabilityUnsupported("attachment")),
        };
        let mut media = json!({"link":link});
        if !text.is_empty() {
            if kind == "audio" || text.chars().count() > 1024 {
                return Err(Error::CapabilityUnsupported("attachment_caption"));
            }
            media["caption"] = json!(text);
        }
        json!({"type":kind,(kind):media})
    } else {
        if text.trim().is_empty() || text.chars().count() > 4096 {
            return Err(Error::InvalidTarget);
        }
        json!({"type":"text","text":{"body":text}})
    };
    if let Some(interaction) = &command.interaction {
        if !interaction.quick_replies.is_empty() || interaction.quick_reply_payload.is_some() {
            return Err(Error::CapabilityUnsupported("quick_replies"));
        }
        if let Some(id) = &interaction.reply_to_external_message_id {
            payload["context"] = json!({"message_id":id});
        }
    }
    Ok(payload)
}

pub async fn send_reply(
    http: &Client,
    token: &str,
    phone_id: &str,
    recipient: &str,
    command: &SendMessageCommand,
) -> Result<String, Error> {
    if command.external_thread_key != recipient {
        return Err(Error::InvalidTarget);
    }
    Cloud::new(http, token)
        .send(phone_id, recipient, reply_payload(command)?)
        .await
        .map(|(id, _, _)| id)
}

pub async fn send_template(
    http: &Client,
    token: &str,
    phone_id: &str,
    recipient: &str,
    template: &Value,
) -> Result<(String, Option<String>, bool), Error> {
    Cloud::new(http, token)
        .send(
            phone_id,
            recipient,
            json!({"type":"template","template":template}),
        )
        .await
}

pub async fn mark_read(
    http: &Client,
    token: &str,
    phone_id: &str,
    wamid: &str,
) -> Result<(), Error> {
    if wamid.is_empty() || wamid.len() > 512 {
        return Err(Error::InvalidTarget);
    }
    let cloud = Cloud::new(http, token);
    let response = cloud
        .request(
            http.post(cloud.endpoint(phone_id, "/messages")?)
                .json(&json!({"messaging_product":"whatsapp","status":"read","message_id":wamid})),
            true,
        )
        .await?;
    if response["success"] != true {
        return Err(Error::UpstreamUnavailable);
    }
    Ok(())
}

fn media_size(meta: &Value) -> Result<Option<usize>, Error> {
    if meta["file_size"].is_null() {
        return Ok(None);
    }
    let size = meta["file_size"]
        .as_u64()
        .or_else(|| meta["file_size"].as_str()?.parse::<u64>().ok())
        .filter(|n| (1..=CHAT_FILE_BYTES as u64).contains(n))
        .ok_or(Error::InvalidTarget)?;
    Ok(Some(size as usize))
}

fn verify_media(meta: &Value, bytes: &[u8]) -> Result<(), Error> {
    if bytes.is_empty() || media_size(meta)?.is_some_and(|n| n != bytes.len()) {
        return Err(Error::UpstreamUnavailable);
    }
    if let Some(expected) = meta.get("sha256").filter(|v| !v.is_null()) {
        let expected = expected.as_str().ok_or(Error::UpstreamUnavailable)?;
        let digest = Sha256::digest(bytes);
        if !expected.eq_ignore_ascii_case(&hex::encode(digest))
            && expected != STANDARD.encode(digest)
        {
            return Err(Error::UpstreamUnavailable);
        }
    }
    Ok(())
}

pub async fn download_media(
    http: &Client,
    token: &str,
    phone_id: &str,
    media_id: &str,
) -> Result<Vec<u8>, Error> {
    if !valid_id(phone_id) {
        return Err(Error::InvalidTarget);
    }
    let cloud = Cloud::new(http, token);
    let meta = cloud
        .request(
            http.get(cloud.endpoint(media_id, "")?)
                .query(&[("phone_number_id", phone_id)]),
            false,
        )
        .await?;
    let url = Url::parse(meta["url"].as_str().ok_or(Error::InvalidTarget)?)
        .map_err(|_| Error::InvalidTarget)?;
    if url.scheme() != "https"
        || url.host_str() != Some("lookaside.fbsbx.com")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || meta["id"] != media_id
        || meta
            .get("messaging_product")
            .is_some_and(|v| v != "whatsapp")
    {
        return Err(Error::InvalidTarget);
    }
    let limit = media_size(&meta)?.unwrap_or(CHAT_FILE_BYTES);
    let mut res = http
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| Error::UpstreamUnavailable)?;
    if res.status() != reqwest::StatusCode::OK
        || res.content_length().is_some_and(|size| size > limit as u64)
    {
        return Err(Error::UpstreamUnavailable);
    }
    let mut bytes = Vec::new();
    while let Some(part) = res.chunk().await.map_err(|_| Error::UpstreamUnavailable)? {
        if bytes.len() + part.len() > limit {
            return Err(Error::InvalidTarget);
        }
        bytes.extend_from_slice(&part);
    }
    // Chat Core performs the shared blocking decoder/format checks before storage.
    verify_media(&meta, &bytes)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests;
