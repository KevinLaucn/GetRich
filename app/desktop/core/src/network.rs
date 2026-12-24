use crate::auth::normalize_server_url;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use reqwest::{Client, Method, header};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::RwLock;
use std::time::Duration;
use thiserror::Error;
use tokio::sync::Mutex;

const SESSION_PATH: &str = "/api/account/session";
const LOGIN_PATH: &str = "/api/account/login";
const LOGOUT_PATH: &str = "/api/account/logout";
const REFRESH_PATH: &str = "/api/account/desktop/refresh";
const DEVICE_COOKIE_PREFIX: &str = "getrich_desktop_device_";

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
    pub mail_enabled: bool,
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

pub const MAX_DESKTOP_RESPONSE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_base64: Option<String>,
}

/// 桌面端受限原生 HTTP 客户端：
/// - 绕开 WebView 同源限制，直接通过 Rust + rustls-tls 与已验证 GetRich 服务器通信；
/// - 不允许绕过 TLS 证书校验；
/// - 自动附带 Origin 与持久化会话 Cookie；
/// - 仅允许调用 `/api/*` 相对路径，拒绝外部任意 URL 代理。
pub struct DesktopHttpClient {
    client: Client,
    sessions: RwLock<OriginSessions>,
    auth_gate: Mutex<()>,
}

#[derive(Default)]
struct OriginSessions {
    generation: u64,
    cookies: HashMap<String, HashMap<String, String>>,
}

impl OriginSessions {
    fn header(&self, origin: &str) -> Option<String> {
        self.request_header(origin, true)
    }

    fn request_header(&self, origin: &str, include_device: bool) -> Option<String> {
        let header = self
            .cookies
            .get(origin)?
            .iter()
            .filter(|(key, _)| include_device || !key.starts_with(DEVICE_COOKIE_PREFIX))
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join("; ");
        if header.is_empty() {
            None
        } else {
            Some(header)
        }
    }

    fn access_cookie(&self, origin: &str) -> Option<String> {
        let cookies = self.cookies.get(origin)?;
        cookies
            .iter()
            .find_map(|(key, value)| key.starts_with("getrich_session_").then(|| value.clone()))
    }

    fn has_device(&self, origin: &str) -> bool {
        self.cookies.get(origin).is_some_and(|cookies| {
            cookies
                .keys()
                .any(|key| key.starts_with(DEVICE_COOKIE_PREFIX))
        })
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
        // This core is also used standalone (without the Tauri updater), so
        // explicitly install the same ring provider before initializing TLS.
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            #[expect(
                deprecated,
                reason = "Keep the existing ring provider shared by SQLx and Tauri; post-quantum TLS is a separate migration"
            )]
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            client,
            sessions: RwLock::default(),
            auth_gate: Mutex::new(()),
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

    #[cfg(test)]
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
        let path = req.path.as_str();
        if path.split('?').next() == Some(REFRESH_PATH) {
            return Err(NetworkError::DisallowedPath(req.path));
        }
        let original = self.sessions.read().unwrap().generation;
        // Serialize login, logout and renewal so a late refresh cannot revive a signed-out device.
        if matches!(path, LOGIN_PATH | LOGOUT_PATH) {
            let _gate = self.auth_gate.lock().await;
            return self.send_api(&origin, &req, original).await;
        }
        let access_before = self.sessions.read().unwrap().access_cookie(&origin);
        let first = self.send_api(&origin, &req, original).await?;
        if !req.method.eq_ignore_ascii_case("GET") || first.status != 401 {
            return Ok(first);
        }
        if !response_error_is(&first, "login_required") {
            // A proxy's 401 is not an authoritative desktop logout.
            if path == SESSION_PATH {
                return Err(NetworkError::InvalidResponse(
                    "无法验证登录状态，请稍后重试".into(),
                ));
            }
            return Ok(first);
        }
        let _gate = self.auth_gate.lock().await;
        {
            let sessions = self.sessions.read().unwrap();
            if sessions.generation != original {
                return Err(NetworkError::InvalidResponse("已切换登录会话".into()));
            }
            if !sessions.has_device(&origin) {
                return Ok(first);
            }
        }
        if self.sessions.read().unwrap().access_cookie(&origin) != access_before {
            return self.send_api(&origin, &req, original).await;
        }

        let refresh = self
            .send_api(
                &origin,
                &DesktopHttpRequest {
                    method: "POST".into(),
                    path: REFRESH_PATH.into(),
                    headers: HashMap::new(),
                    body: None,
                },
                original,
            )
            .await?;
        match refresh.status {
            200 if self.sessions.read().unwrap().access_cookie(&origin) != access_before => {
                self.send_api(&origin, &req, original).await
            }
            401 if response_error_is(&refresh, "desktop_session_revoked") => Ok(first),
            _ => Err(NetworkError::InvalidResponse(
                "暂时无法续期，连线恢复后会重试".into(),
            )),
        }
    }

    pub async fn check_account_session(
        &self,
        origin: &str,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        self.execute_api(
            origin,
            DesktopHttpRequest {
                method: "GET".into(),
                path: SESSION_PATH.into(),
                headers: HashMap::new(),
                body: None,
            },
        )
        .await
    }

    async fn send_api(
        &self,
        origin: &str,
        req: &DesktopHttpRequest,
        expected_generation: u64,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let method = Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| NetworkError::InvalidResponse("invalid HTTP method".to_string()))?;
        let full_url = format!("{origin}{}", req.path);

        let mut builder = self
            .client
            .request(method, &full_url)
            .header(header::ORIGIN, origin)
            .header(header::REFERER, format!("{origin}/"))
            .header("sec-fetch-site", "same-origin");
        let session_cookie = {
            let sessions = self.sessions.read().unwrap();
            if sessions.generation != expected_generation {
                return Err(NetworkError::InvalidResponse("已切换登录会话".into()));
            }
            let with_device = matches!(req.path.as_str(), LOGIN_PATH | LOGOUT_PATH | REFRESH_PATH);
            sessions.request_header(origin, with_device)
        };
        if req.path == LOGIN_PATH && req.method.eq_ignore_ascii_case("POST") {
            builder = builder.header("x-getrich-desktop-session", "1");
        }
        if matches!(req.path.as_str(), SESSION_PATH | REFRESH_PATH) {
            builder = builder.timeout(Duration::from_secs(12));
        }
        if let Some(cookie) = session_cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        for (k, v) in &req.headers {
            if k.eq_ignore_ascii_case("content-type") {
                builder = builder.header(header::CONTENT_TYPE, v);
            } else if k.eq_ignore_ascii_case("x-getrich-mail-sent") && v == "1" {
                builder = builder.header("x-getrich-mail-sent", "1");
            } else if k.eq_ignore_ascii_case("x-getrich-mail-send-protocol")
                && matches!(v.as_str(), "2" | "3" | "4")
            {
                builder = builder.header("x-getrich-mail-send-protocol", v);
            } else if k.eq_ignore_ascii_case("x-getrich-mail-health") && v == "2" {
                builder = builder.header("x-getrich-mail-health", "2");
            }
        }
        if let Some(body) = &req.body {
            builder = builder.body(body.clone());
        }

        let resp = builder.send().await?;
        let status = resp.status().as_u16();
        let mut resp_headers = HashMap::new();
        let mut captured_cookies = Vec::new();
        for (name, val) in resp.headers() {
            if let Ok(text) = val.to_str() {
                if name == header::SET_COOKIE {
                    if let Some(pair) = text.split(';').next() {
                        let pair = pair.trim();
                        if !pair.starts_with(DEVICE_COOKIE_PREFIX)
                            || matches!(req.path.as_str(), LOGIN_PATH | LOGOUT_PATH)
                        {
                            captured_cookies.push(pair.to_string());
                        }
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
            self.capture_session_cookies(origin, expected_generation, &captured_cookies);
        }
        if let Some(len) = resp.content_length()
            && len as usize > MAX_DESKTOP_RESPONSE_BYTES
        {
            return Err(NetworkError::InvalidResponse(
                "response_too_large".to_string(),
            ));
        }
        let content_type = resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let bytes = resp.bytes().await?;
        if bytes.len() > MAX_DESKTOP_RESPONSE_BYTES {
            return Err(NetworkError::InvalidResponse(
                "response_too_large".to_string(),
            ));
        }
        let is_text_like = content_type.is_empty()
            || content_type.starts_with("text/")
            || content_type.contains("json")
            || content_type.contains("xml")
            || content_type.contains("javascript");
        let (body, body_base64) = if is_text_like {
            match String::from_utf8(bytes.to_vec()) {
                Ok(text) => (text, None),
                Err(_) => (String::new(), Some(BASE64.encode(&bytes))),
            }
        } else {
            (String::new(), Some(BASE64.encode(&bytes)))
        };
        Ok(DesktopHttpResponse {
            status,
            headers: resp_headers,
            body,
            body_base64,
        })
    }
}

pub fn response_error_is(response: &DesktopHttpResponse, code: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(&response.body)
        .ok()
        .and_then(|body| {
            body.get("error")
                .and_then(|error| error.as_str())
                .map(|error| error == code)
        })
        .unwrap_or(false)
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

    #[tokio::test]
    async fn remembered_device_refreshes_reads_once_but_never_replays_writes() {
        use std::sync::{
            Arc,
            atomic::{AtomicU16, AtomicUsize, Ordering},
        };
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let refreshed = Arc::new(AtomicUsize::new(0));
        let writes = Arc::new(AtomicUsize::new(0));
        let refresh_status = Arc::new(AtomicU16::new(200));
        let server = tokio::spawn({
            let (refreshed, writes, refresh_status) =
                (refreshed.clone(), writes.clone(), refresh_status.clone());
            async move {
                loop {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut socket = BufReader::new(stream);
                    let mut request_line = String::new();
                    socket.read_line(&mut request_line).await.unwrap();
                    let mut cookie = String::new();
                    loop {
                        let mut header = String::new();
                        socket.read_line(&mut header).await.unwrap();
                        let header = header.trim();
                        if header.is_empty() {
                            break;
                        }
                        if let Some((name, value)) = header.split_once(':')
                            && name.eq_ignore_ascii_case("cookie")
                        {
                            cookie = value.trim().to_string();
                        }
                    }
                    let (status, header, body) =
                        if request_line.starts_with("POST /api/account/desktop/refresh ") {
                            assert!(cookie.contains("getrich_desktop_device_9999=grant"));
                            refreshed.fetch_add(1, Ordering::SeqCst);
                            match refresh_status.load(Ordering::SeqCst) {
                                200 => (
                                    "200 OK",
                                    "Set-Cookie: getrich_session_9999=new; HttpOnly\r\n",
                                    "{}",
                                ),
                                401 => (
                                    "401 Unauthorized",
                                    "",
                                    r#"{"error":"desktop_session_revoked"}"#,
                                ),
                                _ => (
                                    "503 Service Unavailable",
                                    "",
                                    r#"{"error":"desktop_session_unavailable"}"#,
                                ),
                            }
                        } else {
                            assert!(!cookie.contains("getrich_desktop_device_"));
                            if request_line.starts_with("POST") {
                                writes.fetch_add(1, Ordering::SeqCst);
                            }
                            if cookie.contains("getrich_session_9999=new") {
                                ("200 OK", "", "{}")
                            } else {
                                ("401 Unauthorized", "", r#"{"error":"login_required"}"#)
                            }
                        };
                    socket.get_mut().write_all(format!(
                        "HTTP/1.1 {status}\r\n{header}Connection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len(),
                    ).as_bytes()).await.unwrap();
                }
            }
        });
        let client = DesktopHttpClient::new().unwrap();
        let restore = || {
            client.restore_session_cookie(
                &origin,
                "getrich_session_9999=expired; getrich_desktop_device_9999=grant",
            )
        };
        restore();
        let send = client
            .execute_api(
                &origin,
                DesktopHttpRequest {
                    method: "POST".into(),
                    path: "/api/test-send".into(),
                    headers: HashMap::new(),
                    body: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(send.status, 401);
        assert_eq!(writes.load(Ordering::SeqCst), 1);
        assert_eq!(refreshed.load(Ordering::SeqCst), 0);

        let (left, right) = tokio::join!(
            client.check_account_session(&origin),
            client.check_account_session(&origin)
        );
        assert_eq!(left.unwrap().status, 200);
        assert_eq!(right.unwrap().status, 200);
        assert_eq!(refreshed.load(Ordering::SeqCst), 1);

        restore();
        refresh_status.store(503, Ordering::SeqCst);
        assert!(client.check_account_session(&origin).await.is_err());
        assert!(
            client
                .current_session_cookie(&origin)
                .unwrap()
                .contains("desktop_device")
        );
        refresh_status.store(401, Ordering::SeqCst);
        assert_eq!(
            client.check_account_session(&origin).await.unwrap().status,
            401
        );
        server.abort();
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
            mail_enabled: true,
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

    #[tokio::test]
    async fn mail_send_protocol_four_reaches_server_without_replaying_write() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(stream);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("POST /api/mail/send "));
            let mut protocol = None;
            loop {
                line.clear();
                socket.read_line(&mut line).await.unwrap();
                if line.trim().is_empty() {
                    break;
                }
                if let Some((name, value)) = line.split_once(':')
                    && name.eq_ignore_ascii_case("x-getrich-mail-send-protocol")
                {
                    protocol = Some(value.trim().to_owned());
                }
            }
            assert_eq!(protocol.as_deref(), Some("4"));
            let body = r#"{"sent":false,"state":"cancelled","admissionRejected":true,"rejectedRequestKey":"fixture"}"#;
            socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        });
        let client = DesktopHttpClient::new().unwrap();
        let response = client
            .execute_api(
                &format!("http://{addr}"),
                DesktopHttpRequest {
                    method: "POST".into(),
                    path: "/api/mail/send".into(),
                    headers: HashMap::from([("x-getrich-mail-send-protocol".into(), "4".into())]),
                    body: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(response.status, 200);
        assert!(response.body.contains("admissionRejected"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn binary_response_preserves_non_utf8_bytes_losslessly() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload: Vec<u8> = vec![0x25, 0x50, 0x44, 0x46, 0x00, 0xFF, 0xFE, 0x80, 0x91, 0x0A];
        let payload_clone = payload.clone();

        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf).await;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload_clone.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            socket.write_all(&payload_clone).await.unwrap();
        });

        let client = DesktopHttpClient::new().unwrap();
        let resp = client
            .execute_api(
                &format!("http://{addr}"),
                DesktopHttpRequest {
                    method: "GET".to_string(),
                    path: "/api/account/mail/attachment".to_string(),
                    headers: HashMap::new(),
                    body: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(resp.status, 200);
        assert!(resp.body.is_empty());
        let decoded = BASE64.decode(resp.body_base64.unwrap()).unwrap();
        assert_eq!(decoded, payload);
    }
}
