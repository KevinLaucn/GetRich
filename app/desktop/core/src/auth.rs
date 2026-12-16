use crate::paths::{DesktopPaths, PathError};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use thiserror::Error;
use url::Url;

const KEYRING_SERVICE: &str = "GetRich.Desktop";

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("无效的服务端地址: {0}")]
    InvalidServerUrl(String),
    #[error("生产服务端必须使用 HTTPS（仅 localhost/127.0.0.1 允许本地 HTTP）")]
    HttpsRequired,
    #[error("系统凭据存储错误: {0}")]
    CredentialStore(String),
    #[error("文件错误: {0}")]
    Path(#[from] PathError),
    #[error("IO 错误: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerHistoryEntry {
    pub origin: String,
    pub label: String,
    pub last_connected_at: String,
    pub server_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountHistoryEntry {
    pub server_origin: String,
    pub email: String,
    pub scope: String,
    pub auto_login: bool,
    pub last_login_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthMetadataFile {
    active_server: Option<String>,
    active_account: Option<String>,
    servers: Vec<ServerHistoryEntry>,
    accounts: Vec<AccountHistoryEntry>,
}

pub trait CredentialStore: Send + Sync {
    fn set_secret(&self, key: &str, secret: &str) -> Result<(), AuthError>;
    fn get_secret(&self, key: &str) -> Result<Option<String>, AuthError>;
    fn delete_secret(&self, key: &str) -> Result<(), AuthError>;
}

/// 系统安全凭据库（Windows 上对应 Windows Credential Manager）。
#[derive(Default)]
pub struct KeyringCredentialStore;

impl CredentialStore for KeyringCredentialStore {
    fn set_secret(&self, key: &str, secret: &str) -> Result<(), AuthError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, key)
            .map_err(|e| AuthError::CredentialStore(e.to_string()))?;
        entry
            .set_password(secret)
            .map_err(|e| AuthError::CredentialStore(e.to_string()))
    }

    fn get_secret(&self, key: &str) -> Result<Option<String>, AuthError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, key)
            .map_err(|e| AuthError::CredentialStore(e.to_string()))?;
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(AuthError::CredentialStore(e.to_string())),
        }
    }

    fn delete_secret(&self, key: &str) -> Result<(), AuthError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, key)
            .map_err(|e| AuthError::CredentialStore(e.to_string()))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(AuthError::CredentialStore(e.to_string())),
        }
    }
}

#[derive(Default)]
pub struct InMemoryCredentialStore {
    inner: Mutex<HashMap<String, String>>,
}

impl CredentialStore for InMemoryCredentialStore {
    fn set_secret(&self, key: &str, secret: &str) -> Result<(), AuthError> {
        self.inner
            .lock()
            .unwrap()
            .insert(key.to_string(), secret.to_string());
        Ok(())
    }

    fn get_secret(&self, key: &str) -> Result<Option<String>, AuthError> {
        Ok(self.inner.lock().unwrap().get(key).cloned())
    }

    fn delete_secret(&self, key: &str) -> Result<(), AuthError> {
        self.inner.lock().unwrap().remove(key);
        Ok(())
    }
}

/// 规范化并校验服务器地址：未带协议时默认补全 `https://`（本机 localhost/127.0.0.1 补全 `http://`）；
/// 生产强制 HTTPS；仅 localhost / 127.0.0.1 允许 HTTP 本地调试。
pub fn normalize_server_url(raw: &str) -> Result<String, AuthError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AuthError::InvalidServerUrl("empty".to_string()));
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else if trimmed.starts_with("localhost") || trimmed.starts_with("127.0.0.1") {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    let parsed =
        Url::parse(&with_scheme).map_err(|e| AuthError::InvalidServerUrl(e.to_string()))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| AuthError::InvalidServerUrl("missing host".to_string()))?;
    let is_loopback = host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1";
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        "http" => return Err(AuthError::HttpsRequired),
        other => {
            return Err(AuthError::InvalidServerUrl(format!(
                "unsupported scheme {other}"
            )));
        }
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AuthError::InvalidServerUrl(
            "credentials in URL are not allowed".to_string(),
        ));
    }
    Ok(parsed.origin().ascii_serialization())
}

pub struct DesktopAuthManager<S: CredentialStore = KeyringCredentialStore> {
    metadata_path: PathBuf,
    store: S,
}

impl<S: CredentialStore> DesktopAuthManager<S> {
    pub fn new(paths: &DesktopPaths, store: S) -> Self {
        Self {
            metadata_path: paths.config_dir().join("servers.json"),
            store,
        }
    }

    pub fn record_server(
        &self,
        origin: &str,
        server_version: Option<&str>,
    ) -> Result<(), AuthError> {
        let normalized = normalize_server_url(origin)?;
        let mut meta = self.read_meta();
        let label = Url::parse(&normalized)
            .ok()
            .and_then(|u| u.host_str().map(ToOwned::to_owned))
            .unwrap_or_else(|| normalized.clone());
        meta.servers.retain(|s| s.origin != normalized);
        meta.servers.insert(
            0,
            ServerHistoryEntry {
                origin: normalized.clone(),
                label,
                last_connected_at: Utc::now().to_rfc3339(),
                server_version: server_version.map(ToOwned::to_owned),
            },
        );
        meta.servers.truncate(12);
        if meta.active_server.as_deref() != Some(normalized.as_str()) {
            meta.active_account = None;
        }
        meta.active_server = Some(normalized);
        self.write_meta(&meta)
    }

    pub fn record_account(
        &self,
        origin: &str,
        email: &str,
        scope: &str,
        auto_login: bool,
    ) -> Result<(), AuthError> {
        let normalized_origin = normalize_server_url(origin)?;
        let normalized_email = email.trim().to_ascii_lowercase();
        let mut meta = self.read_meta();
        meta.accounts
            .retain(|a| !(a.server_origin == normalized_origin && a.email == normalized_email));
        meta.accounts.insert(
            0,
            AccountHistoryEntry {
                server_origin: normalized_origin.clone(),
                email: normalized_email.clone(),
                scope: scope.to_string(),
                auto_login,
                last_login_at: Utc::now().to_rfc3339(),
            },
        );
        meta.accounts.truncate(16);
        meta.active_server = Some(normalized_origin);
        meta.active_account = Some(normalized_email);
        self.write_meta(&meta)
    }

    pub fn save_session_cookie(
        &self,
        origin: &str,
        email: &str,
        cookie_secret: &str,
    ) -> Result<(), AuthError> {
        let key = secret_key(origin, email);
        self.store.set_secret(&key, cookie_secret)
    }

    pub fn load_session_cookie(
        &self,
        origin: &str,
        email: &str,
    ) -> Result<Option<String>, AuthError> {
        let key = secret_key(origin, email);
        self.store.get_secret(&key)
    }

    pub fn clear_session_cookie(&self, origin: &str, email: &str) -> Result<(), AuthError> {
        let key = secret_key(origin, email);
        self.store.delete_secret(&key)
    }

    pub fn active_server(&self) -> Option<String> {
        self.read_meta().active_server
    }

    pub fn active_account(&self) -> Option<(String, String)> {
        let meta = self.read_meta();
        match (meta.active_server, meta.active_account) {
            (Some(s), Some(a)) => Some((s, a)),
            _ => None,
        }
    }

    pub fn history(&self) -> (Vec<ServerHistoryEntry>, Vec<AccountHistoryEntry>) {
        let meta = self.read_meta();
        (meta.servers, meta.accounts)
    }

    pub fn clear_active_account(&self) -> Result<(), AuthError> {
        let mut meta = self.read_meta();
        meta.active_account = None;
        self.write_meta(&meta)
    }

    fn read_meta(&self) -> AuthMetadataFile {
        let Ok(raw) = fs::read_to_string(&self.metadata_path) else {
            return AuthMetadataFile::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    fn write_meta(&self, meta: &AuthMetadataFile) -> Result<(), AuthError> {
        if let Some(parent) = self.metadata_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let body = serde_json::to_string_pretty(meta)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        fs::write(&self.metadata_path, body)?;
        Ok(())
    }
}

fn secret_key(origin: &str, email: &str) -> String {
    format!(
        "{}|{}",
        origin.trim().to_ascii_lowercase(),
        email.trim().to_ascii_lowercase()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn enforces_https_for_remote_servers_and_allows_localhost_http() {
        assert_eq!(
            normalize_server_url("chat.chnprints.com").unwrap(),
            "https://chat.chnprints.com"
        );
        assert_eq!(
            normalize_server_url("https://getrich.example.com/app").unwrap(),
            "https://getrich.example.com"
        );
        assert_eq!(
            normalize_server_url("127.0.0.1:4178").unwrap(),
            "http://127.0.0.1:4178"
        );
        assert!(matches!(
            normalize_server_url("http://192.168.1.20:8080"),
            Err(AuthError::HttpsRequired)
        ));
    }

    #[test]
    fn stores_history_in_config_and_secrets_in_credential_store_only() {
        let temp = tempdir().unwrap();
        let paths = DesktopPaths::from_install_root(temp.path());
        paths.ensure_initialized().unwrap();
        let mgr = DesktopAuthManager::new(&paths, InMemoryCredentialStore::default());
        mgr.record_server("https://app.example.com", Some("0.1.0"))
            .unwrap();
        mgr.record_account(
            "https://app.example.com",
            "owner@example.com",
            "acct_1",
            true,
        )
        .unwrap();
        mgr.save_session_cookie(
            "https://app.example.com",
            "owner@example.com",
            "getrich_session_443=secret_cookie_value",
        )
        .unwrap();

        let disk_json = fs::read_to_string(paths.config_dir().join("servers.json")).unwrap();
        assert!(!disk_json.contains("secret_cookie_value"));
        mgr.record_server("https://app.example.com", Some("0.1.1"))
            .unwrap();
        assert!(mgr.active_account().is_some());
        mgr.record_server("https://other.example.com", Some("0.1.0"))
            .unwrap();
        assert_eq!(mgr.active_account(), None);

        assert_eq!(
            mgr.load_session_cookie("https://app.example.com", "owner@example.com")
                .unwrap()
                .as_deref(),
            Some("getrich_session_443=secret_cookie_value")
        );
    }
}
