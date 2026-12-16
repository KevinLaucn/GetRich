use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use getrich_core::navigation::{is_app_page_path, mail_detail_redirect, workspace_redirect_path};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::{Arc, LazyLock};

use crate::auth::resolve_allowed_origin;
use crate::routes::json_error;
use crate::state::AppState;

static PNG_ASSET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/assets/getrich-(logo-round|favicon)-[A-Za-z0-9_-]+\.png$").unwrap()
});
static WOFF2_ASSET_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/assets/Inter-Latin-[A-Za-z0-9_-]+\.woff2$").unwrap());
static TXT_LICENSE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/assets/HarmonyOS-Sans-LICENSE-[A-Za-z0-9_-]+\.txt$").unwrap());
static TTF_FONT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/assets/HarmonyOS_Sans_SC_(Regular|Medium|Bold)-[A-Za-z0-9_-]+\.ttf$").unwrap()
});
static HASHED_BUNDLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/assets/.+-[A-Za-z0-9_-]{6,}\.(js|css|svg)$").unwrap());

fn compute_etag(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format!("\"{}\"", hex::encode(&digest[..16]))
}

fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    let trimmed = if_none_match.trim();
    if trimmed == "*" {
        return true;
    }
    trimmed.split(',').any(|candidate| {
        let token = candidate
            .trim()
            .strip_prefix("W/")
            .unwrap_or(candidate.trim());
        token == etag
    })
}

fn content_type_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        ".js" => Some("text/javascript; charset=utf-8"),
        ".css" => Some("text/css; charset=utf-8"),
        ".html" => Some("text/html; charset=utf-8"),
        ".svg" => Some("image/svg+xml"),
        ".png" => Some("image/png"),
        ".ttf" => Some("font/ttf"),
        ".woff2" => Some("font/woff2"),
        ".txt" => Some("text/plain; charset=utf-8"),
        _ => None,
    }
}

pub async fn handle_request(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if resolve_allowed_origin(&headers, &state.config).is_none() {
        return StatusCode::FORBIDDEN.into_response();
    }

    let path = uri.path();
    let search = uri.query().map(|q| format!("?{q}")).unwrap_or_default();

    // Never fall back to SPA HTML for API or unknown /api/ paths
    if path == "/api" || path.starts_with("/api/") {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    }

    if method != Method::GET && method != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    let canonical = workspace_redirect_path(path);
    let mail_canonical = mail_detail_redirect(path, &search);
    if canonical.is_some() || mail_canonical.is_some() {
        let location =
            mail_canonical.unwrap_or_else(|| format!("{}{}", canonical.unwrap(), search));
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::PERMANENT_REDIRECT;
        if let Ok(val) = HeaderValue::from_str(&location) {
            res.headers_mut().insert(header::LOCATION, val);
        }
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return res;
    }

    let is_page = is_app_page_path(path);
    let rel = if is_page {
        "index.html"
    } else {
        path.trim_start_matches('/')
    };

    let dist_root = match tokio::fs::canonicalize(&state.config.dist_dir).await {
        Ok(p) => p,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    let candidate = dist_root.join(rel);
    let target = match tokio::fs::canonicalize(&candidate).await {
        Ok(p) if p.starts_with(&dist_root) => p,
        _ => return StatusCode::NOT_FOUND.into_response(),
    };

    let ext = Path::new(&target)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();

    let Some(content_type) = content_type_for_ext(&ext) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    if !is_page {
        if ext == ".png" && !PNG_ASSET_RE.is_match(path) {
            return StatusCode::NOT_FOUND.into_response();
        }
        if ext == ".woff2" && !WOFF2_ASSET_RE.is_match(path) {
            return StatusCode::NOT_FOUND.into_response();
        }
        if ext == ".txt" && path != "/assets/Inter-OFL.txt" && !TXT_LICENSE_RE.is_match(path) {
            return StatusCode::NOT_FOUND.into_response();
        }
    }

    let bytes = match tokio::fs::read(&target).await {
        Ok(b) => b,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };

    let etag = compute_etag(&bytes);
    let is_hashed_asset = !is_page
        && ((ext == ".ttf" && TTF_FONT_RE.is_match(path))
            || (ext == ".png" && PNG_ASSET_RE.is_match(path))
            || (ext == ".woff2" && WOFF2_ASSET_RE.is_match(path))
            || (ext == ".txt" && TXT_LICENSE_RE.is_match(path))
            || HASHED_BUNDLE_RE.is_match(path));
    let cache_control = if is_hashed_asset {
        "public, max-age=31536000, immutable"
    } else if is_page || path == "/index.html" {
        "no-cache, must-revalidate"
    } else {
        "public, max-age=300, must-revalidate"
    };

    let connect_src = if state.config.is_docker() || state.config.is_nylas_enabled() {
        "'self'"
    } else {
        "'none'"
    };
    let csp = format!(
        "default-src 'self'; img-src 'self' data: blob: https:; script-src 'self'; style-src 'self'; connect-src {connect_src}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    );

    let not_modified = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|val| etag_matches(val, &etag));

    let mut res = if not_modified {
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::NOT_MODIFIED;
        res
    } else {
        let body = if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(bytes)
        };
        let mut res = Response::new(body);
        *res.status_mut() = StatusCode::OK;
        res.headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
        res
    };
    if let Ok(val) = HeaderValue::from_str(&etag) {
        res.headers_mut().insert(header::ETAG, val);
    }
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    res.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(val) = HeaderValue::from_str(&csp) {
        res.headers_mut()
            .insert(header::CONTENT_SECURITY_POLICY, val);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn etag_and_hashed_bundle_matching_work() {
        let tag = compute_etag(b"<html>hello</html>");
        assert!(etag_matches(&tag, &tag));
        assert!(etag_matches(&format!("W/{tag}"), &tag));
        assert!(etag_matches("*", &tag));
        assert!(!etag_matches("\"other\"", &tag));
        assert!(HASHED_BUNDLE_RE.is_match("/assets/index-AbC12345.js"));
        assert!(HASHED_BUNDLE_RE.is_match("/assets/index-AbC12345.css"));
        assert!(!HASHED_BUNDLE_RE.is_match("/index.html"));
    }
}
