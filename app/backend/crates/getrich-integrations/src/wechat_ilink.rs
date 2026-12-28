//! Stateless, self-binding-only iLink client. The caller owns credentials, poll
//! leases, cursor commits and the decision to send. Protocol reference:
//! https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/docs/protocol_zh_CN.md

use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Client, Method, RequestBuilder};
use serde_json::{Value, json};
use std::time::Duration;

pub const BASE_URL: &str = "https://ilinkai.weixin.qq.com";
/// Last reviewed stable plugin. Never use the registry result as a wire version.
pub const PROTOCOL_VERSION: &str = "2.4.10";
const PACKAGE: &str = "@tencent-weixin/openclaw-weixin";
const LATEST: &str = "https://registry.npmjs.org/@tencent-weixin%2fopenclaw-weixin/latest";
const MAX_BODY: usize = 2 * 1024 * 1024;

#[derive(Clone)]
pub struct IlinkClient {
    http: Client,
    #[cfg(test)]
    fixture_origin: Option<String>,
}

// Keep upstream bodies, bearer tokens and PIN-bearing request URLs out of logs.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    Expired,
    Refused,
    RateLimited,
    Uncertain,
    Unavailable,
}

pub struct Qr {
    pub key: String,
    pub content: String,
}

pub enum LoginStatus {
    Waiting,
    Scanned,
    NeedPin,
    Expired,
    Blocked,
    AlreadyBound,
    Redirect(String),
    Confirmed {
        bot_id: String,
        owner_id: String,
        token: String,
        base_url: String,
    },
}

pub struct Batch {
    pub cursor: Option<String>,
    pub messages: Vec<InboundMessage>,
}

pub struct InboundMessage {
    pub id: String,
    pub from: String,
    pub to: String,
    pub text: String,
    pub context_token: Option<String>,
    pub timestamp_ms: i64,
}

/// Encode the display payload locally. It is never a URL for the browser or
/// an external QR service to fetch.
pub fn qr_data_url(content: &str) -> Result<String, Error> {
    if content.is_empty() || content.len() > 2048 {
        return Err(Error::Refused);
    }
    let code = qrcode::QrCode::new(content.as_bytes()).map_err(|_| Error::Refused)?;
    let png = code
        .render::<image::Luma<u8>>()
        .module_dimensions(6, 6)
        .build();
    let mut bytes = std::io::Cursor::new(Vec::new());
    png.write_to(&mut bytes, image::ImageFormat::Png)
        .map_err(|_| Error::Unavailable)?;
    Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(bytes.into_inner())
    ))
}

// Validate both on receipt and before attaching credentials from storage.
// A login redirect selects a Tencent IDC host, never a path, port or query.
fn origin(raw: &str) -> Result<&str, Error> {
    let raw = raw.strip_suffix('/').unwrap_or(raw);
    let host = raw.strip_prefix("https://").ok_or(Error::Refused)?;
    let idc = host
        .strip_prefix("idc-")
        .and_then(|s| s.strip_suffix(".weixin.qq.com"))
        .is_some_and(|n| !n.is_empty() && n.len() <= 4 && n.bytes().all(|b| b.is_ascii_digit()));
    if raw == BASE_URL || host == "ilinkai.wechat.com" || idc {
        Ok(raw)
    } else {
        Err(Error::Refused)
    }
}

fn opaque(value: &Value, limit: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= limit && s.bytes().all(|b| b.is_ascii_graphic()))
}

fn login_status(body: &Value, current: &str) -> Result<LoginStatus, Error> {
    Ok(match body["status"].as_str().ok_or(Error::Unavailable)? {
        "wait" => LoginStatus::Waiting,
        "scaned" => LoginStatus::Scanned,
        s if s.contains("need_verifycode") => LoginStatus::NeedPin,
        "expired" => LoginStatus::Expired,
        "verify_code_blocked" => LoginStatus::Blocked,
        "binded_redirect" => LoginStatus::AlreadyBound,
        "scaned_but_redirect" => {
            let host = opaque(&body["redirect_host"], 128).ok_or(Error::Refused)?;
            LoginStatus::Redirect(origin(&format!("https://{host}"))?.to_owned())
        }
        "confirmed" => {
            let base = match body.get("baseurl") {
                Some(v) => v.as_str().ok_or(Error::Refused)?,
                None => current,
            };
            LoginStatus::Confirmed {
                bot_id: opaque(&body["ilink_bot_id"], 256)
                    .ok_or(Error::Refused)?
                    .to_owned(),
                owner_id: opaque(&body["ilink_user_id"], 256)
                    .ok_or(Error::Refused)?
                    .to_owned(),
                token: opaque(&body["bot_token"], 8192)
                    .ok_or(Error::Refused)?
                    .to_owned(),
                base_url: origin(base)?.to_owned(),
            }
        }
        _ => return Err(Error::Unavailable),
    })
}

// The wire value is uint64. Never round IDs via a floating-point conversion.
fn message_id(value: &Value) -> Option<String> {
    let id = match value {
        Value::String(raw) if raw.bytes().all(|b| b.is_ascii_digit()) => raw.parse::<u64>().ok()?,
        _ => value.as_u64()?,
    };
    (id != 0).then(|| id.to_string())
}

fn direct_text(msg: &Value) -> Option<InboundMessage> {
    if msg["message_type"] != 1
        || msg["message_state"] != 2
        || !(msg["group_id"].is_null() || msg["group_id"] == "")
        || !(msg["delete_time_ms"].is_null() || msg["delete_time_ms"] == 0)
    {
        return None;
    }
    // Never derive a command from a quote, transcription or mixed attachment.
    let [item] = msg["item_list"].as_array()?.as_slice() else {
        return None;
    };
    if item["type"] != 1 || item.get("is_completed").is_some_and(|v| v != true) {
        return None;
    }
    let text = item["text_item"]["text"].as_str()?;
    let timestamp_ms = msg["create_time_ms"].as_i64()?;
    if text.trim().is_empty() || text.contains('\0') || text.len() > 64 * 1024 || timestamp_ms <= 0
    {
        return None;
    }
    Some(InboundMessage {
        id: message_id(&msg["message_id"])?,
        from: opaque(&msg["from_user_id"], 256)?.to_owned(),
        to: opaque(&msg["to_user_id"], 256)?.to_owned(),
        text: text.to_owned(),
        context_token: opaque(&msg["context_token"], 16384).map(str::to_owned),
        timestamp_ms,
    })
}

fn batch(body: &Value) -> Result<Batch, Error> {
    let cursor = match body.get("get_updates_buf") {
        None => None,
        Some(v) if v == "" => None,
        Some(v) => Some(opaque(v, 65536).ok_or(Error::Unavailable)?.to_owned()),
    };
    let messages = match body.get("msgs") {
        None if body["ret"] == 0 || cursor.is_some() => Vec::new(),
        Some(Value::Array(list)) => list.iter().filter_map(direct_text).collect(),
        _ => return Err(Error::Unavailable),
    };
    Ok(Batch { cursor, messages })
}

fn stable_version(body: &Value) -> Result<String, Error> {
    let version = opaque(&body["version"], 32).ok_or(Error::Unavailable)?;
    if body["name"] != PACKAGE
        || version.split('.').count() != 3
        || version.split('.').any(|n| {
            (n.starts_with('0') && n.len() > 1)
                || !n.bytes().all(|b| b.is_ascii_digit())
                || n.parse::<u32>().is_err()
        })
    {
        return Err(Error::Unavailable);
    }
    Ok(version.to_owned())
}

fn business_result(body: &Value) -> Result<(), Error> {
    if body["ret"] == -14 || body["errcode"] == -14 {
        return Err(Error::Expired);
    }
    for key in ["ret", "errcode"] {
        if let Some(v) = body.get(key)
            && v.as_i64().ok_or(Error::Unavailable)? != 0
        {
            return Err(Error::Refused);
        }
    }
    Ok(())
}

async fn response_json(mut response: reqwest::Response) -> Result<Value, Error> {
    match response.status().as_u16() {
        200..=299 => {}
        401 => return Err(Error::Expired),
        429 => return Err(Error::RateLimited),
        408 => return Err(Error::Unavailable),
        400..=499 => return Err(Error::Refused),
        _ => return Err(Error::Unavailable),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Unavailable)? {
        if bytes.len() + chunk.len() > MAX_BODY {
            return Err(Error::Unavailable);
        }
        bytes.extend_from_slice(&chunk);
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| Error::Unavailable)?;
    business_result(&body)?;
    Ok(body)
}

impl IlinkClient {
    pub fn new() -> Result<Self, Error> {
        let http = crate::http_client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| Error::Unavailable)?;
        Ok(Self {
            http,
            #[cfg(test)]
            fixture_origin: None,
        })
    }

    fn request(
        &self,
        base: &str,
        method: Method,
        path: &'static str,
    ) -> Result<RequestBuilder, Error> {
        let origin = origin(base)?;
        #[cfg(test)]
        let origin = self.fixture_origin.as_deref().unwrap_or(origin);
        let url = format!("{origin}/ilink/bot/{path}");
        let packed = PROTOCOL_VERSION
            .split('.')
            .try_fold(0u32, |version, part| {
                Some((version << 8) | u32::from(part.parse::<u8>().ok()?))
            })
            .ok_or(Error::Unavailable)?;
        let mut request = self
            .http
            .request(method.clone(), url)
            .header("iLink-App-Id", "bot")
            .header("iLink-App-ClientVersion", packed);
        if method == Method::POST {
            request = request
                .header("AuthorizationType", "ilink_bot_token")
                .header(
                    "X-WECHAT-UIN",
                    STANDARD.encode(rand::random::<u32>().to_string()),
                );
        }
        Ok(request)
    }

    fn bot_post(
        &self,
        base: &str,
        token: &str,
        path: &'static str,
        mut body: Value,
    ) -> Result<RequestBuilder, Error> {
        if token.is_empty() {
            return Err(Error::Refused);
        }
        let version = env!("CARGO_PKG_VERSION");
        body["base_info"] = json!({
            "channel_version":format!("{PROTOCOL_VERSION}/getrich-{version}"),
            "bot_agent":format!("GetRich/{version}"),
        });
        Ok(self
            .request(base, Method::POST, path)?
            .bearer_auth(token)
            .json(&body))
    }

    pub async fn qr(&self) -> Result<Qr, Error> {
        // An empty list is supported and keeps grants from other accounts private.
        let response = self
            .request(BASE_URL, Method::POST, "get_bot_qrcode?bot_type=3")?
            .json(&json!({"local_token_list":[]}))
            .send()
            .await
            .map_err(|_| Error::Unavailable)?;
        let body = response_json(response).await?;
        Ok(Qr {
            key: opaque(&body["qrcode"], 2048)
                .ok_or(Error::Unavailable)?
                .to_owned(),
            content: body["qrcode_img_content"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 2048)
                .ok_or(Error::Unavailable)?
                .to_owned(),
        })
    }

    pub async fn qr_status(
        &self,
        base_url: &str,
        key: &str,
        pin: Option<&str>,
    ) -> Result<LoginStatus, Error> {
        let mut request = self
            .request(base_url, Method::GET, "get_qrcode_status")?
            .query(&[("qrcode", key)])
            .timeout(Duration::from_secs(22));
        if let Some(pin) = pin {
            if pin.is_empty() || pin.len() > 16 || !pin.bytes().all(|b| b.is_ascii_digit()) {
                return Err(Error::Refused);
            }
            request = request.query(&[("verify_code", pin)]);
        }
        let response = match request.send().await {
            Ok(response) => response,
            Err(e) if e.is_timeout() && !e.is_connect() => return Ok(LoginStatus::Waiting),
            Err(_) => return Err(Error::Unavailable),
        };
        login_status(&response_json(response).await?, base_url)
    }

    pub async fn poll(&self, base_url: &str, token: &str, cursor: &str) -> Result<Batch, Error> {
        let request = self
            .bot_post(
                base_url,
                token,
                "getupdates",
                json!({"get_updates_buf":cursor}),
            )?
            .timeout(Duration::from_secs(40));
        match request.send().await {
            Ok(response) => batch(&response_json(response).await?),
            Err(e) if e.is_timeout() && !e.is_connect() => Ok(Batch {
                cursor: None,
                messages: vec![],
            }),
            Err(_) => Err(Error::Unavailable),
        }
    }

    /// Returns an upstream acceptance ID only. No response proves delivery.
    pub async fn send(
        &self,
        base_url: &str,
        token: &str,
        peer: &str,
        context: &str,
        client_id: &str,
        text: &str,
    ) -> Result<String, Error> {
        if [peer, context, client_id, text]
            .iter()
            .any(|s| s.trim().is_empty())
        {
            return Err(Error::Refused);
        }
        let body = json!({"msg":{
            "from_user_id":"", "to_user_id":peer, "client_id":client_id,
            "message_type":2, "message_state":2, "context_token":context,
            "item_list":[{"type":1,"text_item":{"text":text}}]
        }});
        let response = self
            .bot_post(base_url, token, "sendmessage", body)?
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .map_err(|_| Error::Uncertain)?;
        let result = match response_json(response).await {
            Err(Error::Unavailable) => return Err(Error::Uncertain),
            other => other?,
        };
        message_id(&result["message_id"]).ok_or(Error::Uncertain)
    }

    pub async fn latest_plugin(&self) -> Result<String, Error> {
        let response = self
            .http
            .get(LATEST)
            .send()
            .await
            .map_err(|_| Error::Unavailable)?;
        stable_version(&response_json(response).await?)
    }
}

#[cfg(test)]
mod tests;
