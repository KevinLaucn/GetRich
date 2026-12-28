use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use utoipa::ToSchema;
use zeroize::Zeroize;

pub const DEFAULT_WEBDAV_QUOTA_BYTES: u64 = 1024 * 1024 * 1024;
pub const MAX_WEBDAV_PATH_LEN: usize = 512;
pub const MAX_WEBDAV_SEGMENT_LEN: usize = 255;
pub const MAX_WEBDAV_DEPTH: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WebDavStorageState {
    Healthy,
    NotConfigured,
    AuthFailed,
    Unreachable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum WebDavPermission {
    Readonly,
    Readwrite,
}

impl WebDavPermission {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Readonly => "readonly",
            Self::Readwrite => "readwrite",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "readonly" => Some(Self::Readonly),
            "readwrite" => Some(Self::Readwrite),
            _ => None,
        }
    }

    pub fn can_write(self) -> bool {
        matches!(self, Self::Readwrite)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum WebDavCredentialStatus {
    Active,
    Revoked,
}

impl WebDavCredentialStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Revoked => "revoked",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "active" => Some(Self::Active),
            "revoked" => Some(Self::Revoked),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum WebDavEntryKind {
    Folder,
    File,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum WebDavActivityOutcome {
    Succeeded,
    Failed,
    Denied,
}

impl WebDavActivityOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Denied => "denied",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            "denied" => Some(Self::Denied),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavSettingsResponse {
    pub enabled: bool,
    pub available: bool,
    pub effective_enabled: bool,
    pub r2_configured: bool,
    pub storage_state: WebDavStorageState,
    pub storage_message: Option<String>,
    pub can_manage: bool,
    pub service_url: String,
    pub used_bytes: u64,
    pub quota_bytes: u64,
    pub active_credential_count: u32,
    pub last_accessed_at: Option<String>,
    pub last_error_summary: Option<String>,
    pub last_error_at: Option<String>,
    pub checked_at: Option<String>,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavSettingsUpdateRequest {
    pub enabled: bool,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavBreadcrumbDto {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavFileItemDto {
    pub name: String,
    pub path: String,
    pub kind: WebDavEntryKind,
    pub size_bytes: u64,
    pub modified_at: Option<String>,
    pub mime_type: Option<String>,
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavFileListResponse {
    pub current_path: String,
    pub breadcrumbs: Vec<WebDavBreadcrumbDto>,
    pub items: Vec<WebDavFileItemDto>,
    pub folder_count: u32,
    pub file_count: u32,
    pub used_bytes: u64,
    pub quota_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavFolderCreateRequest {
    pub parent_path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavEntryRenameRequest {
    pub path: String,
    pub kind: WebDavEntryKind,
    pub new_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavEntryMoveRequest {
    pub path: String,
    pub kind: WebDavEntryKind,
    pub target_directory: String,
    pub overwrite: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavEntryTarget {
    pub path: String,
    pub kind: WebDavEntryKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavEntryDeleteRequest {
    pub items: Vec<WebDavEntryTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavMutationResponse {
    pub affected: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavCredentialDto {
    pub id: String,
    pub app_name: String,
    pub username: String,
    pub access_url: String,
    pub root_path: String,
    pub display_path: String,
    pub permission: WebDavPermission,
    pub status: WebDavCredentialStatus,
    #[schema(minimum = 1)]
    pub generation: i32,
    pub password_available: bool,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavCredentialListResponse {
    pub items: Vec<WebDavCredentialDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavCredentialCreateRequest {
    pub app_name: String,
    pub username: Option<String>,
    pub root_path: String,
    pub permission: WebDavPermission,
    pub create_directory: Option<bool>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavCredentialRevealRequest {
    #[schema(minimum = 1)]
    pub generation: i32,
    #[schema(write_only = true, max_length = 128)]
    pub account_password: Option<String>,
}

impl Drop for WebDavCredentialRevealRequest {
    fn drop(&mut self) {
        self.account_password.zeroize();
    }
}

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavCredentialSecretResponse {
    pub credential: WebDavCredentialDto,
    pub app_password: String,
}

impl Drop for WebDavCredentialSecretResponse {
    fn drop(&mut self) {
        self.app_password.zeroize();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavActivityItemDto {
    pub id: String,
    pub app_name: String,
    pub method: String,
    pub request_path: String,
    pub occurred_at: String,
    pub status_code: u16,
    pub outcome: WebDavActivityOutcome,
    pub error_summary: Option<String>,
    pub byte_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavActivityListResponse {
    pub items: Vec<WebDavActivityItemDto>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebDavPathError {
    Empty,
    TooLong,
    TooDeep,
    TraversalOrIllegalSegment,
    DoubleOrForbiddenEncoding,
}

/// Reject raw HTTP URI paths or Destination headers that attempt single/double
/// percent-encoded path separators, NUL bytes, backslashes, or dot segments.
pub fn validate_raw_dav_uri_path(raw_uri_path: &str) -> Result<(), WebDavPathError> {
    if raw_uri_path.is_empty() {
        return Err(WebDavPathError::Empty);
    }
    if raw_uri_path.len() > MAX_WEBDAV_PATH_LEN * 3 {
        return Err(WebDavPathError::TooLong);
    }
    if raw_uri_path
        .bytes()
        .any(|b| b < 0x20 || b == 0x7f || b == b'\\')
    {
        return Err(WebDavPathError::TraversalOrIllegalSegment);
    }
    let lower = raw_uri_path.to_ascii_lowercase();
    for forbidden in [
        "%2f",
        "%5c",
        "%00",
        "%252e",
        "%252f",
        "%255c",
        "%2500",
        "%c0%af",
        "%e0%80%af",
    ] {
        if lower.contains(forbidden) {
            return Err(WebDavPathError::DoubleOrForbiddenEncoding);
        }
    }
    for seg in raw_uri_path.split('/') {
        let decoded = percent_decode_utf8(seg).ok_or(WebDavPathError::DoubleOrForbiddenEncoding)?;
        if decoded == "." || decoded == ".." {
            return Err(WebDavPathError::TraversalOrIllegalSegment);
        }
        if decoded
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\')
        {
            return Err(WebDavPathError::TraversalOrIllegalSegment);
        }
    }
    Ok(())
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = bytes.get(i + 1).copied().and_then(hex_nibble)?;
            let lo = bytes.get(i + 2).copied().and_then(hex_nibble)?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Validate a single file or folder name (no slashes, backslashes, dot segments,
/// Windows drive prefix, or control characters).
pub fn validate_webdav_entry_name(raw: &str) -> Result<String, WebDavPathError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WebDavPathError::Empty);
    }
    if trimmed.len() > MAX_WEBDAV_SEGMENT_LEN {
        return Err(WebDavPathError::TooLong);
    }
    if trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.chars().any(char::is_control)
    {
        return Err(WebDavPathError::TraversalOrIllegalSegment);
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(WebDavPathError::TraversalOrIllegalSegment);
    }
    Ok(trimmed.to_string())
}

/// Normalize a logical WebDAV path (e.g. `""` or `"/"` -> `"/"`,
/// `"/Tampermonkey/scripts.json"` -> `"/Tampermonkey/scripts.json"`,
/// `"/Tampermonkey/"` -> `"/Tampermonkey"`).
/// Rejects `.` and `..` segments outright rather than collapsing across scopes.
pub fn normalize_webdav_path(raw: &str) -> Result<String, WebDavPathError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Ok("/".to_string());
    }
    if trimmed.len() > MAX_WEBDAV_PATH_LEN {
        return Err(WebDavPathError::TooLong);
    }
    if trimmed.contains('\\') || trimmed.chars().any(char::is_control) {
        return Err(WebDavPathError::TraversalOrIllegalSegment);
    }
    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." {
            return Err(WebDavPathError::TraversalOrIllegalSegment);
        }
        if seg.len() > MAX_WEBDAV_SEGMENT_LEN {
            return Err(WebDavPathError::TooLong);
        }
        let bytes = seg.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return Err(WebDavPathError::TraversalOrIllegalSegment);
        }
        segments.push(seg);
        if segments.len() > MAX_WEBDAV_DEPTH {
            return Err(WebDavPathError::TooDeep);
        }
    }
    if segments.is_empty() {
        return Ok("/".to_string());
    }
    let normalized = format!("/{}", segments.join("/"));
    if normalized.len() > MAX_WEBDAV_PATH_LEN {
        return Err(WebDavPathError::TooLong);
    }
    Ok(normalized)
}

pub fn format_display_directory(canonical_root: &str) -> String {
    if canonical_root == "/" || canonical_root.is_empty() {
        "/".to_string()
    } else {
        format!("{}/", canonical_root.trim_end_matches('/'))
    }
}

/// Check whether `canonical_target` (from `normalize_webdav_path`) is equal to
/// or strictly inside `canonical_scope_root` (also normalized).
pub fn is_path_within_scope(canonical_scope_root: &str, canonical_target: &str) -> bool {
    if canonical_scope_root == "/" {
        return canonical_target.starts_with('/');
    }
    if canonical_target == canonical_scope_root {
        return true;
    }
    canonical_target
        .strip_prefix(canonical_scope_root)
        .is_some_and(|rest| rest.starts_with('/'))
}

const APP_PASSWORD_ALPHABET: &[u8; 57] =
    b"23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Generate a high-entropy (24 chars ≈ 140 bits) unambiguous application password
/// formatted as `xxxx-xxxx-xxxx-xxxx-xxxx-xxxx`.
pub fn generate_webdav_app_password() -> String {
    let mut out = String::with_capacity(29);
    let mut buf = [0u8; 64];
    let mut produced = 0usize;
    while produced < 24 {
        rand::rng().fill_bytes(&mut buf);
        for &byte in &buf {
            // 57 * 4 = 228 -> rejection sampling eliminates modulo bias.
            if byte < 228 {
                if produced > 0 && produced.is_multiple_of(4) {
                    out.push('-');
                }
                out.push(APP_PASSWORD_ALPHABET[(byte % 57) as usize] as char);
                produced += 1;
                if produced == 24 {
                    break;
                }
            }
        }
    }
    out
}

pub fn hash_webdav_app_password(credential_id: &str, password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);
    let salt_hex = hex::encode(salt);
    let digest = compute_app_password_digest(credential_id, &salt_hex, password);
    format!("v1:{salt_hex}:{}", hex::encode(digest))
}

pub fn verify_webdav_app_password(credential_id: &str, password: &str, verifier: &str) -> bool {
    let mut parts = verifier.split(':');
    let (Some("v1"), Some(salt_hex), Some(expected_hex), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if salt_hex.len() != 32 || expected_hex.len() != 64 {
        return false;
    }
    let Ok(expected) = hex::decode(expected_hex) else {
        return false;
    };
    let actual = compute_app_password_digest(credential_id, salt_hex, password);
    bool::from(actual.as_slice().ct_eq(expected.as_slice()))
}

fn compute_app_password_digest(credential_id: &str, salt_hex: &str, password: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"getrich-webdav-app-password-v1\0");
    hasher.update(credential_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(salt_hex.as_bytes());
    hasher.update(b"\0");
    hasher.update(password.trim().as_bytes());
    hasher.finalize().into()
}

pub fn derive_default_webdav_username(app_name: &str) -> String {
    let mut slug = String::new();
    let mut prev_sep = false;
    for ch in app_name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_sep = false;
        } else if matches!(ch, '-' | '_' | '.' | ' ') && !slug.is_empty() && !prev_sep {
            slug.push('-');
            prev_sep = true;
        }
    }
    let cleaned = slug.trim_matches(|c| c == '-' || c == '.' || c == '_');
    if cleaned.len() >= 2 {
        cleaned.chars().take(32).collect()
    } else {
        let mut rand_bytes = [0u8; 3];
        rand::rng().fill_bytes(&mut rand_bytes);
        format!("dav-{}", hex::encode(rand_bytes))
    }
}

pub fn validate_webdav_username(raw: &str) -> Option<String> {
    let normalized = raw.trim().to_ascii_lowercase();
    let bytes = normalized.as_bytes();
    if !(2..=64).contains(&bytes.len()) {
        return None;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return None;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    Some(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_validation_blocks_traversal_and_double_encoding() {
        assert_eq!(normalize_webdav_path("").unwrap(), "/");
        assert_eq!(normalize_webdav_path("/").unwrap(), "/");
        assert_eq!(
            normalize_webdav_path("/Tampermonkey/scripts.json").unwrap(),
            "/Tampermonkey/scripts.json"
        );
        assert_eq!(
            normalize_webdav_path("/Tampermonkey/").unwrap(),
            "/Tampermonkey"
        );
        assert!(normalize_webdav_path("/Tampermonkey/../Clash").is_err());
        assert!(normalize_webdav_path("../secret").is_err());
        assert!(normalize_webdav_path("/a/\\b").is_err());
        assert!(normalize_webdav_path("/C:/Windows").is_err());

        assert!(validate_raw_dav_uri_path("/dav/Tampermonkey/scripts.json").is_ok());
        assert!(validate_raw_dav_uri_path("/dav/Tampermonkey/%E4%B8%AD%E6%96%87.json").is_ok());
        assert!(validate_raw_dav_uri_path("/dav/Tampermonkey/../Clash").is_err());
        assert!(validate_raw_dav_uri_path("/dav/Tampermonkey/%2e%2e/Clash").is_err());
        assert!(validate_raw_dav_uri_path("/dav/Tampermonkey/%252e%252e/Clash").is_err());
        assert!(validate_raw_dav_uri_path("/dav/Tampermonkey%2f..%2fClash").is_err());
        assert!(validate_raw_dav_uri_path("/dav/Tampermonkey%5cClash").is_err());
    }

    #[test]
    fn scope_containment_prevents_prefix_confusion() {
        assert!(is_path_within_scope("/", "/"));
        assert!(is_path_within_scope("/", "/Tampermonkey/scripts.json"));
        assert!(is_path_within_scope("/Tampermonkey", "/Tampermonkey"));
        assert!(is_path_within_scope(
            "/Tampermonkey",
            "/Tampermonkey/scripts.json"
        ));
        assert!(!is_path_within_scope("/Tampermonkey", "/"));
        assert!(!is_path_within_scope("/Tampermonkey", "/Clash/config.yaml"));
        assert!(!is_path_within_scope(
            "/Tampermonkey",
            "/Tampermonkey2/scripts.json"
        ));
    }

    #[test]
    fn app_password_generation_and_constant_time_verification() {
        let pwd = generate_webdav_app_password();
        assert_eq!(pwd.len(), 29);
        let verifier = hash_webdav_app_password("cred-1", &pwd);
        assert!(verify_webdav_app_password("cred-1", &pwd, &verifier));
        assert!(!verify_webdav_app_password("cred-2", &pwd, &verifier));
        assert!(!verify_webdav_app_password(
            "cred-1",
            "wrong-pass",
            &verifier
        ));
    }
}
