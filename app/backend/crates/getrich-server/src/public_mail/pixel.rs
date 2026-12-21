use crate::integration_settings::SavedNylasSettings;
use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::Response;
use axum::routing::any;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::pool::{DbRole, open_role_pool};
use regex::Regex;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock};
use tokio::sync::watch;
use url::{Host, Url};

static PIXEL_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/mail-open/([A-Za-z0-9_-]{43})\.png$").unwrap());

// 1x1 transparent PNG
const PIXEL_PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00,
    0x00, 0x05, 0x00, 0x01, 0x79, 0x5e, 0xab, 0x3f, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
];

struct PixelState {
    archive: MailArchiveStore,
    allowed_hosts: Option<Vec<String>>,
    settings: Option<watch::Receiver<Option<SavedNylasSettings>>>,
}

fn not_found() -> Response {
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::NOT_FOUND;
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

async fn handle_pixel(
    State(state): State<Arc<PixelState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if !super::host_allowed(&headers, state.allowed_hosts.as_deref()) {
        return not_found();
    }
    if state.settings.as_ref().is_some_and(|settings| {
        !settings
            .borrow()
            .as_ref()
            .is_some_and(|settings| settings.enabled && settings.tracking_enabled)
    }) {
        return not_found();
    }
    let path = uri.path();
    let Some(caps) = PIXEL_PATH_RE.captures(path) else {
        return not_found();
    };
    if method != Method::GET && method != Method::HEAD {
        return not_found();
    }
    if method == Method::GET {
        let token = caps.get(1).unwrap().as_str();
        if URL_SAFE_NO_PAD.decode(token).is_ok() {
            let digest = hex::encode(Sha256::digest(token.as_bytes()));
            let _ = state.archive.record_pixel(&digest).await;
        }
    }

    let body = if method == Method::GET {
        Body::from(PIXEL_PNG)
    } else {
        Body::empty()
    };
    let mut res = Response::new(body);
    *res.status_mut() = StatusCode::OK;
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/png"));
    res.headers_mut().insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&PIXEL_PNG.len().to_string()).unwrap(),
    );
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    res.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    res
}

/// Validate the public HTTPS origin used for mail open tracking pixels.
/// Accepts either a dedicated HTTPS domain or the same HTTPS origin as the app
/// (path-routed under `/mail-open/{file}`). Hosts are validated against the
/// configured origin, never from request headers.
pub fn dedicated_host(origin: &str, _app_hosts: &[String]) -> Result<String, String> {
    let invalid = || "Expected a dedicated HTTPS mail pixel origin.".to_string();
    let url = Url::parse(origin).map_err(|_| invalid())?;
    let Some(Host::Domain(domain)) = url.host() else {
        return Err(invalid());
    };
    let normalized = url.origin().ascii_serialization();
    if url.scheme() != "https"
        || !domain.contains('.')
        || domain.ends_with(".local")
        || domain.ends_with('.')
        || url.port() == Some(0)
        || !(origin == normalized || origin.strip_suffix('/') == Some(normalized.as_str()))
    {
        return Err(invalid());
    }
    Ok(normalized.trim_start_matches("https://").to_string())
}

async fn configured_router(allowed_hosts: Option<Vec<String>>) -> Result<Router, String> {
    let pool = open_role_pool(DbRole::MailPixel)
        .await
        .map_err(|error| format!("Pixel database connection failed: {error}"))?;
    Ok(router(PixelState {
        archive: MailArchiveStore::new(pool),
        allowed_hosts,
        settings: None,
    }))
}

fn router(state: PixelState) -> Router {
    Router::new()
        .route("/mail-open/{file}", any(handle_pixel))
        .with_state(Arc::new(state))
}

pub fn router_from_settings(
    host: String,
    pool: PgPool,
    settings: watch::Receiver<Option<SavedNylasSettings>>,
) -> Router {
    router(PixelState {
        archive: MailArchiveStore::new(pool),
        allowed_hosts: Some(vec![host]),
        settings: Some(settings),
    })
}

pub async fn run_legacy() -> Result<(), String> {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(4181);
    if port <= 1023 {
        return Err("Invalid pixel port.".into());
    }
    let app = configured_router(None)
        .await?
        .fallback(|| async { not_found() });
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port)))
        .await
        .map_err(|error| format!("Bind pixel listener: {error}"))?;
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(|error| format!("Serve pixel: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use axum::http::Request;
    use sqlx::postgres::PgPoolOptions;
    use tower::ServiceExt;

    #[test]
    fn pixel_root_must_be_dedicated_https() {
        let app_hosts = vec!["desk.example.test:8443".into()];
        assert_eq!(
            dedicated_host("https://pixel.example.test/", &app_hosts).unwrap(),
            "pixel.example.test"
        );
        assert_eq!(
            dedicated_host("https://desk.example.test/", &app_hosts).unwrap(),
            "desk.example.test"
        );
        assert_eq!(
            dedicated_host("https://desk.example.test:8443", &app_hosts).unwrap(),
            "desk.example.test:8443"
        );
        for invalid in [
            "http://pixel.example.test",
            "https://pixel.example.test/./",
            "https://pixel.example.test?query",
            "https://user@pixel.example.test",
            "https://127.0.0.1",
        ] {
            assert!(dedicated_host(invalid, &app_hosts).is_err(), "{invalid}");
        }
    }

    #[tokio::test]
    async fn same_origin_pixel_host_tracks_only_when_enabled_and_valid() {
        let app_host = "desk.example.test";
        let resolved = dedicated_host("https://desk.example.test", &[app_host.into()]).unwrap();
        assert_eq!(resolved, app_host);
        let pool = PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1/unused")
            .unwrap();
        let (tx, rx) = watch::channel(Some(SavedNylasSettings {
            enabled: true,
            application_id: "app".into(),
            region: getrich_core::contracts::NylasRegion::Us,
            api_key: "key".into(),
            webhook_secret: None,
            webhook_destination_id: None,
            webhook_enabled: false,
            sync_enabled: false,
            tracking_enabled: true,
            callback_state: Default::default(),
            callback_checked_url: None,
        }));
        let app = router_from_settings(resolved, pool, rx);
        let path = format!("/mail-open/{}.png", "B".repeat(43));

        for (method, req_host, uri, status, length) in [
            (
                Method::GET,
                app_host,
                path.as_str(),
                StatusCode::OK,
                PIXEL_PNG.len(),
            ),
            (Method::HEAD, app_host, path.as_str(), StatusCode::OK, 0),
            (
                Method::GET,
                "other.example.test",
                path.as_str(),
                StatusCode::NOT_FOUND,
                0,
            ),
            (
                Method::POST,
                app_host,
                path.as_str(),
                StatusCode::NOT_FOUND,
                0,
            ),
            (
                Method::GET,
                app_host,
                "/mail-open/not-a-token.png",
                StatusCode::NOT_FOUND,
                0,
            ),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .header("host", req_host)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), status, "{uri}");
            assert_eq!(
                to_bytes(response.into_body(), 256).await.unwrap().len(),
                length
            );
        }

        // Disabling tracking immediately rejects pixel requests with 404.
        tx.send_modify(|cfg| {
            if let Some(c) = cfg {
                c.tracking_enabled = false;
            }
        });
        let disabled = app
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(path)
                    .header("host", app_host)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(disabled.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn only_matching_pixel_host_and_path_return_images() {
        let host = "pixel.example.test";
        let pool = PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1/unused")
            .unwrap();
        let app = router(PixelState {
            archive: MailArchiveStore::new(pool),
            allowed_hosts: Some(vec![host.into()]),
            settings: None,
        });
        // A syntactically shaped but non-canonical base64url token does not
        // match any stored digest and skips the database.
        let path = format!("/mail-open/{}.png", "B".repeat(43));
        assert!(URL_SAFE_NO_PAD.decode("B".repeat(43)).is_err());
        for (method, host, uri, status, length) in [
            (
                Method::GET,
                host,
                path.as_str(),
                StatusCode::OK,
                PIXEL_PNG.len(),
            ),
            (Method::HEAD, host, path.as_str(), StatusCode::OK, 0),
            (
                Method::GET,
                "desk.example.test",
                path.as_str(),
                StatusCode::NOT_FOUND,
                0,
            ),
            (Method::POST, host, path.as_str(), StatusCode::NOT_FOUND, 0),
            (
                Method::GET,
                host,
                "/mail-open/not-a-token.png",
                StatusCode::NOT_FOUND,
                0,
            ),
            (
                Method::GET,
                host,
                "/api/account/session",
                StatusCode::NOT_FOUND,
                0,
            ),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .header("host", host)
                        .header("x-forwarded-host", "pixel.example.test")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), status);
            if status == StatusCode::OK {
                assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
                assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
                assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
            }
            assert_eq!(
                to_bytes(response.into_body(), 256).await.unwrap().len(),
                length
            );
        }
    }
}
