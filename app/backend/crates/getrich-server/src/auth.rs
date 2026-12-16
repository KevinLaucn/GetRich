use crate::config::AppConfig;
use axum::http::HeaderMap;
use getrich_core::crypto::{is_valid_verifier, verify_scrypt_password};
use rand::RngCore;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::RwLock;

pub const PUSH_COOKIE_NAME: &str = "getrich_push_device";
pub const SESSION_TTL_SECS: i64 = 8 * 60 * 60;
const ATTEMPT_WINDOW_MS: i64 = 60_000;
const ATTEMPT_LIMIT: usize = 8;
const MAX_SESSIONS: usize = 64;

#[derive(Debug, Clone)]
pub struct SessionEntry {
    pub email: String,
    pub expiry_ms: i64,
}

pub struct AccountSessionStore {
    verifier: Option<String>,
    super_admin_email: Option<String>,
    administrator_only: bool,
    session_cookie_name: String,
    sessions: RwLock<HashMap<String, SessionEntry>>,
    session_order: RwLock<VecDeque<String>>,
    attempts: RwLock<Vec<i64>>,
    in_flight_scrypt: AtomicUsize,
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
            in_flight_scrypt: AtomicUsize::new(0),
        }
    }

    pub fn is_configured(&self) -> bool {
        self.verifier.is_some()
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
        let now = chrono::Utc::now().timestamp_millis();
        let sessions = self.sessions.read().await;
        if let Some(entry) = sessions.get(token)
            && entry.expiry_ms > now
        {
            return Some(entry.clone());
        }
        drop(sessions);
        // Clean expired if present
        let mut sessions_w = self.sessions.write().await;
        if let Some(entry) = sessions_w.get(token)
            && entry.expiry_ms <= now
        {
            sessions_w.remove(token);
        }
        None
    }

    pub async fn is_admin_session(&self, token: &str) -> bool {
        if let Some(entry) = self.get_session(token).await {
            self.is_super_admin(&entry.email)
        } else {
            false
        }
    }

    pub async fn delete_session(&self, token: &str) {
        self.sessions.write().await.remove(token);
    }

    pub async fn authenticate(
        &self,
        email: &str,
        password: &str,
        old_token: Option<&str>,
    ) -> Result<(String, SessionEntry), AuthFailure> {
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
        let password_owned = password.to_string();
        let verifier_owned = verifier.clone();
        let verify_res = tokio::task::spawn_blocking(move || {
            verify_scrypt_password(&email_owned, &password_owned, &verifier_owned)
        })
        .await;

        self.in_flight_scrypt.fetch_sub(1, Ordering::SeqCst);

        let matched = match verify_res {
            Ok(Ok(m)) => m,
            _ => false,
        };

        if !matched || (self.administrator_only && !self.is_super_admin(email)) {
            return Err(AuthFailure::InvalidCredentials);
        }

        let mut token_bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut token_bytes);
        let token = hex::encode(token_bytes);
        let entry = SessionEntry {
            email: email.to_string(),
            expiry_ms: now + SESSION_TTL_SECS * 1000,
        };

        let mut sessions = self.sessions.write().await;
        let mut order = self.session_order.write().await;
        if let Some(old) = old_token {
            sessions.remove(old);
        }
        sessions.retain(|_, v| v.expiry_ms > now);
        while sessions.len() >= MAX_SESSIONS {
            if let Some(oldest) = order.pop_front() {
                sessions.remove(&oldest);
            } else {
                break;
            }
        }
        sessions.insert(token.clone(), entry.clone());
        order.push_back(token.clone());

        Ok((token, entry))
    }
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
