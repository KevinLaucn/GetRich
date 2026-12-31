use crate::auth::normalize_server_url;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use futures::{StreamExt, stream};
use reqwest::{Client, Method, header};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::sync::{Mutex, watch};
use uuid::Uuid;

const SESSION_PATH: &str = "/api/account/session";
const LOGIN_PATH: &str = "/api/account/login";
const LOGOUT_PATH: &str = "/api/account/logout";
const REFRESH_PATH: &str = "/api/account/desktop/refresh";
const VAULT_CONFIG_PATH: &str = "/api/account/integrations/vaultwarden";
const VAULT_UNLOCK_PATH: &str = "/api/account/integrations/vaultwarden/unlock";
const VAULT_PIN_PATH: &str = "/api/account/integrations/vaultwarden/pin";
const VAULT_REQUEST_MAX: usize = 4 * 1024 * 1024;
const VAULT_HEADER_MAX: usize = 16 * 1024;
const VAULT_ICON_MAX: usize = 1024 * 1024;
const VAULT_ICON_BATCH_MAX: usize = 8;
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
const MAX_WEBDAV_FILE_BYTES: usize = 64 * 1024 * 1024;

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
    vault_client: Client,
    sessions: RwLock<OriginSessions>,
    auth_gate: Mutex<()>,
    attachment_uploads: std::sync::Mutex<HashMap<Uuid, AttachmentUpload>>,
}

// Created at native ticket reservation. Never accept a session generation or
// a different owner from the webview when the batch is dispatched.
#[derive(PartialEq, Eq)]
pub struct VaultIconSession {
    origin: String,
    owner_email: String,
    generation: u64,
}

struct AttachmentUpload {
    origin: String,
    generation: u64,
    created: Instant,
    started: bool,
    cancel: watch::Sender<bool>,
}

struct RegisteredUpload<'a> {
    registry: &'a std::sync::Mutex<HashMap<Uuid, AttachmentUpload>>,
    id: Uuid,
}

impl Drop for RegisteredUpload<'_> {
    fn drop(&mut self) {
        self.registry.lock().unwrap().remove(&self.id);
    }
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
        let vault_client = Client::builder()
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .cookie_store(false)
            .build()?;
        Ok(Self {
            client,
            vault_client,
            sessions: RwLock::default(),
            auth_gate: Mutex::new(()),
            attachment_uploads: std::sync::Mutex::new(HashMap::new()),
        })
    }

    pub fn restore_session_cookie(&self, origin: &str, cookie: &str) {
        let mut sessions = self.sessions.write().unwrap();
        sessions.generation += 1;
        sessions.cookies.clear();
        let pairs = cookie.split(';').map(str::to_owned).collect::<Vec<_>>();
        sessions.merge(origin, &pairs);
        self.cancel_all_attachment_uploads();
    }

    pub fn clear_session_cookies(&self) {
        let mut sessions = self.sessions.write().unwrap();
        sessions.generation += 1;
        sessions.cookies.clear();
        self.cancel_all_attachment_uploads();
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

    /// The worker owns its Vault token and encryption state. This native bridge
    /// accepts only the finite SDK operation surface at the authenticated
    /// server's own HTTPS /vault mount. Never forward GetRich session cookies.
    pub async fn execute_vault(
        &self,
        server_url: &str,
        owner_email: &str,
        req: DesktopHttpRequest,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let origin = vault_server_origin(server_url)?;
        self.execute_vault_checked(&origin, owner_email, req).await
    }

    async fn execute_vault_checked(
        &self,
        origin: &str,
        owner_email: &str,
        req: DesktopHttpRequest,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let is_write = validate_vault_request(&req)?;
        let generation = self.vault_generation(origin)?;
        let config = self
            .checked_vault_config(origin, owner_email, generation)
            .await?;
        if is_write && !config.permits_write(origin) {
            return Err(vault_error("保险库配置已更改或未启用"));
        }
        // Prelogin/token/sync may verify the fixed same-host mount before the
        // user saves its integration; no mutation is permitted in that mode.
        self.send_vault_request(origin, req, generation).await
    }

    pub fn vault_icon_session(
        &self,
        server_url: &str,
        owner_email: &str,
    ) -> Result<VaultIconSession, NetworkError> {
        let origin = vault_server_origin(server_url)?;
        Ok(VaultIconSession {
            generation: self.vault_generation(&origin)?,
            origin,
            owner_email: owner_email.to_owned(),
        })
    }

    pub async fn execute_vault_icons(
        &self,
        session: &VaultIconSession,
        paths: Vec<String>,
    ) -> Result<Vec<Option<DesktopHttpResponse>>, NetworkError> {
        if paths.is_empty()
            || paths.len() > VAULT_ICON_BATCH_MAX
            || paths.iter().any(|path| !vault_icon_path(path))
        {
            return Err(vault_error("保险库图标请求不受支持"));
        }
        let origin = session.origin.as_str();
        let generation = session.generation;
        self.ensure_vault_generation(origin, generation)?;
        let config = self
            .checked_vault_config(origin, &session.owner_email, generation)
            .await?;
        if !config.permits_write(origin) {
            return Err(vault_error("保险库配置已更改或未启用"));
        }
        let icons = stream::iter(paths)
            .map(|path| async move {
                let request = DesktopHttpRequest {
                    method: "GET".into(),
                    path,
                    headers: HashMap::new(),
                    body: None,
                };
                self.send_vault_request(origin, request, generation)
                    .await
                    .ok()
            })
            .buffered(4)
            .collect()
            .await;
        self.ensure_vault_generation(origin, generation)?;
        Ok(icons)
    }

    async fn checked_vault_config(
        &self,
        origin: &str,
        owner_email: &str,
        generation: u64,
    ) -> Result<VaultBridgeConfig, NetworkError> {
        self.verify_vault_owner(origin, owner_email, generation)
            .await?;
        // Fetch the actual owner's configuration using the pinned GetRich
        // session, not the worker's claim. This also checks revocation/role.
        let config = self
            .execute_api(
                origin,
                DesktopHttpRequest {
                    method: "GET".into(),
                    path: VAULT_CONFIG_PATH.into(),
                    headers: HashMap::new(),
                    body: None,
                },
            )
            .await
            .map_err(|_| vault_error("保险库授权检查失败"))?;
        self.ensure_vault_generation(origin, generation)?;
        if config.status != 200 {
            return Err(vault_error("保险库需要当前管理员授权"));
        }
        serde_json::from_str(&config.body).map_err(|_| vault_error("保险库配置无效"))
    }

    // Sensitive account PUT/unlock POST traverse the authenticated account API,
    // but require the same native identity and generation checks before and after.
    pub async fn execute_vault_account(
        &self,
        server_url: &str,
        owner_email: &str,
        req: DesktopHttpRequest,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let origin = vault_server_origin(server_url)?;
        if !vault_account_secret_request(&req)
            || req.body.as_ref().is_some_and(|body| body.len() > 16_384)
            || req.headers.len() > 16
            || req
                .headers
                .iter()
                .any(|(k, v)| k.len() > 80 || v.len() > 4096)
        {
            return Err(vault_error("保险库账号请求不受支持"));
        }
        let generation = self.vault_generation(&origin)?;
        self.verify_vault_owner(&origin, owner_email, generation)
            .await?;
        // Do not call execute_api here: it would capture a fresh generation if
        // the session changes between the verification and actual dispatch.
        let response = self
            .send_api(&origin, &req, generation)
            .await
            .map_err(|_| vault_error("保险库账号请求失败"))?;
        self.ensure_vault_generation(&origin, generation)?;
        Ok(response)
    }

    async fn verify_vault_owner(
        &self,
        origin: &str,
        owner_email: &str,
        generation: u64,
    ) -> Result<(), NetworkError> {
        let session = self
            .execute_api(
                origin,
                DesktopHttpRequest {
                    method: "GET".into(),
                    path: SESSION_PATH.into(),
                    headers: HashMap::new(),
                    body: None,
                },
            )
            .await
            .map_err(|_| vault_error("保险库授权检查失败"))?;
        self.ensure_vault_generation(origin, generation)?;
        let email = serde_json::from_str::<serde_json::Value>(&session.body)
            .ok()
            .and_then(|v| v.get("email")?.as_str().map(str::to_owned));
        if session.status != 200
            || !email.is_some_and(|value| value.trim().eq_ignore_ascii_case(owner_email.trim()))
        {
            return Err(vault_error("保险库需要当前登录会话"));
        }
        Ok(())
    }

    async fn send_vault_request(
        &self,
        origin: &str,
        req: DesktopHttpRequest,
        generation: u64,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        self.ensure_vault_generation(origin, generation)?;
        let is_icon = vault_icon_path(&req.path);
        let method =
            Method::from_bytes(req.method.as_bytes()).map_err(|_| vault_error("保险库请求无效"))?;
        let mut builder = self
            .vault_client
            .request(method, format!("{origin}{}", req.path));
        for (name, value) in &req.headers {
            let name = name.to_ascii_lowercase();
            // Browser-owned Cookie/Origin/Referer and any unrecognised headers
            // are discarded; Vault auth is independent from GetRich auth.
            if vault_header_allowed(&name) {
                let mut value = header::HeaderValue::from_str(value)
                    .map_err(|_| vault_error("保险库请求头无效"))?;
                // Do not let diagnostic formatting expose bearer credentials,
                // encoded email, or device identifiers.
                value.set_sensitive(true);
                builder = builder.header(name, value);
            }
        }
        if let Some(body) = req.body {
            builder = builder.body(body);
        }
        self.ensure_vault_generation(origin, generation)?;
        let response = builder
            .send()
            .await
            .map_err(|_| vault_error("保险库网络请求失败"))?;
        self.ensure_vault_generation(origin, generation)?;
        let status = response.status();
        if status.is_redirection() {
            return Err(vault_error("保险库拒绝重定向"));
        }
        let mut headers = HashMap::new();
        for name in [header::CONTENT_TYPE, header::RETRY_AFTER] {
            if let Some(value) = response.headers().get(&name).and_then(|v| v.to_str().ok())
                && value.len() <= 1024
            {
                headers.insert(name.as_str().to_owned(), value.to_owned());
            }
        }
        if is_icon {
            // Icon requests must never create a generic binary proxy. Only a
            // successful, bounded image from the configured Vault mount is returned.
            let body_base64 = if status.as_u16() == 200 {
                if !headers
                    .get("content-type")
                    .is_some_and(|mime| vault_icon_mime(mime))
                {
                    return Err(vault_error("保险库图标响应格式无效"));
                }
                let bytes = self
                    .read_vault_bytes(response, origin, generation, VAULT_ICON_MAX)
                    .await?;
                if bytes.is_empty() {
                    return Err(vault_error("保险库图标响应为空"));
                }
                Some(BASE64.encode(bytes))
            } else {
                None
            };
            return Ok(DesktopHttpResponse {
                status: status.as_u16(),
                headers,
                body: String::new(),
                body_base64,
            });
        }
        let body = self.read_vault_body(response, origin, generation).await?;
        Ok(DesktopHttpResponse {
            status: status.as_u16(),
            headers,
            body,
            body_base64: None,
        })
    }

    fn vault_generation(&self, origin: &str) -> Result<u64, NetworkError> {
        let sessions = self.sessions.read().unwrap();
        if sessions.access_cookie(origin).is_none() {
            return Err(vault_error("保险库需要当前登录会话"));
        }
        Ok(sessions.generation)
    }

    fn ensure_vault_generation(&self, origin: &str, expected: u64) -> Result<(), NetworkError> {
        if self.vault_generation(origin)? != expected {
            return Err(vault_error("已切换登录会话"));
        }
        Ok(())
    }

    async fn read_vault_body(
        &self,
        response: reqwest::Response,
        origin: &str,
        generation: u64,
    ) -> Result<String, NetworkError> {
        let bytes = self
            .read_vault_bytes(response, origin, generation, MAX_DESKTOP_RESPONSE_BYTES)
            .await?;
        String::from_utf8(bytes).map_err(|_| vault_error("保险库响应格式无效"))
    }

    async fn read_vault_bytes(
        &self,
        mut response: reqwest::Response,
        origin: &str,
        generation: u64,
        limit: usize,
    ) -> Result<Vec<u8>, NetworkError> {
        if response
            .content_length()
            .is_some_and(|len| len > limit as u64)
        {
            return Err(vault_error("保险库响应过大"));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| vault_error("保险库响应中断"))?
        {
            self.ensure_vault_generation(origin, generation)?;
            if chunk.len() > limit.saturating_sub(bytes.len()) {
                return Err(vault_error("保险库响应过大"));
            }
            bytes.extend_from_slice(&chunk);
        }
        self.ensure_vault_generation(origin, generation)?;
        Ok(bytes)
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
        let (status, headers, bytes) = self.execute_api_bytes(server_url, req).await?;
        Ok(bytes_to_desktop_http_response(status, headers, bytes))
    }

    /// Execute an API request with a raw binary payload (`Vec<u8>`) for staged attachment uploads
    /// without base64/JSON encoding overhead.
    pub async fn execute_api_upload_binary(
        &self,
        server_url: &str,
        method: &str,
        path: &str,
        content_type: &str,
        bytes: Vec<u8>,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let generation = self.sessions.read().unwrap().generation;
        self.upload_attachment_bytes(
            server_url,
            method,
            path,
            content_type,
            bytes,
            generation,
            |_, _| {},
        )
        .await
    }

    /// Reserve a one-shot native upload before the webview sends its raw
    /// bytes. Cancellation before IPC arrival removes this reservation;
    /// changing the login cancels both reserved and active transfers.
    pub fn begin_mail_attachment_upload(&self, server_url: &str) -> Result<Uuid, NetworkError> {
        let origin = normalize_server_url(server_url)
            .map_err(|e| NetworkError::InvalidServer(e.to_string()))?;
        let sessions = self.sessions.read().unwrap();
        let mut uploads = self.attachment_uploads.lock().unwrap();
        uploads.retain(|_, u| u.started || u.created.elapsed() < Duration::from_secs(120));
        if uploads.len() >= 64 {
            return Err(NetworkError::InvalidResponse(
                "上传任务过多，请稍后重试".into(),
            ));
        }
        let (cancel, _) = watch::channel(false);
        let id = Uuid::new_v4();
        uploads.insert(
            id,
            AttachmentUpload {
                origin,
                generation: sessions.generation,
                created: Instant::now(),
                started: false,
                cancel,
            },
        );
        Ok(id)
    }

    pub fn cancel_mail_attachment_upload(&self, id: Uuid) {
        if let Some(upload) = self.attachment_uploads.lock().unwrap().remove(&id) {
            let _ = upload.cancel.send(true);
        }
    }

    fn cancel_all_attachment_uploads(&self) {
        for (_, upload) in self.attachment_uploads.lock().unwrap().drain() {
            let _ = upload.cancel.send(true);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn execute_registered_mail_attachment_upload(
        &self,
        id: Uuid,
        server_url: &str,
        method: &str,
        path: &str,
        content_type: &str,
        bytes: Vec<u8>,
        progress: impl FnMut(usize, usize) + Send + 'static,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let origin = normalize_server_url(server_url)
            .map_err(|e| NetworkError::InvalidServer(e.to_string()))?;
        let (generation, mut cancel) = {
            let mut uploads = self.attachment_uploads.lock().unwrap();
            let upload = uploads
                .get_mut(&id)
                .filter(|p| {
                    p.origin == origin
                        && !p.started
                        && p.created.elapsed() < Duration::from_secs(120)
                })
                .ok_or_else(|| NetworkError::InvalidResponse("上传已取消或失效".into()))?;
            upload.started = true;
            (upload.generation, upload.cancel.subscribe())
        };
        let _registered = RegisteredUpload {
            registry: &self.attachment_uploads,
            id,
        };
        // Dropping the reqwest future stops the request/response body stream;
        // late server commits remain protected by staged-key revocation.
        tokio::select! {
            biased;
            _ = cancel.wait_for(|cancelled| *cancelled) => Err(NetworkError::InvalidResponse("上传已取消".into())),
            result = self.upload_attachment_bytes(
                &origin, method, path, content_type, bytes, generation, progress,
            ) => result,
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_attachment_bytes(
        &self,
        server_url: &str,
        method: &str,
        path: &str,
        content_type: &str,
        bytes: Vec<u8>,
        expected_generation: u64,
        progress: impl FnMut(usize, usize) + Send + 'static,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let origin = normalize_server_url(server_url)
            .map_err(|e| NetworkError::InvalidServer(e.to_string()))?;
        validate_api_path(path)?;
        // Only explicit raw-upload routes may use the authenticated binary IPC.
        let (max_bytes, size_error) = match path.split('?').next() {
            Some("/api/mail/drafts/attachments") => (18_000_000, "mail_size_limit"),
            Some("/api/account/chat/attachments/upload") => (10 * 1024 * 1024, "payload_too_large"),
            Some("/api/account/webdav/files/upload") => {
                (MAX_WEBDAV_FILE_BYTES, "payload_too_large")
            }
            _ => return Err(NetworkError::DisallowedPath(path.to_string())),
        };
        if !method.eq_ignore_ascii_case("POST") {
            return Err(NetworkError::DisallowedPath(path.to_string()));
        }
        if bytes.len() > max_bytes {
            return Err(NetworkError::InvalidResponse(size_error.into()));
        }
        let http_method = Method::from_bytes(method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| NetworkError::InvalidResponse("invalid HTTP method".to_string()))?;
        let full_url = format!("{origin}{path}");
        let mut builder = self
            .client
            .request(http_method, &full_url)
            .header(header::ORIGIN, &origin)
            .header(header::REFERER, format!("{origin}/"))
            .header("sec-fetch-site", "same-origin")
            .header(header::CONTENT_TYPE, content_type)
            .header(header::CONTENT_LENGTH, bytes.len().to_string());
        let session_cookie = {
            let sessions = self.sessions.read().unwrap();
            if sessions.generation != expected_generation {
                return Err(NetworkError::InvalidResponse("已切换登录会话".into()));
            }
            sessions.request_header(&origin, false)
        };
        if let Some(cookie) = session_cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        // Bytes owns the existing Vec without a full payload clone. Progress
        // counts bytes yielded to the HTTP transport, not server acceptance.
        let total = bytes.len();
        let stream = futures::stream::unfold(
            (bytes::Bytes::from(bytes), 0_usize, progress),
            move |(mut remaining, mut sent, mut progress)| {
                let result = if remaining.is_empty() {
                    None
                } else {
                    let chunk = remaining.split_to(remaining.len().min(64 * 1024));
                    sent += chunk.len();
                    if sent.is_multiple_of(256 * 1024) || sent == total {
                        progress(sent, total);
                    }
                    Some((Ok::<_, std::io::Error>(chunk), (remaining, sent, progress)))
                };
                std::future::ready(result)
            },
        );
        builder = builder.body(reqwest::Body::wrap_stream(stream));
        let mut resp = builder.send().await?;
        let status = resp.status().as_u16();
        let mut resp_headers = HashMap::new();
        for (name, val) in resp.headers() {
            if let Ok(text) = val.to_str()
                && !matches!(
                    name.as_str(),
                    "content-encoding" | "content-length" | "transfer-encoding" | "set-cookie"
                )
            {
                resp_headers.insert(name.as_str().to_ascii_lowercase(), text.to_string());
            }
        }
        // Staging responses contain only metadata. Never allocate an unbounded
        // response or expose a previous login session's data after switching.
        const MAX_STAGING_RESPONSE: usize = 64 * 1024;
        let mut response_bytes = Vec::new();
        while let Some(chunk) = resp.chunk().await? {
            if self.sessions.read().unwrap().generation != expected_generation {
                return Err(NetworkError::InvalidResponse("已切换登录会话".into()));
            }
            if response_bytes.len().saturating_add(chunk.len()) > MAX_STAGING_RESPONSE {
                return Err(NetworkError::InvalidResponse("response_too_large".into()));
            }
            response_bytes.extend_from_slice(&chunk);
        }
        if self.sessions.read().unwrap().generation != expected_generation {
            return Err(NetworkError::InvalidResponse("已切换登录会话".into()));
        }
        Ok(bytes_to_desktop_http_response(
            status,
            resp_headers,
            response_bytes,
        ))
    }

    /// Execute an API request and return a packed binary frame `[u32 BE meta_len][meta JSON][raw body]`
    /// for zero-base64 Tauri IPC delivery of attachments, PDFs, and images.
    pub async fn execute_api_binary_frame(
        &self,
        server_url: &str,
        req: DesktopHttpRequest,
    ) -> Result<Vec<u8>, NetworkError> {
        let (status, headers, bytes) = self.execute_api_bytes(server_url, req).await?;
        Ok(pack_binary_http_frame(status, &headers, &bytes))
    }

    async fn execute_api_bytes(
        &self,
        server_url: &str,
        req: DesktopHttpRequest,
    ) -> Result<(u16, HashMap<String, String>, Vec<u8>), NetworkError> {
        let origin = normalize_server_url(server_url)
            .map_err(|e| NetworkError::InvalidServer(e.to_string()))?;
        validate_api_path(&req.path)?;
        let path = req.path.as_str();
        if path.split('?').next() == Some(REFRESH_PATH) {
            return Err(NetworkError::DisallowedPath(req.path));
        }
        let vault_sensitive = vault_account_secret_request(&req);
        let original = if vault_sensitive {
            self.vault_generation(&origin)?
        } else {
            self.sessions.read().unwrap().generation
        };
        if vault_sensitive && !origin.starts_with("https://") {
            return Err(vault_error("保险库需要 HTTPS"));
        }
        // Serialize login, logout and renewal so a late refresh cannot revive a signed-out device.
        if matches!(path, LOGIN_PATH | LOGOUT_PATH) {
            let _gate = self.auth_gate.lock().await;
            return self.send_api_raw(&origin, &req, original).await;
        }
        let access_before = self.sessions.read().unwrap().access_cookie(&origin);
        let first = if vault_sensitive {
            self.send_api_raw(&origin, &req, original)
                .await
                .map_err(|_| vault_error("保险库账号请求失败"))?
        } else {
            self.send_api_raw(&origin, &req, original).await?
        };
        if vault_sensitive {
            self.ensure_vault_generation(&origin, original)?;
        }
        if !req.method.eq_ignore_ascii_case("GET") || first.0 != 401 {
            return Ok(first);
        }
        if !raw_response_error_is(&first.2, "login_required") {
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
            return self.send_api_raw(&origin, &req, original).await;
        }

        let refresh = self
            .send_api_raw(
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
        match refresh.0 {
            200 if self.sessions.read().unwrap().access_cookie(&origin) != access_before => {
                self.send_api_raw(&origin, &req, original).await
            }
            401 if raw_response_error_is(&refresh.2, "desktop_session_revoked") => Ok(first),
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

    async fn send_api_raw(
        &self,
        origin: &str,
        req: &DesktopHttpRequest,
        expected_generation: u64,
    ) -> Result<(u16, HashMap<String, String>, Vec<u8>), NetworkError> {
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
            } else if k.eq_ignore_ascii_case("x-getrich-mail-assets") && v == "1" {
                builder = builder.header("x-getrich-mail-assets", "1");
            } else if k.eq_ignore_ascii_case("x-getrich-mail-identity") && v == "1" {
                builder = builder.header("x-getrich-mail-identity", "1");
            } else if k.eq_ignore_ascii_case("x-getrich-mail-send-protocol")
                && matches!(v.as_str(), "2" | "3" | "4")
            {
                builder = builder.header("x-getrich-mail-send-protocol", v);
            } else if k.eq_ignore_ascii_case("x-getrich-mail-health") && v == "2" {
                builder = builder.header("x-getrich-mail-health", "2");
            } else if k.eq_ignore_ascii_case("x-getrich-vault-unlock")
                && v == "1"
                && vault_account_secret_request(req)
            {
                builder = builder.header("x-getrich-vault-unlock", "1");
            } else if k.eq_ignore_ascii_case("x-getrich-vaultwarden")
                && v == "1"
                && matches!(req.path.as_str(), SESSION_PATH | LOGIN_PATH)
            {
                builder = builder.header("x-getrich-vaultwarden", "1");
            }
        }
        if let Some(body) = &req.body {
            builder = builder.body(body.clone());
        }

        let resp = builder.send().await?;
        let status = resp.status().as_u16();
        if vault_account_secret_request(req) {
            self.ensure_vault_generation(origin, expected_generation)?;
            if resp.status().is_redirection() {
                return Err(vault_error("保险库拒绝重定向"));
            }
            let mut headers = HashMap::new();
            if let Some(value) = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                && value.len() <= 1024
            {
                headers.insert("content-type".into(), value.to_owned());
            }
            let body = self
                .read_vault_body(resp, origin, expected_generation)
                .await?;
            // Secret responses must never affect the session cookie jar.
            return Ok((status, headers, body.into_bytes()));
        }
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
        let response_limit = if req.method.eq_ignore_ascii_case("GET")
            && req.path.split('?').next() == Some("/api/account/webdav/files/download")
        {
            MAX_WEBDAV_FILE_BYTES
        } else {
            MAX_DESKTOP_RESPONSE_BYTES
        };
        let expected_len = resp.content_length();
        if let Some(len) = expected_len
            && len as usize > response_limit
        {
            return Err(NetworkError::InvalidResponse(
                "response_too_large".to_string(),
            ));
        }
        let cap = expected_len
            .and_then(|n| usize::try_from(n).ok())
            .map(|n| n.min(response_limit))
            .unwrap_or(0);
        let mut bytes = Vec::with_capacity(cap);
        let mut stream_resp = resp;
        while let Some(chunk) = stream_resp.chunk().await? {
            if bytes.len().saturating_add(chunk.len()) > response_limit {
                return Err(NetworkError::InvalidResponse(
                    "response_too_large".to_string(),
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok((status, resp_headers, bytes))
    }
}

fn raw_response_error_is(body: &[u8], expected: &str) -> bool {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return false;
    };
    value.get("error").and_then(|v| v.as_str()) == Some(expected)
}

fn bytes_to_desktop_http_response(
    status: u16,
    headers: HashMap<String, String>,
    bytes: Vec<u8>,
) -> DesktopHttpResponse {
    let content_type = headers
        .get("content-type")
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let is_text_like = content_type.is_empty()
        || content_type.starts_with("text/")
        || content_type.contains("json")
        || content_type.contains("xml")
        || content_type.contains("javascript");
    let (body, body_base64) = if is_text_like {
        match String::from_utf8(bytes) {
            Ok(text) => (text, None),
            Err(err) => (String::new(), Some(BASE64.encode(err.into_bytes()))),
        }
    } else {
        (String::new(), Some(BASE64.encode(&bytes)))
    };
    DesktopHttpResponse {
        status,
        headers,
        body,
        body_base64,
    }
}

impl DesktopHttpClient {
    async fn send_api(
        &self,
        origin: &str,
        req: &DesktopHttpRequest,
        expected_generation: u64,
    ) -> Result<DesktopHttpResponse, NetworkError> {
        let (status, headers, bytes) = self.send_api_raw(origin, req, expected_generation).await?;
        Ok(bytes_to_desktop_http_response(status, headers, bytes))
    }
}

pub fn pack_binary_http_frame(
    status: u16,
    headers: &HashMap<String, String>,
    body: &[u8],
) -> Vec<u8> {
    #[derive(Serialize)]
    struct FrameMeta<'a> {
        status: u16,
        headers: &'a HashMap<String, String>,
    }
    let meta =
        serde_json::to_vec(&FrameMeta { status, headers }).unwrap_or_else(|_| b"{}".to_vec());
    let meta_len = u32::try_from(meta.len()).unwrap_or(0);
    let mut out = Vec::with_capacity(4 + meta.len() + body.len());
    out.extend_from_slice(&meta_len.to_be_bytes());
    out.extend_from_slice(&meta);
    out.extend_from_slice(body);
    out
}

fn vault_error(message: &str) -> NetworkError {
    NetworkError::InvalidResponse(message.into())
}

#[derive(Deserialize)]
struct VaultBridgeConfig {
    enabled: bool,
    origin: Option<String>,
}

impl VaultBridgeConfig {
    fn permits_write(&self, server: &str) -> bool {
        self.enabled && self.origin.as_deref() == Some(format!("{server}/vault").as_str())
    }
}

fn vault_server_origin(raw: &str) -> Result<String, NetworkError> {
    let parsed = url::Url::parse(raw).map_err(|_| vault_error("保险库服务器地址无效"))?;
    if parsed.scheme() != "https"
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(vault_error("保险库需要同一 HTTPS 服务端"));
    }
    Ok(parsed.origin().ascii_serialization())
}

pub fn vault_account_secret_request(req: &DesktopHttpRequest) -> bool {
    (req.method.eq_ignore_ascii_case("PUT") && req.path == VAULT_CONFIG_PATH)
        || (req.method.eq_ignore_ascii_case("POST")
            && matches!(req.path.as_str(), VAULT_UNLOCK_PATH | VAULT_PIN_PATH))
}

fn vault_header_allowed(name: &str) -> bool {
    matches!(
        name,
        "authorization"
            | "content-type"
            | "accept"
            | "bitwarden-client-name"
            | "bitwarden-client-version"
            | "bitwarden-package-type"
            | "device-type"
            | "device-identifier"
            | "user-agent"
            | "auth-email"
    )
}

/// A public DNS host is the sole variable in the internal icon endpoint.
fn vault_icon_path(path: &str) -> bool {
    let Some(host) = path
        .strip_prefix("/vault/icons/")
        .and_then(|p| p.strip_suffix("/icon.png"))
    else {
        return false;
    };
    if host.len() > 253 || !host.contains('.') || !host.is_ascii() {
        return false;
    }
    let Some(tld) = host.rsplit('.').next() else {
        return false;
    };
    if !tld.as_bytes().first().is_some_and(u8::is_ascii_lowercase) {
        return false;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && label
                .as_bytes()
                .last()
                .is_some_and(u8::is_ascii_alphanumeric)
            && label
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    })
}

fn vault_icon_mime(value: &str) -> bool {
    matches!(
        value
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "image/png"
            | "image/x-icon"
            | "image/vnd.microsoft.icon"
            | "image/webp"
            | "image/jpeg"
            | "image/gif"
            | "image/bmp"
            | "image/svg+xml"
    )
}

/// Return whether a request mutates the vault. Match raw path segments exactly;
/// never allow URL parsing or percent decoding to expand the operation surface.
fn validate_vault_request(req: &DesktopHttpRequest) -> Result<bool, NetworkError> {
    let reject = || vault_error("保险库请求不受支持");
    if req.path.len() > 120
        || req
            .body
            .as_ref()
            .is_some_and(|b| b.len() > VAULT_REQUEST_MAX)
        || req.headers.len() > 32
        || req
            .headers
            .iter()
            .any(|(k, v)| k.len() > 80 || v.len() > VAULT_HEADER_MAX)
        || req
            .headers
            .iter()
            .map(|(k, v)| k.len() + v.len())
            .sum::<usize>()
            > VAULT_HEADER_MAX
    {
        return Err(reject());
    }
    let write = match (req.method.as_str(), req.path.as_str()) {
        (
            "POST",
            "/vault/identity/accounts/prelogin/password"
            | "/vault/identity/accounts/prelogin"
            | "/vault/identity/connect/token",
        ) => false,
        ("GET", "/vault/api/sync") if req.body.is_none() => false,
        ("POST", "/vault/api/ciphers" | "/vault/api/ciphers/create" | "/vault/api/folders") => true,
        ("PUT", path) => {
            let tail = path
                .strip_prefix("/vault/api/ciphers/")
                .ok_or_else(reject)?;
            let (id, suffix) = tail.split_once('/').unwrap_or((tail, ""));
            if id.len() != 36
                || uuid::Uuid::parse_str(id).is_err()
                || !matches!(suffix, "" | "delete" | "restore")
            {
                return Err(reject());
            }
            // A trailing slash is not a permitted alternative endpoint.
            if path.ends_with('/') {
                return Err(reject());
            }
            true
        }
        _ => return Err(reject()),
    };
    // Forward only Bearer auth to vault data APIs, not the identity server.
    let authorizations: Vec<_> = req
        .headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("authorization"))
        .collect();
    if authorizations.len() > 1
        || (req.path.starts_with("/vault/api/")
            && !authorizations
                .first()
                .is_some_and(|(_, v)| v.starts_with("Bearer ") && v.len() > 7))
        || (req.path.starts_with("/vault/identity/") && !authorizations.is_empty())
    {
        return Err(reject());
    }
    Ok(write)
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
    let route = path.split('?').next().unwrap_or_default();
    if !path.starts_with("/api/")
        || path.contains("://")
        || path.contains('#')
        || route.contains('%')
        || route.contains('\\')
        || route.contains("//")
        || route
            .bytes()
            .any(|c| c.is_ascii_control() || c.is_ascii_whitespace())
        || route.split('/').any(|part| matches!(part, "." | ".."))
    {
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

    fn vault_req(method: &str, path: &str) -> DesktopHttpRequest {
        let headers = if path.starts_with("/vault/api/") {
            HashMap::from([("Authorization".into(), "Bearer synthetic".into())])
        } else {
            HashMap::new()
        };
        DesktopHttpRequest {
            method: method.into(),
            path: path.into(),
            headers,
            body: None,
        }
    }

    #[test]
    fn vault_allowlist_contains_only_exact_supported_operations() {
        assert_eq!(
            vault_server_origin("https://fixture.test").unwrap(),
            "https://fixture.test"
        );
        for bad in [
            "http://127.0.0.1:1234",
            "https://fixture.test/vault",
            "https://fixture.test?x=1",
            "https://user@fixture.test",
            "https://fixture.test/#fragment",
        ] {
            assert!(vault_server_origin(bad).is_err(), "{bad}");
        }
        for (method, path, write) in [
            ("POST", "/vault/identity/accounts/prelogin/password", false),
            ("POST", "/vault/identity/connect/token", false),
            ("GET", "/vault/api/sync", false),
            ("POST", "/vault/api/folders", true),
            ("POST", "/vault/api/ciphers", true),
            (
                "PUT",
                "/vault/api/ciphers/123e4567-e89b-42d3-a456-426614174000",
                true,
            ),
            (
                "PUT",
                "/vault/api/ciphers/123e4567-e89b-42d3-a456-426614174000/delete",
                true,
            ),
            (
                "PUT",
                "/vault/api/ciphers/123e4567-e89b-42d3-a456-426614174000/restore",
                true,
            ),
        ] {
            assert_eq!(
                validate_vault_request(&vault_req(method, path)).unwrap(),
                write
            );
        }
        for (method, path) in [
            ("GET", "/vault/api/sync?excludeDomains=false"),
            ("POST", "/vault/api/ciphers/import"),
            (
                "DELETE",
                "/vault/api/ciphers/123e4567-e89b-42d3-a456-426614174000",
            ),
            (
                "PUT",
                "/vault/api/ciphers/123e4567-e89b-42d3-a456-426614174000/attachment",
            ),
            (
                "PUT",
                "/vault/api/ciphers/123e4567-e89b-42d3-a456-426614174000%2fdelete",
            ),
            ("PUT", "/vault/api/ciphers/../sync"),
            ("GET", "https://evil.test/vault/api/sync"),
            ("GET", "/vault/../api/account/session"),
            ("GET", "/vault/api/sync#fragment"),
            ("GET", "/vault/api/sync/"),
            ("GET", "/vault//api/sync"),
            ("GET", "/vault/api/sync\\.."),
        ] {
            assert!(
                validate_vault_request(&vault_req(method, path)).is_err(),
                "{method} {path}"
            );
        }
        for path in [
            "/api/../vault/api/sync",
            "/api/%2e%2e/vault/api/sync",
            "/api/\\..\\vault/api/sync",
            "/api//vault",
        ] {
            assert!(validate_api_path(path).is_err(), "{path}");
        }
        assert!(validate_api_path("/api/mail/search?q=https%3A%2F%2Ffixture.test%2Fa").is_ok());
        let mut oversized = vault_req("POST", "/vault/api/folders");
        oversized.body = Some("x".repeat(VAULT_REQUEST_MAX + 1));
        assert!(validate_vault_request(&oversized).is_err());
        let mut auth = vault_req("GET", "/vault/api/sync");
        auth.headers.clear();
        assert!(validate_vault_request(&auth).is_err());
        auth.headers
            .insert("Authorization".into(), "Basic YQ==".into());
        assert!(validate_vault_request(&auth).is_err());
        let mut auth = vault_req("POST", "/vault/identity/connect/token");
        auth.headers
            .insert("Authorization".into(), "Bearer synthetic".into());
        assert!(validate_vault_request(&auth).is_err());
        assert!(
            VaultBridgeConfig {
                enabled: true,
                origin: Some("https://fixture.test/vault".into())
            }
            .permits_write("https://fixture.test")
        );
        for c in [
            VaultBridgeConfig {
                enabled: false,
                origin: Some("https://fixture.test/vault".into()),
            },
            VaultBridgeConfig {
                enabled: true,
                origin: Some("https://other.test/vault".into()),
            },
            VaultBridgeConfig {
                enabled: true,
                origin: None,
            },
        ] {
            assert!(!c.permits_write("https://fixture.test"));
        }
        assert!(vault_account_secret_request(&vault_req(
            "POST",
            VAULT_UNLOCK_PATH
        )));
        assert!(vault_account_secret_request(&vault_req(
            "POST",
            VAULT_PIN_PATH
        )));
        assert!(!vault_account_secret_request(&vault_req(
            "GET",
            VAULT_PIN_PATH
        )));
        assert!(!vault_account_secret_request(&vault_req(
            "POST",
            "/api/account/integrations/vaultwarden/pin?extra=1"
        )));
        assert!(!vault_account_secret_request(&vault_req(
            "GET",
            VAULT_UNLOCK_PATH
        )));
        assert!(!vault_account_secret_request(&vault_req(
            "PUT",
            "/api/account/integrations/vaultwarden?extra=1"
        )));
    }

    #[test]
    fn vault_icons_use_only_the_batch_path_allowlist() {
        for path in [
            "/vault/icons/immersivetranslate.com/icon.png",
            "/vault/icons/www.jiufanglogistics.cn/icon.png",
        ] {
            assert!(vault_icon_path(path));
            for method in ["GET", "POST", "PUT", "DELETE"] {
                assert!(validate_vault_request(&vault_req(method, path)).is_err());
            }
        }
        for path in [
            "/vault/icons/127.0.0.1/icon.png",
            "/vault/icons/localhost/icon.png",
            "/vault/icons/../icon.png",
            "/vault/icons/example.test:443/icon.png",
            "/vault/icons/example.test/icon.png?x=1",
            "/vault/icons/name@example.test/icon.png",
            "/vault/icons/example.test%2f../icon.png",
            "/vault/icons/example.test/icon.png#x",
            "/vault/icons/example.test/icon.png/extra",
            "/vault/icons/-example.test/icon.png",
        ] {
            assert!(!vault_icon_path(path), "{path}");
        }
    }

    #[tokio::test]
    async fn vault_icon_transport_only_returns_bounded_images_without_cookies_or_redirects() {
        use std::sync::Arc;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let client = Arc::new(DesktopHttpClient::new().unwrap());
        client.restore_session_cookie(&origin, "getrich_session_fixture=not-vault");
        let image: &[u8] = &[137, 80, 78, 71, 13, 10, 26, 10];
        for (status, mime, extra, bytes, expected) in [
            ("200 OK", "image/png", "", image, 1),
            ("404 Not Found", "text/html", "", &b"not found"[..], 0),
            ("200 OK", "text/html", "", &b"<html>"[..], -1),
            (
                "307 Temporary Redirect",
                "image/png",
                "Location: https://example.invalid/unapproved\r\n",
                &b""[..],
                -1,
            ),
            (
                "200 OK",
                "image/png",
                "Content-Length: 1048577\r\n",
                &b""[..],
                -1,
            ),
        ] {
            let request = {
                let c = Arc::clone(&client);
                let origin = origin.clone();
                let generation = c.vault_generation(&origin).unwrap();
                tokio::spawn(async move {
                    c.send_vault_request(
                        &origin,
                        vault_req("GET", "/vault/icons/example.test/icon.png"),
                        generation,
                    )
                    .await
                })
            };
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(stream);
            let mut request_line = String::new();
            socket.read_line(&mut request_line).await.unwrap();
            assert_eq!(
                request_line,
                "GET /vault/icons/example.test/icon.png HTTP/1.1\r\n"
            );
            loop {
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                if line == "\r\n" {
                    break;
                }
                let lower = line.to_ascii_lowercase();
                assert!(
                    !lower.starts_with("cookie:")
                        && !lower.starts_with("authorization:")
                        && !lower.starts_with("referer:")
                );
            }
            let length_header = if extra.contains("Content-Length") {
                String::new()
            } else {
                format!("Content-Length: {}\r\n", bytes.len())
            };
            socket.get_mut().write_all(format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\n{length_header}{extra}Connection: close\r\n\r\n").as_bytes()).await.unwrap();
            socket.get_mut().write_all(bytes).await.unwrap();
            drop(socket);
            let response = tokio::time::timeout(Duration::from_secs(3), request)
                .await
                .unwrap()
                .unwrap();
            if expected < 0 {
                assert!(response.is_err(), "{status} {mime}");
            } else {
                let response = response.unwrap();
                assert!(response.body.is_empty());
                if expected == 0 {
                    assert_eq!(response.status, 404);
                    assert!(response.body_base64.is_none());
                } else {
                    assert_eq!(response.status, 200);
                    assert_eq!(BASE64.decode(response.body_base64.unwrap()).unwrap(), image);
                }
            }
        }
    }

    #[tokio::test]
    async fn vault_icon_batch_checks_session_and_config_once() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let client = DesktopHttpClient::new().unwrap();
        client.restore_session_cookie(&origin, "getrich_session_fixture=test");
        let first = "/vault/icons/first.example.test/icon.png";
        let second = "/vault/icons/second.example.test/icon.png";
        let session = VaultIconSession {
            origin: origin.clone(),
            owner_email: "owner@example.test".into(),
            generation: client.vault_generation(&origin).unwrap(),
        };
        assert!(
            client
                .execute_vault_icons(&session, vec![first.into(); VAULT_ICON_BATCH_MAX + 1])
                .await
                .is_err()
        );
        assert!(
            client
                .execute_vault_icons(&session, vec!["/vault/api/sync".into()])
                .await
                .is_err()
        );
        assert!(
            client
                .execute_vault_checked(&origin, "owner@example.test", vault_req("GET", first))
                .await
                .is_err()
        );

        let fixture = async {
            let mut seen = Vec::new();
            for index in 0..4 {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                let path = line.split_whitespace().nth(1).unwrap().to_owned();
                let mut cookie = false;
                loop {
                    line.clear();
                    socket.read_line(&mut line).await.unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                    cookie |= line.to_ascii_lowercase().starts_with("cookie:");
                }
                let (mime, body) = match index {
                    0 => {
                        assert_eq!(path, SESSION_PATH);
                        assert!(cookie);
                        (
                            "application/json",
                            r#"{"email":"owner@example.test"}"#.into(),
                        )
                    }
                    1 => {
                        assert_eq!(path, VAULT_CONFIG_PATH);
                        assert!(cookie);
                        (
                            "application/json",
                            format!(r#"{{"enabled":true,"origin":"{origin}/vault"}}"#),
                        )
                    }
                    _ => {
                        assert!(!cookie);
                        assert!(path == first || path == second);
                        ("image/png", path.clone())
                    }
                };
                seen.push(path);
                socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
            seen
        };
        let (seen, responses) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(
                fixture,
                client.execute_vault_icons(&session, vec![first.into(), second.into()])
            )
        })
        .await
        .unwrap();
        assert_ne!(seen[2], seen[3]);
        for (response, path) in responses.unwrap().into_iter().zip([first, second]) {
            let encoded = response.unwrap().body_base64.unwrap();
            assert_eq!(BASE64.decode(encoded).unwrap(), path.as_bytes());
        }
        // Session changed between claiming the ticket and polling the HTTP future.
        client.restore_session_cookie(&origin, "getrich_session_fixture=next");
        tokio::select! {
            result = client.execute_vault_icons(&session, vec![first.into()]) => {
                assert!(result.unwrap_err().to_string().contains("已切换登录会话"));
            }
            _ = listener.accept() => panic!("old ticket reached HTTP after login change"),
        }
    }

    #[tokio::test]
    async fn vault_native_transport_never_leaks_cookies_redirects_or_retired_results() {
        use std::sync::Arc;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let client = Arc::new(DesktopHttpClient::new().unwrap());
        client.restore_session_cookie(
            &origin,
            "getrich_session_fixture=not-vault; getrich_desktop_device_fixture=not-vault-either",
        );
        for (status, extra, body, retire) in [
            (
                "200 OK",
                "Set-Cookie: leaked=bad\r\nX-Untrusted: hidden\r\nContent-Length: 2\r\n",
                "{}",
                false,
            ),
            (
                "307 Temporary Redirect",
                "Location: http://example.invalid/unapproved\r\nContent-Length: 0\r\n",
                "",
                false,
            ),
            ("200 OK", "Content-Length: 33554433\r\n", "", false),
            ("200 OK", "Content-Length: 2\r\n", "{}", true),
        ] {
            let mut req = vault_req("GET", "/vault/api/sync");
            req.headers.extend(HashMap::from([
                ("Cookie".into(), "should-not-arrive=true".into()),
                ("Origin".into(), "https://other.test".into()),
                ("Referer".into(), "https://other.test".into()),
                ("X-Secret".into(), "synthetic-secret".into()),
            ]));
            let generation = client.vault_generation(&origin).unwrap();
            let c = Arc::clone(&client);
            let o = origin.clone();
            let request =
                tokio::spawn(async move { c.send_vault_request(&o, req, generation).await });
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("GET /vault/api/sync "));
            let mut auth = false;
            loop {
                line.clear();
                socket.read_line(&mut line).await.unwrap();
                if line.trim().is_empty() {
                    break;
                }
                let lower = line.to_ascii_lowercase();
                auth |= lower.starts_with("authorization: bearer synthetic");
                assert!(
                    !lower.starts_with("cookie:")
                        && !lower.starts_with("origin:")
                        && !lower.starts_with("referer:")
                        && !lower.starts_with("x-secret:")
                );
            }
            assert!(auth);
            // Retire only after actual request reached the fixture, before result returns.
            if retire {
                client.clear_session_cookies();
            }
            socket.get_mut().write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nConnection: close\r\n{extra}\r\n{body}").as_bytes()).await.unwrap();
            drop(socket);
            let result = request.await.unwrap();
            if status == "200 OK" && body == "{}" && !retire {
                let result = result.unwrap();
                assert_eq!(result.body, "{}");
                assert_eq!(result.headers.len(), 1);
                assert!(
                    !client
                        .current_session_cookie(&origin)
                        .unwrap()
                        .contains("leaked")
                );
            } else {
                assert!(result.is_err());
            }
        }
        assert!(client.vault_generation(&origin).is_err());
    }

    #[tokio::test]
    async fn vault_dispatch_checks_current_identity_and_config_before_mutation() {
        use std::sync::Arc;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        for (owner_ok, role_ok, enabled, same_mount, write, expected_ok) in [
            (false, true, true, true, true, false),
            (true, false, true, true, true, false),
            (true, true, false, true, true, false),
            (true, true, true, false, true, false),
            (true, true, true, true, true, true),
            (true, true, false, true, false, true),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let client = Arc::new(DesktopHttpClient::new().unwrap());
            client.restore_session_cookie(&origin, "getrich_session_fixture=owner-secret");
            let request = if write {
                vault_req("POST", "/vault/api/folders")
            } else {
                vault_req("GET", "/vault/api/sync")
            };
            // Public command rejects plain HTTP regardless of active account.
            assert!(
                client
                    .execute_vault(&origin, "owner@example.test", request.clone())
                    .await
                    .is_err()
            );
            let c = client.clone();
            let o = origin.clone();
            let call = tokio::spawn(async move {
                c.execute_vault_checked(&o, "owner@example.test", request)
                    .await
            });
            let mut expected = vec![(
                SESSION_PATH,
                200,
                format!(
                    r#"{{"email":"{}"}}"#,
                    if owner_ok {
                        "owner@example.test"
                    } else {
                        "other@example.test"
                    }
                ),
            )];
            if owner_ok {
                let config_origin = if same_mount {
                    format!("{origin}/vault")
                } else {
                    "https://unapproved.invalid/vault".into()
                };
                expected.push((
                    VAULT_CONFIG_PATH,
                    if role_ok { 200 } else { 403 },
                    format!(r#"{{"enabled":{enabled},"origin":"{config_origin}"}}"#),
                ));
            }
            if expected_ok {
                expected.push((
                    if write {
                        "/vault/api/folders"
                    } else {
                        "/vault/api/sync"
                    },
                    200,
                    "{}".into(),
                ));
            }
            for (path, status, body) in expected {
                let (socket, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
                let mut socket = BufReader::new(socket);
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                assert_eq!(line.split_whitespace().nth(1), Some(path));
                let mut cookie = false;
                let mut bearer = false;
                loop {
                    line.clear();
                    socket.read_line(&mut line).await.unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                    let line = line.to_ascii_lowercase();
                    cookie |= line.starts_with("cookie:")
                        && line.contains("getrich_session_fixture=owner-secret");
                    bearer |= line.starts_with("authorization: bearer synthetic");
                }
                assert_eq!(cookie, !path.starts_with("/vault/"));
                assert_eq!(bearer, path.starts_with("/vault/"));
                socket.get_mut().write_all(format!("HTTP/1.1 {status} Fixture\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(3), call)
                    .await
                    .unwrap()
                    .unwrap()
                    .is_ok(),
                expected_ok
            );
        }
    }

    #[tokio::test]
    async fn vault_unlock_header_is_exact_scoped_and_secret_response_cannot_set_cookie() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        let client = DesktopHttpClient::new().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        client.restore_session_cookie(&origin, "getrich_session_fixture=owner-secret");
        let fixture = tokio::spawn(async move {
            for (expected, secret) in [(true, true), (true, true), (false, false), (false, false)] {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                let mut allowed = false;
                let mut cookie = false;
                loop {
                    line.clear();
                    socket.read_line(&mut line).await.unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    allowed |= lower.starts_with("x-getrich-vault-unlock: 1");
                    cookie |= lower.contains("getrich_session_fixture=owner-secret");
                }
                assert_eq!(allowed, expected);
                assert!(cookie);
                let cookie = if secret {
                    "Set-Cookie: getrich_session_fixture=corrupt\r\n"
                } else {
                    ""
                };
                socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n{cookie}\r\n{{}}").as_bytes()).await.unwrap();
            }
        });
        for (method, path) in [
            ("PUT", VAULT_CONFIG_PATH),
            ("POST", VAULT_UNLOCK_PATH),
            ("GET", VAULT_CONFIG_PATH),
            ("POST", "/api/account/integrations/other"),
        ] {
            let mut req = vault_req(method, path);
            req.headers
                .insert("x-getrich-vault-unlock".into(), "1".into());
            let generation = client.vault_generation(&origin).unwrap();
            let response = client.send_api(&origin, &req, generation).await.unwrap();
            assert_eq!(response.status, 200);
            assert_eq!(
                client.current_session_cookie(&origin).as_deref(),
                Some("getrich_session_fixture=owner-secret")
            );
        }
        fixture.await.unwrap();
    }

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
    async fn mail_staging_upload_is_raw_scoped_and_bounded() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(stream);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("POST /api/mail/drafts/attachments?fixture=1 "));
            loop {
                line.clear();
                socket.read_line(&mut line).await.unwrap();
                if line.trim().is_empty() {
                    break;
                }
            }
            let mut bytes = vec![0u8; 10_000_000];
            socket.read_exact(&mut bytes).await.unwrap();
            assert!(bytes.iter().all(|byte| *byte == 0xAB));
            let body = r#"{"id":"fixture"}"#;
            socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
        });
        let client = DesktopHttpClient::new().unwrap();
        let origin = format!("http://{addr}");
        assert!(
            client
                .execute_api_upload_binary(
                    &origin,
                    "POST",
                    "/api/account/login",
                    "application/octet-stream",
                    vec![]
                )
                .await
                .is_err()
        );
        assert!(
            client
                .execute_api_upload_binary(
                    &origin,
                    "POST",
                    "/api/mail/drafts/attachments",
                    "application/octet-stream",
                    vec![0; 18_000_001]
                )
                .await
                .is_err()
        );
        let upload = client.begin_mail_attachment_upload(&origin).unwrap();
        let progress = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observations = progress.clone();
        let result = client
            .execute_registered_mail_attachment_upload(
                upload,
                &origin,
                "POST",
                "/api/mail/drafts/attachments?fixture=1",
                "application/octet-stream",
                vec![0xAB; 10_000_000],
                move |loaded, total| observations.lock().unwrap().push((loaded, total)),
            )
            .await
            .unwrap();
        assert_eq!(result.status, 200);
        assert_eq!(result.body, r#"{"id":"fixture"}"#);
        server.await.unwrap();
        let progress = progress.lock().unwrap();
        assert!(progress.len() > 2);
        assert_eq!(progress.last(), Some(&(10_000_000, 10_000_000)));
        assert!(
            progress
                .windows(2)
                .all(|p| p[0].0 < p[1].0 && p[0].1 == p[1].1)
        );
    }

    #[tokio::test]
    async fn registered_upload_cancellation_stops_actual_http_body_and_fences_sessions() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let client = std::sync::Arc::new(DesktopHttpClient::new().unwrap());
        let cancelled = client.begin_mail_attachment_upload(&origin).unwrap();
        client.cancel_mail_attachment_upload(cancelled);
        assert!(
            client
                .execute_registered_mail_attachment_upload(
                    cancelled,
                    &origin,
                    "POST",
                    "/api/mail/drafts/attachments",
                    "application/octet-stream",
                    vec![1],
                    |_, _| {}
                )
                .await
                .is_err()
        );
        let old_session = client.begin_mail_attachment_upload(&origin).unwrap();
        client.clear_session_cookies();
        assert!(
            client
                .execute_registered_mail_attachment_upload(
                    old_session,
                    &origin,
                    "POST",
                    "/api/mail/drafts/attachments",
                    "application/octet-stream",
                    vec![1],
                    |_, _| {}
                )
                .await
                .is_err()
        );

        let (first_bytes, observed) = tokio::sync::oneshot::channel();
        let (read_rest, resume) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(stream);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("POST /api/mail/drafts/attachments "));
            loop {
                line.clear();
                socket.read_line(&mut line).await.unwrap();
                if line.trim().is_empty() {
                    break;
                }
            }
            let mut first = [0; 64];
            socket.read_exact(&mut first).await.unwrap();
            first_bytes.send(()).unwrap();
            resume.await.unwrap();
            let mut rest = Vec::new();
            // Dropping the reqwest future may yield EOF or connection reset.
            let _ = socket.read_to_end(&mut rest).await;
            first.len() + rest.len()
        });
        let id = client.begin_mail_attachment_upload(&origin).unwrap();
        let worker = client.clone();
        let run = tokio::spawn(async move {
            worker
                .execute_registered_mail_attachment_upload(
                    id,
                    &origin,
                    "POST",
                    "/api/mail/drafts/attachments",
                    "application/octet-stream",
                    vec![5; 18_000_000],
                    |_, _| {},
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), observed)
            .await
            .unwrap()
            .unwrap();
        client.cancel_mail_attachment_upload(id);
        let result = tokio::time::timeout(Duration::from_secs(2), run)
            .await
            .unwrap()
            .unwrap();
        assert!(result.unwrap_err().to_string().contains("上传已取消"));
        read_rest.send(()).unwrap();
        let received = tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap();
        assert!(
            received < 18_000_000,
            "cancelled transport must not finish sending all bytes"
        );
        assert!(client.attachment_uploads.lock().unwrap().is_empty());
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
    async fn vaultwarden_session_opt_in_header_is_forwarded_only_for_account_session() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for expected in [true, false] {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(stream);
                let mut header = false;
                loop {
                    let mut line = String::new();
                    socket.read_line(&mut line).await.unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':')
                        && name.eq_ignore_ascii_case("x-getrich-vaultwarden")
                        && value.trim() == "1"
                    {
                        header = true;
                    }
                }
                assert_eq!(header, expected);
                let body = r#"{"email":"fixture@example.test","isSuperAdmin":true}"#;
                socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        let client = DesktopHttpClient::new().unwrap();
        for path in [SESSION_PATH, "/api/account/mail-preferences"] {
            let response = client
                .execute_api(
                    &format!("http://{addr}"),
                    DesktopHttpRequest {
                        method: "GET".into(),
                        path: path.into(),
                        headers: HashMap::from([("x-getrich-vaultwarden".into(), "1".into())]),
                        body: None,
                    },
                )
                .await
                .unwrap();
            assert_eq!(response.status, 200);
        }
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

    #[tokio::test]
    async fn chat_binary_upload_only_uses_the_named_post_endpoint() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let path = "/api/account/chat/attachments/upload?filename=sample.txt";
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(stream);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            assert!(line.starts_with(&format!("POST {path} ")));
            loop {
                line.clear();
                assert_ne!(socket.read_line(&mut line).await.unwrap(), 0);
                if line.trim().is_empty() {
                    break;
                }
            }
            let mut buf = [0; 3];
            socket.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"abc");
            socket.get_mut().write_all(b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await.unwrap();
        });
        let client = DesktopHttpClient::new().unwrap();
        let upload = |path: &'static str, data| {
            client.execute_api_upload_binary(
                &origin,
                "POST",
                path,
                "application/octet-stream",
                data,
            )
        };
        assert!(
            upload("/api/account/chat/attachments/download", vec![1])
                .await
                .is_err()
        );
        assert!(upload(path, vec![0; 10 * 1024 * 1024 + 1]).await.is_err());
        assert_eq!(upload(path, b"abc".to_vec()).await.unwrap().status, 201);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn webdav_binary_ipc_supports_only_the_explicit_file_routes() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(stream);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("POST /api/account/webdav/files/upload?filename=sample.bin "));
            loop {
                line.clear();
                socket.read_line(&mut line).await.unwrap();
                if line.trim().is_empty() {
                    break;
                }
            }
            let mut buf = [0; 3];
            socket.read_exact(&mut buf).await.unwrap();
            assert_eq!(buf, [0xff, 0, 1]);
            socket.get_mut().write_all(b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await.unwrap();
        });
        let client = DesktopHttpClient::new().unwrap();
        let response = client
            .execute_api_upload_binary(
                &origin,
                "POST",
                "/api/account/webdav/files/upload?filename=sample.bin",
                "application/octet-stream",
                vec![0xff, 0, 1],
            )
            .await
            .unwrap();
        assert_eq!(response.status, 201);
        assert!(
            client
                .execute_api_upload_binary(
                    &origin,
                    "POST",
                    "/api/account/webdav/files/delete",
                    "application/octet-stream",
                    vec![0],
                )
                .await
                .is_err()
        );
        assert!(
            client
                .execute_api_upload_binary(
                    &origin,
                    "PUT",
                    "/api/account/webdav/files/upload",
                    "application/octet-stream",
                    vec![0],
                )
                .await
                .is_err()
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn binary_frame_ipc_delivers_raw_bytes_without_base64() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload: Vec<u8> = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF];
        let payload_clone = payload.clone();

        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf).await;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nX-GetRich-Mail-Variant: original-fallback\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload_clone.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            socket.write_all(&payload_clone).await.unwrap();
        });

        let client = DesktopHttpClient::new().unwrap();
        let frame = client
            .execute_api_binary_frame(
                &format!("http://{addr}"),
                DesktopHttpRequest {
                    method: "GET".to_string(),
                    path: "/api/mail/attachment".to_string(),
                    headers: HashMap::new(),
                    body: None,
                },
            )
            .await
            .unwrap();
        let meta_len = u32::from_be_bytes(frame[..4].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&frame[4..4 + meta_len]).unwrap();
        assert_eq!(meta["status"], 200);
        assert_eq!(
            meta["headers"]["x-getrich-mail-variant"],
            "original-fallback"
        );
        assert_eq!(&frame[4 + meta_len..], payload.as_slice());
    }
}
