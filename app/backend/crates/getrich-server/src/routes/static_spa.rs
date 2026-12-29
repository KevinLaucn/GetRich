use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use getrich_core::navigation::{is_app_page_path, mail_detail_redirect, workspace_redirect_path};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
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
// Private build: only the pinned SDK's fingerprinted WASM and worker.
static VAULT_WASM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/assets/bitwarden_wasm_internal_bg-[A-Za-z0-9_-]{6,}\.wasm$").unwrap()
});
static VAULT_WORKER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/assets/native-worker-[A-Za-z0-9_-]{6,}\.js$").unwrap());
static HASHED_BUNDLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/assets/.+-[A-Za-z0-9_-]{6,}\.(js|css|svg)$").unwrap());

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AssetEncoding {
    Brotli,
    Gzip,
    Identity,
}

impl AssetEncoding {
    fn sidecar(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Brotli => Some(("br", "br")),
            Self::Gzip => Some(("gz", "gzip")),
            Self::Identity => None,
        }
    }
}

// Parse HTTP quality values in thousandths; no floating-point/malformed values.
fn quality(value: &str) -> Option<u16> {
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    let base = match whole {
        "0" => 0,
        "1" => 1000,
        _ => return None,
    };
    if fraction.len() > 3 || !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let fraction = fraction
        .bytes()
        .zip([100, 10, 1])
        .fold(0u16, |sum, (b, place)| sum + u16::from(b - b'0') * place);
    let result = base + fraction;
    (result <= 1000).then_some(result)
}

fn asset_encodings(headers: &HeaderMap) -> impl Iterator<Item = AssetEncoding> {
    let mut brotli = None;
    let mut gzip = None;
    let mut identity = None;
    let mut wildcard = None;
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(value) = value.to_str() else { continue };
        for member in value.split(',') {
            let (coding, weight) = member.trim().split_once(';').unwrap_or((member.trim(), ""));
            let coding = coding.trim();
            let slot = if coding.eq_ignore_ascii_case("br") {
                &mut brotli
            } else if coding.eq_ignore_ascii_case("gzip") || coding.eq_ignore_ascii_case("x-gzip") {
                &mut gzip
            } else if coding.eq_ignore_ascii_case("identity") {
                &mut identity
            } else if coding == "*" {
                &mut wildcard
            } else {
                continue;
            };
            let q = if weight.is_empty() && !member.contains(';') {
                1000
            } else {
                weight
                    .trim()
                    .split_once('=')
                    .filter(|(key, _)| key.trim().eq_ignore_ascii_case("q"))
                    .and_then(|(_, value)| quality(value.trim()))
                    .unwrap_or(0)
            };
            // An explicit exclusion wins over a duplicate advertisement.
            *slot = Some(slot.map_or(q, |prior: u16| prior.min(q)));
        }
    }
    // Prefer br to gzip at equal advertised quality. Identity without a weight
    // is the fallback, unless it was explicitly excluded by identity or *.
    let mut variants = [
        (brotli.or(wildcard).unwrap_or(0), AssetEncoding::Brotli),
        (gzip.or(wildcard).unwrap_or(0), AssetEncoding::Gzip),
        (
            identity.unwrap_or(u16::from(wildcard != Some(0))),
            AssetEncoding::Identity,
        ),
    ];
    variants.sort_by_key(|(q, _)| std::cmp::Reverse(*q));
    variants
        .into_iter()
        .filter_map(|(q, encoding)| (q > 0).then_some(encoding))
}

async fn read_bundle_variant(
    target: &Path,
    dist_root: &Path,
    headers: &HeaderMap,
) -> Result<(Vec<u8>, AssetEncoding), StatusCode> {
    for encoding in asset_encodings(headers) {
        let Some((suffix, _)) = encoding.sidecar() else {
            return tokio::fs::read(target)
                .await
                .map(|bytes| (bytes, encoding))
                .map_err(|_| StatusCode::NOT_FOUND);
        };
        let mut sidecar = target.as_os_str().to_owned();
        sidecar.push(".");
        sidecar.push(suffix);
        if let Ok(path) = tokio::fs::canonicalize(PathBuf::from(sidecar)).await
            && path.starts_with(dist_root)
            && let Ok(bytes) = tokio::fs::read(path).await
        {
            return Ok((bytes, encoding));
        }
    }
    Err(StatusCode::NOT_ACCEPTABLE)
}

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
        ".wasm" => Some("application/wasm"),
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

    // Never fall back to SPA HTML for API, WebDAV protocol, or unknown /api/ paths
    if path == "/api" || path.starts_with("/api/") {
        return json_error(StatusCode::NOT_FOUND, "not_found");
    }
    if path == "/dav" || path.starts_with("/dav/") {
        return StatusCode::NOT_FOUND.into_response();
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

    // Public documents must render without starting the SPA or restoring a session.
    let page = match path {
        "/privacy" | "/privacy/" => Some("privacy.html"),
        "/terms" | "/terms/" => Some("terms.html"),
        "/data-deletion" | "/data-deletion/" => Some("data-deletion.html"),
        _ if is_app_page_path(path) => Some("index.html"),
        _ => None,
    };
    let is_page = page.is_some();
    let rel = page.unwrap_or_else(|| path.trim_start_matches('/'));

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
        if ext == ".wasm" && !VAULT_WASM_RE.is_match(path) {
            return StatusCode::NOT_FOUND.into_response();
        }
        if ext == ".png" && !PNG_ASSET_RE.is_match(path) {
            return StatusCode::NOT_FOUND.into_response();
        }
        if ext == ".woff2" && !WOFF2_ASSET_RE.is_match(path) {
            return StatusCode::NOT_FOUND.into_response();
        }
        if ext == ".txt"
            && !matches!(
                path,
                "/assets/Inter-OFL.txt"
                    | "/licenses/GETRICH-CLIENT-SOURCE.txt"
                    | "/licenses/LICENSES.txt"
            )
            && !TXT_LICENSE_RE.is_match(path)
        {
            return StatusCode::NOT_FOUND.into_response();
        }
    }

    // Sidecars are generated only for public, fingerprinted JS/CSS. HTML,
    // attachments and authenticated API responses never opt into this path.
    let vary_encoding = !is_page
        && ((matches!(ext.as_str(), ".js" | ".css") && HASHED_BUNDLE_RE.is_match(path))
            || (ext == ".wasm" && VAULT_WASM_RE.is_match(path)));
    let (bytes, encoding) = if vary_encoding {
        match read_bundle_variant(&target, &dist_root, &headers).await {
            Ok(variant) => variant,
            Err(StatusCode::NOT_ACCEPTABLE) => {
                return (
                    StatusCode::NOT_ACCEPTABLE,
                    [
                        (header::VARY, "Accept-Encoding"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                )
                    .into_response();
            }
            Err(status) => return status.into_response(),
        }
    } else {
        match tokio::fs::read(&target).await {
            Ok(bytes) => (bytes, AssetEncoding::Identity),
            Err(_) => return StatusCode::NOT_FOUND.into_response(),
        }
    };

    let etag = compute_etag(&bytes);
    let content_length = bytes.len();
    let is_hashed_asset = !is_page
        && ((ext == ".ttf" && TTF_FONT_RE.is_match(path))
            || (ext == ".png" && PNG_ASSET_RE.is_match(path))
            || (ext == ".woff2" && WOFF2_ASSET_RE.is_match(path))
            || (ext == ".txt" && TXT_LICENSE_RE.is_match(path))
            || (ext == ".wasm" && VAULT_WASM_RE.is_match(path))
            || HASHED_BUNDLE_RE.is_match(path));
    let cache_control = if is_hashed_asset {
        "public, max-age=31536000, immutable"
    } else if is_page || path == "/index.html" {
        "no-cache, must-revalidate"
    } else {
        "public, max-age=300, must-revalidate"
    };

    let connect_src = if state.config.is_docker() || state.config.is_mail_enabled() {
        "'self'"
    } else {
        "'none'"
    };
    let script_src = if !is_page && VAULT_WORKER_RE.is_match(path) {
        "'self' 'wasm-unsafe-eval'"
    } else {
        "'self'"
    };
    let csp = format!(
        "default-src 'self'; img-src 'self' data: blob: https:; media-src 'self' blob:; script-src {script_src}; style-src 'self'; connect-src {connect_src}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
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
        res.headers_mut()
            .insert(header::CONTENT_LENGTH, HeaderValue::from(content_length));
        if let Some((_, coding)) = encoding.sidecar() {
            res.headers_mut()
                .insert(header::CONTENT_ENCODING, HeaderValue::from_static(coding));
        }
        res
    };
    if vary_encoding {
        res.headers_mut()
            .append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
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
    fn bundle_encoding_respects_weights_exclusions_and_split_headers() {
        use AssetEncoding::{Brotli, Gzip, Identity};
        let parse = |values: &[&str]| {
            let mut headers = HeaderMap::new();
            for value in values {
                headers.append(
                    header::ACCEPT_ENCODING,
                    HeaderValue::from_str(value).unwrap(),
                );
            }
            asset_encodings(&headers).collect::<Vec<_>>()
        };
        assert_eq!(parse(&[]), [Identity]);
        assert_eq!(parse(&[""]), [Identity]);
        assert_eq!(parse(&["gzip, BR"]), [Brotli, Gzip, Identity]);
        assert_eq!(parse(&["br;q=0.1", "gzip;q=0.9"]), [Gzip, Brotli, Identity]);
        assert_eq!(parse(&["br;q=0, *;q=0.8"]), [Gzip, Identity]);
        assert_eq!(parse(&["identity;q=1, br;q=0.001"]), [Identity, Brotli]);
        assert_eq!(parse(&["gzip", "gzip;q=0"]), [Identity]);
        assert_eq!(parse(&["br;q=1.01, gzip;q=0.1234, *;q=0"]), []);
        assert_eq!(parse(&["br;"]), [Identity]);
    }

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
