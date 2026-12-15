use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderValue, Method, StatusCode, Uri, header};
use axum::response::Response;
use axum::routing::any;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::pool::{DbRole, open_role_pool};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock};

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

async fn handle_pixel(
    State(archive): State<Arc<MailArchiveStore>>,
    method: Method,
    uri: Uri,
) -> Response {
    let path = uri.path();
    let Some(caps) = PIXEL_PATH_RE.captures(path) else {
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::NOT_FOUND;
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return res;
    };
    if method != Method::GET && method != Method::HEAD {
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::NOT_FOUND;
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return res;
    }
    if method == Method::GET {
        let token = caps.get(1).unwrap().as_str();
        if URL_SAFE_NO_PAD.decode(token).is_ok() {
            let digest = hex::encode(Sha256::digest(token.as_bytes()));
            let _ = archive.record_pixel(&digest).await;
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

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(4181);
    if port <= 1023 {
        eprintln!("Invalid pixel port.");
        std::process::exit(1);
    }

    let pool = match open_role_pool(DbRole::MailPixel).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Pixel database connection failed: {e}");
            std::process::exit(1);
        }
    };
    let archive = Arc::new(MailArchiveStore::new(pool));
    let app = Router::new()
        .fallback(any(handle_pixel))
        .with_state(archive);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind pixel listener");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .expect("serve pixel");
}
