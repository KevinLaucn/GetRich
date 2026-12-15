use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::Response;
use axum::routing::any;
use flate2::read::GzDecoder;
use getrich_db::pool::{DbRole, open_role_pool};
use getrich_db::webhook_queue::NylasWebhookQueue;
use hmac::{Hmac, Mac};
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock};
use subtle::ConstantTimeEq;

const WEBHOOK_PATH: &str = "/webhooks/nylas";
const MAX_WEBHOOK_BYTES: usize = 1024 * 1024;

static APP_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$").unwrap());
static CHALLENGE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,256}$").unwrap());
static SIG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-f0-9]{64}$").unwrap());
static EVENT_KIND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(message\.(?:created|updated|deleted))(?:\.(?:truncated|transformed|metadata))*$")
        .unwrap()
});

struct WebhookState {
    secret: String,
    application_id: String,
    queue: NylasWebhookQueue,
}

fn plain_reply(status: StatusCode, text: &str) -> Response {
    let mut res = Response::new(Body::from(text.to_string()));
    *res.status_mut() = status;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if status == StatusCode::SERVICE_UNAVAILABLE {
        res.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("15"));
    }
    res
}

fn valid_ident(val: Option<&str>) -> Option<&str> {
    val.filter(|s| !s.is_empty() && s.len() <= 1024 && !s.bytes().any(|b| b < 0x20 || b == 0x7f))
}

async fn handle_webhook(
    State(state): State<Arc<WebhookState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if uri.path() != WEBHOOK_PATH {
        return plain_reply(StatusCode::NOT_FOUND, "");
    }

    if method == Method::GET {
        let query = uri.query().unwrap_or("");
        let pairs: Vec<(&str, &str)> = query
            .split('&')
            .filter(|s| !s.is_empty())
            .filter_map(|p| p.split_once('='))
            .collect();
        if pairs.len() == 1 && pairs[0].0 == "challenge" && CHALLENGE_RE.is_match(pairs[0].1) {
            return plain_reply(StatusCode::OK, pairs[0].1);
        }
        return plain_reply(StatusCode::BAD_REQUEST, "");
    }

    if method != Method::POST {
        return plain_reply(StatusCode::METHOD_NOT_ALLOWED, "");
    }
    if uri.query().is_some_and(|q| !q.is_empty()) {
        return plain_reply(StatusCode::BAD_REQUEST, "");
    }
    if state.secret.is_empty() {
        return plain_reply(StatusCode::SERVICE_UNAVAILABLE, "");
    }
    let Some(sig) = headers
        .get("x-nylas-signature")
        .and_then(|v| v.to_str().ok())
        .filter(|s| SIG_RE.is_match(s))
    else {
        return plain_reply(StatusCode::UNAUTHORIZED, "");
    };
    if body.len() > MAX_WEBHOOK_BYTES {
        return plain_reply(StatusCode::PAYLOAD_TOO_LARGE, "");
    }

    let Ok(sig_bytes) = hex::decode(sig) else {
        return plain_reply(StatusCode::UNAUTHORIZED, "");
    };
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(state.secret.as_bytes()).unwrap();
    mac.update(&body);
    let computed = mac.finalize().into_bytes();
    if !bool::from(computed.as_slice().ct_eq(&sig_bytes)) {
        return plain_reply(StatusCode::UNAUTHORIZED, "");
    }

    let encoding = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());
    let decoded_bytes: Vec<u8> = match encoding.as_deref() {
        None | Some("identity") => body.to_vec(),
        Some("gzip") => {
            let mut decoder = GzDecoder::new(&body[..]);
            let mut out = Vec::new();
            let mut limited = (&mut decoder).take((MAX_WEBHOOK_BYTES + 1) as u64);
            if limited.read_to_end(&mut out).is_err() || out.len() > MAX_WEBHOOK_BYTES {
                return plain_reply(StatusCode::BAD_REQUEST, "");
            }
            out
        }
        Some(_) => return plain_reply(StatusCode::UNSUPPORTED_MEDIA_TYPE, ""),
    };

    let Ok(json_str) = String::from_utf8(decoded_bytes) else {
        return plain_reply(StatusCode::BAD_REQUEST, "");
    };
    let Ok(val) = serde_json::from_str::<Value>(&json_str) else {
        return plain_reply(StatusCode::BAD_REQUEST, "");
    };

    if val.get("specversion").and_then(|v| v.as_str()) != Some("1.0")
        || val.pointer("/data/application_id").and_then(|v| v.as_str())
            != Some(state.application_id.as_str())
    {
        return plain_reply(StatusCode::NO_CONTENT, "");
    }

    let event_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let kind = if event_type.len() <= 80 {
        EVENT_KIND_RE
            .captures(event_type)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str())
    } else {
        None
    };

    let obj = val.pointer("/data/object");
    let obj_grant = obj.and_then(|o| o.get("grant_id")).and_then(|v| v.as_str());
    let data_grant = val.pointer("/data/grant_id").and_then(|v| v.as_str());
    if let (Some(og), Some(dg)) = (obj_grant, data_grant)
        && og != dg
    {
        return plain_reply(StatusCode::NO_CONTENT, "");
    }
    let grant = valid_ident(obj_grant.or(data_grant));
    let msg_id = valid_ident(obj.and_then(|o| o.get("id")).and_then(|v| v.as_str()));
    let event_id = valid_ident(val.get("id").and_then(|v| v.as_str()));

    let (Some(k), Some(g), Some(m), Some(eid)) = (kind, grant, msg_id, event_id) else {
        return plain_reply(StatusCode::NO_CONTENT, "");
    };

    let digest = hex::encode(Sha256::digest(eid.as_bytes()));
    if state.queue.enqueue(g, &digest, Some(m), k).await.is_err() {
        return plain_reply(StatusCode::SERVICE_UNAVAILABLE, "");
    }

    plain_reply(StatusCode::NO_CONTENT, "")
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(4182);
    let application_id = std::env::var("NYLAS_CLIENT_ID")
        .unwrap_or_default()
        .trim()
        .to_string();
    let region = std::env::var("NYLAS_REGION")
        .unwrap_or_default()
        .trim()
        .to_string();
    if port < 1024
        || !APP_ID_RE.is_match(&application_id)
        || !["us", "eu"].contains(&region.as_str())
    {
        eprintln!("Invalid Nylas webhook configuration.");
        std::process::exit(1);
    }

    let secret_path = std::env::var("NYLAS_WEBHOOK_SECRET_FILE").unwrap_or_default();
    let secret = tokio::fs::read_to_string(secret_path.trim())
        .await
        .unwrap_or_default()
        .trim()
        .to_string();
    if !secret.is_empty() && !(16..=4096).contains(&secret.len()) {
        eprintln!("Invalid Nylas webhook secret.");
        std::process::exit(1);
    }

    let pool = match open_role_pool(DbRole::WebhookIngress).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Webhook database connection failed: {e}");
            std::process::exit(1);
        }
    };
    let queue = NylasWebhookQueue::new(pool, &application_id, &region);
    let state = Arc::new(WebhookState {
        secret,
        application_id,
        queue,
    });

    let app = Router::new()
        .fallback(any(handle_webhook))
        .with_state(state);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind webhook listener");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .expect("serve webhook");
}
