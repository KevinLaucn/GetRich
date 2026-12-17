use crate::auth::normalize_server_url;
use reqwest::{Client, Method, header};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::RwLock;
use std::time::Duration;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum NetworkError {
    #[error("服务端地址无效: {0}")]
    InvalidServer(String),
    #[error("仅允许访问服务端 /api/ 路径: {0}")]
    DisallowedPath(String),
    #[error("请求失败: {0}")]
    Request(#[from] reqwest::Error),
    #[error("响应解析失败: {0}")]
    InvalidResponse(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerCapabilities {
    pub server_version: String,
    pub api_version: String,
    pub min_desktop_version: String,
    pub recommended_desktop_version: String,
    pub account_api_enabled: bool,
    pub nylas_enabled: bool,
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityCheckResult {
    pub compatible: bool,
    pub update_required: bool,
    pub update_recommended: bool,
    pub server_origin: String,
    pub capabilities: ServerCapabilities,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHttpRequest {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
}

/// 桌面端受限原生 HTTP 客户端：
/// - 绕开 WebView 同源限制，直接通过 Rust + rustls-tls 与已验证 GetRich 服务器通信；
/// - 不允许绕过 TLS 证书校验；
/// - 自动附带 Origin 与持久化会话 Cookie；
/// - 仅允许调用 `/api/*` 相对路径，拒绝外部任意 URL 代理。
pub struct DesktopHttpClient {
    client: Client,
    sessions: RwLock<OriginSessions>,
}

#[derive(Default)]
struct OriginSessions {
    generation: u64,
    cookies: HashMap<String, HashMap<String, String>>,
}

impl OriginSessions {
    fn header(&self, origin: &str) -> Option<String> {
        let cookies = self
            .cookies
            .get(origin)
            .filter(|cookies| !cookies.is_empty())?;
        Some(
            cookies
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("; "),
        )
    }

    fn merge(&mut self, origin: &str, pairs: &[String]) {
        let cookies = self.cookies.entry(origin.to_string()).or_default();
        for pair in pairs {
            if let Some((name, value)) = pair.trim().split_once('=') {
                let name = name.trim();
                let value = value.trim();
                if value.is_empty() {
                    cookies.remove(name);
                } else {
                    cookies.insert(name.to_string(), value.to_string());
                }
            }
        }
    }
}

impl DesktopHttpClient {
    pub fn new() -> Result<Self, NetworkError> {
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            client,
            sessions: RwLock::default(),
        })
    }

    pub fn restore_session_cookie(&self, origin: &str, cookie: &str) {
        let mut sessions = self.sessions.write().unwrap();
        sessions.generation += 1;
        sessions.cookies.clear();
        let pairs = cookie.split(';').map(str::to_owned).collect::<Vec<_>>();
        sessions.merge(origin, &pairs);
    }

    pub fn clear_session_cookies(&self) {
        let mut sessions = self.sessions.write().unwrap();
        sessions.generation += 1;
        sessions.cookies.clear();
    }

    pub fn current_session_cookie(&self, origin: &str) -> Option<String> {
        self.sessions.read().unwrap().header(origin)
    }

    fn snapshot_session(&self, origin: &str) -> (u64, Option<String>) {
        let sessions = self.sessions.read().unwrap();
        (sessions.generation, sessions.header(origin))
    }

    fn capture_session_cookies(&self, origin: &str, generation: u64, pairs: &[String]) {
        let mut sessions = self.sessions.write().unwrap();
        if generation == sessions.generation {
            sessions.merge(origin, pairs);
        }
    }

    pub async fn check_capabilities(
        &self,
        server_url: &str,
        client_version: &str,
    ) -> Result<CapabilityCheckResult, NetworkError> {
        let origin = normalize_server_url(server_url)
            .map_err(|e| NetworkError::InvalidServer(e.to_string()))?;
        let url = format!("{origin}/api/system/capabilities");
        let resp = self
            .client
            .get(&url)
            .header(header::ORIGIN, &origin)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(NetworkError::InvalidResponse(format!(
                "HTTP {}",
                resp.status().as_u16()
            )));
        }
        let capabilities: ServerCapabilities = resp.json().await?;
        Ok(evaluate_compatibility(
            &origin,
            client_version,
            capabilities,
        ))
    }

    pub async fn execute_api(
        &self,
        server_url: &str,
        req: DesktopHttpRequest,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let origin = normalize_server_url(server_url)
            .map_err(|e| NetworkError::InvalidServer(e.to_string()))?;
        validate_api_path(&req.path)?;
        let method = Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| NetworkError::InvalidResponse("invalid HTTP method".to_string()))?;
        let full_url = format!("{origin}{}", req.path);

        let mut builder = self
            .client
            .request(method, &full_url)
            .header(header::ORIGIN, &origin)
            .header(header::REFERER, format!("{origin}/"))
            .header("sec-fetch-site", "same-origin");
        let (generation, session_cookie) = self.snapshot_session(&origin);
        if let Some(cookie) = session_cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        for (k, v) in &req.headers {
            if k.eq_ignore_ascii_case("content-type") {
                builder = builder.header(header::CONTENT_TYPE, v);
            } else if k.eq_ignore_ascii_case("x-getrich-mail-sent") && v == "1" {
                builder = builder.header("x-getrich-mail-sent", "1");
            }
        }
        if let Some(body) = req.body {
            builder = builder.body(body);
        }

        let resp = builder.send().await?;
        let status = resp.status().as_u16();
        let mut resp_headers = HashMap::new();
        let mut captured_cookies = Vec::new();
        for (name, val) in resp.headers() {
            if let Ok(text) = val.to_str() {
                if name == header::SET_COOKIE {
                    if let Some(pair) = text.split(';').next() {
                        captured_cookies.push(pair.trim().to_string());
                    }
                } else if !matches!(
                    name.as_str(),
                    "content-encoding" | "content-length" | "transfer-encoding"
                ) {
                    resp_headers.insert(name.as_str().to_ascii_lowercase(), text.to_string());
                }
            }
        }
        if !captured_cookies.is_empty() {
            self.capture_session_cookies(&origin, generation, &captured_cookies);
        }
        let body = resp.text().await?;
        Ok(DesktopHttpResponse {
            status,
            headers: resp_headers,
            body,
        })
    }
}

pub fn validate_api_path(path: &str) -> Result<(), NetworkError> {
    if !path.starts_with("/api/") || path.contains("://") || path.starts_with("//") {
        return Err(NetworkError::DisallowedPath(path.to_string()));
    }
    Ok(())
}

pub fn evaluate_compatibility(
    origin: &str,
    client_version: &str,
    capabilities: ServerCapabilities,
) -> CapabilityCheckResult {
    let client_ver = Version::parse(client_version).ok();
    let min_ver = Version::parse(&capabilities.min_desktop_version).ok();
    let rec_ver = Version::parse(&capabilities.recommended_desktop_version).ok();
    let update_required = match (&client_ver, &min_ver) {
        (Some(c), Some(m)) => c < m,
        _ => false,
    };
    let update_recommended = !update_required
        && match (&client_ver, &rec_ver) {
            (Some(c), Some(r)) => c < r,
            _ => false,
        };
    CapabilityCheckResult {
        compatible: !update_required,
        update_required,
        update_recommended,
        server_origin: origin.to_string(),
        capabilities,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_api_proxy_paths() {
        assert!(validate_api_path("/api/account/session").is_ok());
        assert!(validate_api_path("https://evil.com/api/x").is_err());
        assert!(validate_api_path("//evil.com/api/x").is_err());
        assert!(validate_api_path("/etc/passwd").is_err());
    }

    #[test]
    fn session_headers_are_origin_scoped_and_reset_invalidates_old_requests() {
        let client = DesktopHttpClient::new().unwrap();
        let primary = "https://primary.example.test";
        let secondary = "https://secondary.example.test";
        client.restore_session_cookie(primary, "session=synthetic");
        let (generation, primary_header) = client.snapshot_session(primary);
        assert_eq!(primary_header.as_deref(), Some("session=synthetic"));
        assert_eq!(client.current_session_cookie(secondary), None);

        client.clear_session_cookies();
        client.capture_session_cookies(primary, generation, &["session=stale".into()]);
        assert_eq!(client.current_session_cookie(primary), None);

        let (generation, _) = client.snapshot_session(secondary);
        client.capture_session_cookies(secondary, generation, &["session=new".into()]);
        assert_eq!(client.current_session_cookie(primary), None);
        assert_eq!(
            client.current_session_cookie(secondary).as_deref(),
            Some("session=new")
        );
    }

    #[test]
    fn evaluates_semver_compatibility_correctly() {
        let caps = ServerCapabilities {
            server_version: "0.3.0".into(),
            api_version: "1".into(),
            min_desktop_version: "0.2.0".into(),
            recommended_desktop_version: "0.3.0".into(),
            account_api_enabled: true,
            nylas_enabled: true,
            capabilities: vec![],
        };
        let old = evaluate_compatibility("https://a.test", "0.1.5", caps.clone());
        assert!(!old.compatible);
        assert!(old.update_required);

        let mid = evaluate_compatibility("https://a.test", "0.2.1", caps.clone());
        assert!(mid.compatible);
        assert!(mid.update_recommended);

        let latest = evaluate_compatibility("https://a.test", "0.3.0", caps);
        assert!(latest.compatible);
        assert!(!latest.update_recommended);
    }
}
