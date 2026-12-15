use regex::Regex;
use std::sync::LazyLock;

pub static OPAQUE_ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").unwrap());
pub static UUID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$").unwrap());
pub static TIME_HH_MM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[01]\d|2[0-3]):[0-5]\d$").unwrap());
pub static CURRENCY_CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Z0-9]{2,10}$").unwrap());
pub static LOGIN_EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^@\s]+@[^@\s]+$").unwrap());
pub static CONTACT_EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").unwrap());
pub static CID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\w.@+-]{1,256}$").unwrap());
pub static NYLAS_API_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\x21-\x7e]{1,4096}$").unwrap());

pub fn is_opaque_id(value: &str) -> bool {
    OPAQUE_ID_RE.is_match(value)
}

pub fn is_uuid(value: &str) -> bool {
    UUID_RE.is_match(value)
}

pub fn is_thread_id(value: &str) -> bool {
    is_opaque_id(value) || is_uuid(value)
}

pub fn is_preference_text(value: &str) -> bool {
    value.len() <= 128 && !value.trim().is_empty()
}

pub fn is_valid_time(value: &str) -> bool {
    TIME_HH_MM_RE.is_match(value)
}

pub fn is_valid_currency_code(value: &str) -> bool {
    CURRENCY_CODE_RE.is_match(value)
}

pub fn normalize_login_email(value: &str) -> Option<String> {
    let normalized = value.trim().to_lowercase();
    if normalized.len() <= 254 && LOGIN_EMAIL_RE.is_match(&normalized) {
        Some(normalized)
    } else {
        None
    }
}
