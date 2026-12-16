use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, State};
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
use sqlx::PgPool;
use std::io::Read;
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock};
use subtle::ConstantTimeEq;
use tokio::sync::watch;

use crate::integration_settings::SavedNylasSettings;

pub const WEBHOOK_PATH: &str = "/webhooks/nylas";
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
    allowed_hosts: Option<Vec<String>>,
    credentials: WebhookCredentials,
}

enum WebhookCredentials {
    Fixed(WebhookScope),
    Persisted {
        settings: watch::Receiver<Option<SavedNylasSettings>>,
        pool: PgPool,
    },
}

#[derive(Clone)]
struct WebhookScope {
    secret: String,
    application_id: String,
    queue: NylasWebhookQueue,
}

impl WebhookCredentials {
    fn current(&self) -> Option<WebhookScope> {
        match self {
            Self::Fixed(scope) => Some(scope.clone()),
            Self::Persisted { settings, pool } => {
                let stored = settings.borrow();
                let stored = stored
                    .as_ref()
                    .filter(|settings| settings.webhook_enabled)?;
                let region = match stored.region {
                    getrich_core::contracts::NylasRegion::Us => "us",
                    getrich_core::contracts::NylasRegion::Eu => "eu",
                };
                Some(WebhookScope {
                    secret: stored.webhook_secret.clone().unwrap_or_default(),
                    application_id: stored.application_id.clone(),
                    queue: NylasWebhookQueue::new(pool.clone(), &stored.application_id, region),
                })
            }
        }
    }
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
    if !super::host_allowed(&headers, state.allowed_hosts.as_deref()) {
        return plain_reply(StatusCode::NOT_FOUND, "");
    }
    let Some(scope) = state.credentials.current() else {
        return plain_reply(StatusCode::NOT_FOUND, "");
    };

    if method == Method::GET {
        if let Some(("challenge", challenge)) = uri.query().and_then(|q| q.split_once('='))
            && CHALLENGE_RE.is_match(challenge)
        {
            return plain_reply(StatusCode::OK, challenge);
        }
        return plain_reply(StatusCode::BAD_REQUEST, "");
    }

    if method != Method::POST {
        return plain_reply(StatusCode::METHOD_NOT_ALLOWED, "");
    }
    if uri.query().is_some_and(|q| !q.is_empty()) {
        return plain_reply(StatusCode::BAD_REQUEST, "");
    }
    if scope.secret.is_empty() {
        return plain_reply(StatusCode::SERVICE_UNAVAILABLE, "");
    }
    let mut signatures = headers.get_all("x-nylas-signature").iter();
    let Some(sig) = signatures
        .next()
        .and_then(|v| v.to_str().ok())
        .filter(|s| signatures.next().is_none() && SIG_RE.is_match(s))
    else {
        return plain_reply(StatusCode::UNAUTHORIZED, "");
    };
    if body.len() > MAX_WEBHOOK_BYTES {
        return plain_reply(StatusCode::PAYLOAD_TOO_LARGE, "");
    }

    let Ok(sig_bytes) = hex::decode(sig) else {
        return plain_reply(StatusCode::UNAUTHORIZED, "");
    };
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(scope.secret.as_bytes()).unwrap();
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
            != Some(scope.application_id.as_str())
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
    if scope.queue.enqueue(g, &digest, Some(m), k).await.is_err() {
        return plain_reply(StatusCode::SERVICE_UNAVAILABLE, "");
    }

    plain_reply(StatusCode::NO_CONTENT, "")
}

async fn configured_router(allowed_hosts: Option<Vec<String>>) -> Result<Router, String> {
    let application_id = std::env::var("NYLAS_CLIENT_ID")
        .unwrap_or_default()
        .trim()
        .to_string();
    let region = std::env::var("NYLAS_REGION")
        .unwrap_or_default()
        .trim()
        .to_string();
    if !APP_ID_RE.is_match(&application_id) || !["us", "eu"].contains(&region.as_str()) {
        return Err("Invalid Nylas webhook configuration.".into());
    }
    let secret = read_webhook_secret().await?;
    let pool = open_role_pool(DbRole::WebhookIngress)
        .await
        .map_err(|error| format!("Webhook database connection failed: {error}"))?;
    Ok(router(WebhookState {
        allowed_hosts,
        credentials: WebhookCredentials::Fixed(WebhookScope {
            secret,
            queue: NylasWebhookQueue::new(pool, &application_id, &region),
            application_id,
        }),
    }))
}

async fn read_webhook_secret() -> Result<String, String> {
    let read = |name| match std::env::var(name) {
        Ok(value) => Ok(Some(value.trim().to_string()).filter(|value| !value.is_empty())),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(_) => Err(format!("Invalid {name}.")),
    };
    let secret = match (
        read("NYLAS_WEBHOOK_SECRET")?,
        read("NYLAS_WEBHOOK_SECRET_FILE")?,
    ) {
        (Some(_), Some(_)) => {
            return Err("Configure only one Nylas webhook secret source.".into());
        }
        (Some(value), None) => value,
        (None, Some(path)) => tokio::fs::read_to_string(path)
            .await
            .map_err(|_| "Nylas webhook secret file is not readable.")?
            .trim()
            .to_string(),
        (None, None) => String::new(),
    };
    if !secret.is_empty() && !(16..=4096).contains(&secret.len()) {
        return Err("Invalid Nylas webhook secret.".into());
    }
    Ok(secret)
}

fn router(state: WebhookState) -> Router {
    Router::new()
        .route(WEBHOOK_PATH, any(handle_webhook))
        .layer(DefaultBodyLimit::max(MAX_WEBHOOK_BYTES))
        .with_state(Arc::new(state))
}

pub fn router_from_settings(
    allowed_hosts: Vec<String>,
    settings: watch::Receiver<Option<SavedNylasSettings>>,
    pool: PgPool,
) -> Router {
    router(WebhookState {
        allowed_hosts: Some(allowed_hosts),
        credentials: WebhookCredentials::Persisted { settings, pool },
    })
}

pub async fn run_legacy() -> Result<(), String> {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(4182);
    if port <= 1023 {
        return Err("Invalid webhook port.".into());
    }
    let app = configured_router(None).await?;
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port)))
        .await
        .map_err(|error| format!("Bind webhook listener: {error}"))?;
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(|error| format!("Serve webhook: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use axum::http::Request;
    use sqlx::postgres::PgPoolOptions;
    use tower::ServiceExt;

    const HOST: &str = "desk.example.test";
    const SECRET: &str = "fixture-only-webhook-secret";

    fn fixture(secret: &str) -> Router {
        let pool = PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1/unused")
            .unwrap();
        router(WebhookState {
            allowed_hosts: Some(vec![HOST.to_string()]),
            credentials: WebhookCredentials::Fixed(WebhookScope {
                secret: secret.into(),
                application_id: "fixture-app".into(),
                queue: NylasWebhookQueue::new(pool, "fixture-app", "us"),
            }),
        })
    }

    #[tokio::test]
    async fn challenge_only_answers_on_exact_host_and_route() {
        let app = fixture("");
        for (host, uri, status) in [
            (HOST, "/webhooks/nylas?challenge=test-123", StatusCode::OK),
            (
                HOST,
                "/webhooks/nylas?challenge=test-123&extra",
                StatusCode::BAD_REQUEST,
            ),
            (
                HOST,
                "/webhooks/nylas?challenge=test-123&",
                StatusCode::BAD_REQUEST,
            ),
            (
                HOST,
                "/webhooks/unrelated?challenge=test-123",
                StatusCode::NOT_FOUND,
            ),
            (
                "other.example.test",
                "/webhooks/nylas?challenge=test-123",
                StatusCode::NOT_FOUND,
            ),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::get(uri)
                        .header("host", host)
                        .header("x-forwarded-host", HOST)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), status, "{host}: {uri}");
            if status == StatusCode::OK {
                assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
                assert_eq!(
                    to_bytes(response.into_body(), 256).await.unwrap(),
                    "test-123"
                );
            }
        }
    }

    #[tokio::test]
    async fn authenticated_raw_body_is_required_before_decoding() {
        let body = r#"{"specversion":"1.0","data":{"application_id":"unrelated-app"}}"#;
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(SECRET.as_bytes()).unwrap();
        mac.update(body.as_bytes());
        let valid_signature = hex::encode(mac.finalize().into_bytes());
        let wrong_signature = "0".repeat(64);
        for (secret, signature, encoding, expected) in [
            ("", None, None, StatusCode::SERVICE_UNAVAILABLE),
            (SECRET, None, None, StatusCode::UNAUTHORIZED),
            (
                SECRET,
                Some(wrong_signature.as_str()),
                Some("gzip"),
                StatusCode::UNAUTHORIZED,
            ),
            (
                SECRET,
                Some(valid_signature.as_str()),
                Some("gzip"),
                StatusCode::BAD_REQUEST,
            ),
            (
                SECRET,
                Some(valid_signature.as_str()),
                None,
                StatusCode::NO_CONTENT,
            ),
        ] {
            let mut request = Request::post(WEBHOOK_PATH).header("host", HOST);
            if let Some(signature) = signature {
                request = request.header("x-nylas-signature", signature);
            }
            if let Some(encoding) = encoding {
                request = request.header("content-encoding", encoding);
            }
            let response = fixture(secret)
                .oneshot(request.body(Body::from(body)).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), expected);
        }

        let response = fixture(SECRET)
            .oneshot(
                Request::post(WEBHOOK_PATH)
                    .header("host", HOST)
                    .header("x-nylas-signature", &valid_signature)
                    .header("x-nylas-signature", &valid_signature)
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

        use std::io::Write;
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(body.as_bytes()).unwrap();
        let raw_bytes = encoder.finish().unwrap();
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(SECRET.as_bytes()).unwrap();
        mac.update(&raw_bytes);
        let signature = hex::encode(mac.finalize().into_bytes());
        let response = fixture(SECRET)
            .oneshot(
                Request::post(WEBHOOK_PATH)
                    .header("host", HOST)
                    .header("content-encoding", "gzip")
                    .header("x-nylas-signature", signature)
                    .body(Body::from(raw_bytes))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn persisted_webhook_without_secret_allows_challenge_but_rejects_events() {
        let pool = PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1/unused")
            .unwrap();
        let saved = SavedNylasSettings {
            enabled: true,
            application_id: "fixture-app".into(),
            region: getrich_core::contracts::NylasRegion::Us,
            api_key: "fixture-key".into(),
            webhook_secret: None,
            webhook_destination_id: None,
            webhook_enabled: true,
            sync_enabled: false,
            tracking_enabled: false,
            callback_state: Default::default(),
            callback_checked_url: None,
        };
        let (tx, rx) = watch::channel(Some(saved.clone()));
        let app = router_from_settings(vec![HOST.to_string()], rx, pool);

        let challenge = app
            .clone()
            .oneshot(
                Request::get("/webhooks/nylas?challenge=setup-123")
                    .header("host", HOST)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(challenge.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(challenge.into_body(), 256).await.unwrap(),
            "setup-123"
        );

        let post = app
            .clone()
            .oneshot(
                Request::post(WEBHOOK_PATH)
                    .header("host", HOST)
                    .body(Body::from(r#"{"specversion":"1.0"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(post.status(), StatusCode::SERVICE_UNAVAILABLE);

        tx.send_replace(Some(SavedNylasSettings {
            webhook_enabled: false,
            ..saved
        }));
        let disabled_challenge = app
            .oneshot(
                Request::get("/webhooks/nylas?challenge=setup-123")
                    .header("host", HOST)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(disabled_challenge.status(), StatusCode::NOT_FOUND);
    }
}
