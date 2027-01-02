use crate::config::AppConfig;
use axum::http::HeaderMap;
use getrich_core::crypto::{is_valid_verifier, verify_scrypt_password};
use getrich_db::desktop_sessions::DesktopSessionStore;
use getrich_db::web_sessions::WebSessionStore;
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::{Mutex, RwLock};

pub const PUSH_COOKIE_NAME: &str = "getrich_push_device";
pub const DESKTOP_SESSION_COOKIE_PREFIX: &str = "getrich_desktop_device_";
const DESKTOP_COOKIE_TTL_SECS: i64 = 90 * 24 * 60 * 60;
pub const SESSION_TTL_SECS: i64 = 8 * 60 * 60;
const ATTEMPT_WINDOW_MS: i64 = 60_000;
const ATTEMPT_LIMIT: usize = 8;
const MAX_SESSIONS: usize = 64;

// The blocking KDF continues even when the HTTP caller disconnects.
struct ScryptPermit(Arc<AtomicUsize>);
impl Drop for ScryptPermit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone)]
pub struct SessionEntry {
    pub email: String,
    pub expiry_ms: i64,
    device_digest: Option<String>,
}

pub struct AccountSessionStore {
    verifier: Option<String>,
    super_admin_email: Option<String>,
    administrator_only: bool,
    session_cookie_name: String,
    sessions: RwLock<HashMap<String, SessionEntry>>,
    session_order: RwLock<VecDeque<String>>,
    attempts: RwLock<Vec<i64>>,
    in_flight_scrypt: Arc<AtomicUsize>,
    desktop: Option<DesktopSessionStore>,
    web: Option<WebSessionStore>,
    desktop_gate: Mutex<()>,
    // Short single-instance serialization boundary for OAuth credential commits
    // and anything that removes or replaces a session (including capacity eviction).
    session_mutation_gate: Mutex<()>,
}

impl AccountSessionStore {
    pub fn new(
        verifier: Option<String>,
        super_admin_email: Option<String>,
        administrator_only: bool,
        public_port: u16,
    ) -> Self {
        let valid_verifier = verifier.filter(|v| is_valid_verifier(v));
        let admin = super_admin_email
            .map(|e| e.trim().to_lowercase())
            .filter(|e| !e.is_empty());
        Self {
            verifier: valid_verifier,
            super_admin_email: admin,
            administrator_only,
            // Browsers share cookies across ports on the same hostname.
            session_cookie_name: format!("getrich_session_{public_port}"),
            sessions: RwLock::new(HashMap::new()),
            session_order: RwLock::new(VecDeque::new()),
            attempts: RwLock::new(Vec::new()),
            in_flight_scrypt: Arc::new(AtomicUsize::new(0)),
            desktop: None,
            web: None,
            desktop_gate: Mutex::new(()),
            session_mutation_gate: Mutex::new(()),
        }
    }

    pub fn with_account_database(mut self, pool: Option<PgPool>, public_origin: &str) -> Self {
        let scope = format!(
            "{}:{}:{public_origin}",
            self.session_cookie_name, self.administrator_only
        );
        self.web = pool.clone().map(|p| WebSessionStore::new(p, scope));
        self.with_desktop_sessions(pool)
    }

    pub fn with_desktop_sessions(mut self, pool: Option<PgPool>) -> Self {
        self.desktop = pool.map(DesktopSessionStore::new);
        self
    }

    fn web_digest(&self, token: &str) -> Option<String> {
        let verifier = self.verifier.as_deref()?;
        let store = self.web.as_ref()?;
        if token.len() != 64 {
            return None;
        }
        let token: [u8; 32] = hex::decode(token).ok()?.try_into().ok()?;
        // Tie persisted sessions to the current credentials and public login scope.
        let mut mac = Hmac::<Sha256>::new_from_slice(verifier.as_bytes()).ok()?;
        mac.update(b"getrich-web-session-v1\0");
        mac.update(store.scope().as_bytes());
        mac.update(b"\0");
        mac.update(&token);
        Some(hex::encode(mac.finalize().into_bytes()))
    }

    fn desktop_cookie_name(&self) -> String {
        self.session_cookie_name
            .replace("getrich_session_", DESKTOP_SESSION_COOKIE_PREFIX)
    }

    pub fn desktop_cookie_header(&self, token: &str) -> String {
        let max_age = if token.is_empty() {
            0
        } else {
            DESKTOP_COOKIE_TTL_SECS
        };
        format!(
            "{}={token}; Path=/api/account; Max-Age={max_age}; HttpOnly; Secure; SameSite=Strict",
            self.desktop_cookie_name()
        )
    }

    pub fn read_desktop_cookie(&self, headers: &HeaderMap) -> Option<String> {
        read_cookie(headers, &self.desktop_cookie_name())
    }

    fn device_digest(&self, token: &str) -> Option<String> {
        let verifier = self.verifier.as_ref()?;
        if token.len() != 64 {
            return None;
        }
        let token: [u8; 32] = hex::decode(token).ok()?.try_into().ok()?;
        // Password rotation invalidates all previously issued device grants.
        let mut digest = Sha256::new();
        digest.update(b"getrich-desktop-device-v1\0");
        digest.update(verifier.as_bytes());
        digest.update(token);
        Some(hex::encode(digest.finalize()))
    }

    pub async fn enroll_desktop(
        &self,
        email: &str,
        access: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        let Some(store) = &self.desktop else {
            return Ok(None);
        };
        let _gate = self.desktop_gate.lock().await;
        let token = random_session_token();
        let digest = self
            .device_digest(&token)
            .expect("authenticated account verifier");
        store.register(&digest, email).await?;
        if let Some(entry) = self.sessions.write().await.get_mut(access) {
            entry.device_digest = Some(digest);
            return Ok(Some(token));
        }
        store.revoke(&digest).await?;
        Ok(None)
    }

    pub async fn refresh_desktop(
        &self,
        token: &str,
        old_access: Option<&str>,
    ) -> Result<Option<(String, SessionEntry)>, sqlx::Error> {
        let (Some(store), Some(digest)) = (&self.desktop, self.device_digest(token)) else {
            return Ok(None);
        };
        let _gate = self.desktop_gate.lock().await;
        let Some(email) = store.renew(&digest).await? else {
            return Ok(None);
        };
        if self.administrator_only && !self.is_super_admin(&email) {
            return Ok(None);
        }
        let _session_gate = self.session_mutation_gate.lock().await;
        if let Some(token) = old_access {
            self.delete_session_locked(token).await?;
        }
        Ok(Some(self.issue_memory_session(&email, Some(digest)).await))
    }

    pub async fn revoke_desktop(&self, token: &str) -> Result<(), sqlx::Error> {
        if let (Some(store), Some(digest)) = (&self.desktop, self.device_digest(token)) {
            let _gate = self.desktop_gate.lock().await;
            let _session_gate = self.session_mutation_gate.lock().await;
            store.revoke(&digest).await?;
            self.sessions
                .write()
                .await
                .retain(|_, entry| entry.device_digest.as_deref() != Some(&digest));
        }
        Ok(())
    }

    pub fn is_configured(&self) -> bool {
        self.verifier.is_some()
    }

    /// Background work outlives the browser session, but not the account's access.
    pub(crate) fn allows_account(&self, email: &str) -> bool {
        self.is_configured() && (!self.administrator_only || self.is_super_admin(email))
    }

    pub fn super_admin_email(&self) -> Option<&str> {
        self.super_admin_email.as_deref()
    }

    pub fn is_super_admin(&self, email: &str) -> bool {
        self.super_admin_email
            .as_deref()
            .is_some_and(|admin| admin == email)
    }

    pub fn cookie_header(&self, token: &str, max_age: i64) -> String {
        let path = if self.administrator_only {
            "/api"
        } else {
            "/api/account"
        };
        format!(
            "{}={token}; Path={path}; Max-Age={max_age}; HttpOnly; Secure; SameSite=Strict",
            self.session_cookie_name
        )
    }

    pub fn read_session_cookie(&self, headers: &HeaderMap) -> Option<String> {
        read_cookie(headers, &self.session_cookie_name)
    }

    pub fn push_cookie_header(&self, device_id: &str, max_age: i64) -> String {
        format!(
            "{PUSH_COOKIE_NAME}={device_id}; Path=/api/account; Max-Age={max_age}; HttpOnly; Secure; SameSite=Strict"
        )
    }

    pub async fn get_session(&self, token: &str) -> Option<SessionEntry> {
        // Optional auth paths treat an unavailable session service as unauthenticated.
        self.lookup_session(token).await.ok().flatten()
    }

    pub async fn lookup_session(&self, token: &str) -> Result<Option<SessionEntry>, sqlx::Error> {
        if let Some(session) = self.get_memory_session(token).await {
            return Ok(Some(session));
        }
        let (Some(store), Some(digest)) = (&self.web, self.web_digest(token)) else {
            return Ok(None);
        };
        Ok(store.read(&digest).await?.and_then(|(email, expires_at)| {
            (!self.administrator_only || self.is_super_admin(&email)).then(|| SessionEntry {
                email,
                expiry_ms: expires_at.timestamp_millis(),
                device_digest: None,
            })
        }))
    }

    async fn get_memory_session(&self, token: &str) -> Option<SessionEntry> {
        let now = chrono::Utc::now().timestamp_millis();
        let sessions = self.sessions.read().await;
        sessions
            .get(token)
            .filter(|entry| entry.expiry_ms > now)
            .cloned()
    }

    pub async fn is_admin_session(&self, token: &str) -> bool {
        if let Some(entry) = self.get_session(token).await {
            self.is_super_admin(&entry.email)
        } else {
            false
        }
    }

    /// Hold through the final database CAS, never provider I/O or password verification.
    pub(crate) async fn lock_session_mutations(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.session_mutation_gate.lock().await
    }

    pub async fn delete_session(&self, token: &str) -> Result<(), sqlx::Error> {
        let _gate = self.session_mutation_gate.lock().await;
        self.delete_session_locked(token).await
    }

    async fn delete_session_locked(&self, token: &str) -> Result<(), sqlx::Error> {
        if self.sessions.write().await.remove(token).is_none()
            && let (Some(store), Some(digest)) = (&self.web, self.web_digest(token))
        {
            store.revoke(&digest).await?;
        }
        Ok(())
    }

    /// Re-authenticate an existing session without minting or replacing any session.
    pub(crate) async fn verify_password(
        &self,
        email: &str,
        password: &str,
    ) -> Result<(), AuthFailure> {
        let Some(ref verifier) = self.verifier else {
            return Err(AuthFailure::Unavailable);
        };
        let now = chrono::Utc::now().timestamp_millis();

        {
            let mut attempts = self.attempts.write().await;
            attempts.retain(|&t| t > now - ATTEMPT_WINDOW_MS);
            if attempts.len() >= ATTEMPT_LIMIT {
                return Err(AuthFailure::RateLimited);
            }
            attempts.push(now);
        }

        let current_in_flight = self.in_flight_scrypt.fetch_add(1, Ordering::SeqCst);
        if current_in_flight >= 2 {
            self.in_flight_scrypt.fetch_sub(1, Ordering::SeqCst);
            return Err(AuthFailure::RateLimited);
        }

        let email_owned = email.to_string();
        let password_owned = zeroize::Zeroizing::new(password.to_string());
        let verifier_owned = verifier.clone();
        let permit = ScryptPermit(Arc::clone(&self.in_flight_scrypt));
        let verify_res = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            verify_scrypt_password(&email_owned, &password_owned, &verifier_owned)
        })
        .await;

        let matched = match verify_res {
            Ok(Ok(m)) => m,
            _ => false,
        };

        if !matched || !self.allows_account(email) {
            return Err(AuthFailure::InvalidCredentials);
        }

        Ok(())
    }

    pub async fn authenticate(
        &self,
        email: &str,
        password: &str,
        old_token: Option<&str>,
    ) -> Result<(String, SessionEntry), AuthFailure> {
        self.authenticate_for(email, password, old_token, false)
            .await
    }

    pub async fn authenticate_for(
        &self,
        email: &str,
        password: &str,
        old_token: Option<&str>,
        desktop_login: bool,
    ) -> Result<(String, SessionEntry), AuthFailure> {
        self.verify_password(email, password).await?;
        let _session_gate = self.session_mutation_gate.lock().await;
        if !desktop_login && let Some(store) = &self.web {
            let token = random_session_token();
            let digest = self.web_digest(&token).ok_or(AuthFailure::Unavailable)?;
            let old_digest = old_token.and_then(|old| self.web_digest(old));
            let expires_at = chrono::Utc::now() + chrono::Duration::seconds(SESSION_TTL_SECS);
            store
                .replace(
                    old_digest.as_deref(),
                    &digest,
                    email,
                    expires_at,
                    MAX_SESSIONS as i64,
                )
                .await
                .map_err(|_| AuthFailure::Unavailable)?;
            if let Some(old) = old_token {
                self.sessions.write().await.remove(old);
            }
            return Ok((
                token,
                SessionEntry {
                    email: email.to_owned(),
                    expiry_ms: expires_at.timestamp_millis(),
                    device_digest: None,
                },
            ));
        }
        if let Some(old) = old_token {
            self.delete_session_locked(old)
                .await
                .map_err(|_| AuthFailure::Unavailable)?;
        }
        Ok(self.issue_memory_session(email, None).await)
    }

    async fn issue_memory_session(
        &self,
        email: &str,
        device_digest: Option<String>,
    ) -> (String, SessionEntry) {
        let now = chrono::Utc::now().timestamp_millis();
        let token = random_session_token();
        let entry = SessionEntry {
            email: email.to_string(),
            expiry_ms: now + SESSION_TTL_SECS * 1000,
            device_digest,
        };

        let mut sessions = self.sessions.write().await;
        let mut order = self.session_order.write().await;
        sessions.retain(|_, v| v.expiry_ms > now);
        order.retain(|key| sessions.contains_key(key));
        while sessions.len() >= MAX_SESSIONS {
            if let Some(oldest) = order.pop_front() {
                sessions.remove(&oldest);
            } else {
                break;
            }
        }
        sessions.insert(token.clone(), entry.clone());
        order.push_back(token.clone());

        (token, entry)
    }
}

fn random_session_token() -> String {
    let mut bytes = [0_u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

#[derive(Debug, Clone, Copy)]
pub enum AuthFailure {
    Unavailable,
    RateLimited,
    InvalidCredentials,
}

pub fn read_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get("cookie")?.to_str().ok()?;
    for entry in raw.split(';') {
        let trimmed = entry.trim();
        if let Some(rest) = trimmed.strip_prefix(name)
            && let Some(val) = rest.strip_prefix('=')
        {
            return Some(val.to_string());
        }
    }
    None
}

pub fn resolve_allowed_origin(headers: &HeaderMap, config: &AppConfig) -> Option<String> {
    let mut hosts = headers.get_all("host").iter();
    let host = hosts.next()?.to_str().ok()?;
    if hosts.next().is_some() {
        return None;
    }
    if config.allowed_hosts.iter().any(|h| h == host) {
        // Forwarded headers never choose the security origin.
        Some(if config.uses_public_https() {
            config.public_origin.clone()
        } else {
            format!("http://{host}")
        })
    } else {
        None
    }
}

pub fn check_same_origin(headers: &HeaderMap, method: &str, allowed_origin: &str) -> bool {
    let mut origins = headers.get_all("origin").iter();
    let origin = origins.next();
    if origins.next().is_some()
        || origin.is_some_and(|value| value.to_str().ok() != Some(allowed_origin))
    {
        return false;
    }
    let mut fetch_sites = headers.get_all("sec-fetch-site").iter();
    if fetch_sites
        .next()
        .is_some_and(|value| value != "same-origin")
        || fetch_sites.next().is_some()
    {
        return false;
    }
    if method != "GET" && origin.is_none() {
        return false;
    }
    true
}

pub async fn load_dev_account_verifier() -> Option<String> {
    let content = tokio::fs::read_to_string("app/frontend/.env.demo.local")
        .await
        .ok()?;
    for line in content.lines() {
        if let Some(val) = line.strip_prefix("FACAI_DEMO_VERIFIER=") {
            let trimmed = val.trim().to_string();
            if is_valid_verifier(&trimmed) {
                return Some(trimmed);
            }
        }
    }
    None
}

pub type SharedSessionStore = Arc<AccountSessionStore>;

#[cfg(test)]
mod cookie_tests {
    use super::*;

    #[tokio::test]
    async fn credential_commit_and_logout_have_one_session_linearization_order() {
        let email = "admin@example.test";
        let store = AccountSessionStore::new(None, Some(email.into()), true, 443);
        let (token, _) = store.issue_memory_session(email, None).await;
        let guard = store.lock_session_mutations().await;
        assert!(store.is_admin_session(&token).await);

        // Poll the real deletion future once, rather than relying on a sleep.
        // It cannot revoke while a final credential commit owns the gate.
        let mut logout = Box::pin(store.delete_session(&token));
        tokio::select! {
            biased;
            _ = &mut logout => panic!("logout raced the guarded credential commit"),
            _ = std::future::ready(()) => {}
        }
        assert!(store.is_admin_session(&token).await);
        drop(guard);
        logout.await.unwrap();

        // A later callback cannot recover the revoked initiating session.
        let _guard = store.lock_session_mutations().await;
        assert!(!store.is_admin_session(&token).await);
    }

    #[tokio::test]
    async fn step_up_verifies_without_creating_or_replacing_sessions_and_shares_limit() {
        let email = "admin@example.test";
        let password = "correct-horse-battery-staple";
        let store = AccountSessionStore::new(
            Some("0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036".into()),
            Some(email.into()), true, 443);
        let (token, _) = store.authenticate(email, password, None).await.unwrap();
        assert!(store.verify_password(email, password).await.is_ok());
        assert!(matches!(
            store.verify_password(email, "incorrect").await,
            Err(AuthFailure::InvalidCredentials)
        ));
        assert_eq!(store.sessions.read().await.len(), 1);
        assert!(store.get_session(&token).await.is_some());
        let now = chrono::Utc::now().timestamp_millis();
        store.attempts.write().await.resize(ATTEMPT_LIMIT, now);
        assert!(matches!(
            store.verify_password(email, password).await,
            Err(AuthFailure::RateLimited)
        ));
        assert!(matches!(
            store.authenticate(email, password, None).await,
            Err(AuthFailure::RateLimited)
        ));
    }

    #[test]
    fn instances_on_one_hostname_do_not_share_session_cookies() {
        let primary = AccountSessionStore::new(None, None, true, 4178);
        let preview = AccountSessionStore::new(None, None, true, 14679);
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            axum::http::HeaderValue::from_static(
                "getrich_local_account=old; getrich_session_4178=primary; getrich_session_14679=preview",
            ),
        );
        assert_eq!(
            primary.read_session_cookie(&headers).as_deref(),
            Some("primary")
        );
        assert_eq!(
            preview.read_session_cookie(&headers).as_deref(),
            Some("preview")
        );
        let clear = preview.cookie_header("", 0);
        assert!(clear.starts_with("getrich_session_14679=; Path=/api; Max-Age=0"));
        assert!(clear.ends_with("HttpOnly; Secure; SameSite=Strict"));
    }
}
