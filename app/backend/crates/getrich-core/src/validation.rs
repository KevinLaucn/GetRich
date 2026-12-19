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
// Keep the Unicode character check and length bound separate: repeating
// the Unicode class 256 times exceeds the regex compiler's size limit.
static CID_CHARS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\A[\w.@+-]+\z").unwrap());

pub fn is_valid_content_id(value: &str) -> bool {
    value.chars().take(257).count() <= 256 && CID_CHARS_RE.is_match(value)
}
/// Whether the reader should render a MIME part only inside the body.
/// An explicit attachment disposition wins over provider flags and Content-ID.
pub fn is_inline_only_mail_part(
    disposition: Option<&str>,
    provider_inline: Option<bool>,
    content_id: Option<&str>,
) -> bool {
    let disposition = disposition
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim();
    content_id.is_some_and(is_valid_content_id)
        && !disposition.eq_ignore_ascii_case("attachment")
        && (disposition.eq_ignore_ascii_case("inline") || provider_inline.unwrap_or(true))
}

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

#[cfg(test)]
mod tests {
    use super::is_valid_content_id;

    #[test]
    fn content_id_preserves_character_allowlist_and_length_bound() {
        assert!(is_valid_content_id("image.1+photo@example.test"));
        assert!(is_valid_content_id(&"图".repeat(256)));
        assert!(!is_valid_content_id(&"图".repeat(257)));
        for invalid in ["", "a/b", "a b", "a\n", "<a>", "a%b"] {
            assert!(!is_valid_content_id(invalid), "accepted {invalid:?}");
        }
    }
}
