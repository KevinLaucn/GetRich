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
        && provider_inline.unwrap_or_else(|| disposition.eq_ignore_ascii_case("inline"))
}

/// Same as `is_inline_only_mail_part`, additionally enforcing that non-image
/// MIME parts (e.g. PDF, Office, CSV) are never hidden as inline-only even
/// when they carry a Content-ID or inline Content-Disposition.
pub fn is_inline_only_mail_part_with_mime(
    disposition: Option<&str>,
    provider_inline: Option<bool>,
    content_id: Option<&str>,
    mime_type: Option<&str>,
) -> bool {
    // Missing or generic MIME metadata cannot establish that a part is an
    // image. Preserve access to the file and let verified preview bytes
    // determine whether it can also be displayed as a picture.
    mime_type.is_some_and(|mime| {
        mime.split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .starts_with("image/")
    }) && is_inline_only_mail_part(disposition, provider_inline, content_id)
}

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

#[cfg(test)]
mod inline_part_tests {
    use super::is_inline_only_mail_part_with_mime;

    #[test]
    fn explicit_not_referenced_wins_and_non_image_is_downloadable() {
        let cid = Some("inline@example.test");
        let disposition = Some("inline");
        assert!(!is_inline_only_mail_part_with_mime(
            disposition,
            Some(false),
            cid,
            Some("image/png")
        ));
        assert!(is_inline_only_mail_part_with_mime(
            disposition,
            Some(true),
            cid,
            Some("image/png")
        ));
        assert!(is_inline_only_mail_part_with_mime(
            disposition,
            None,
            cid,
            Some("image/png")
        ));
        assert!(!is_inline_only_mail_part_with_mime(
            None,
            None,
            cid,
            Some("image/png")
        ));
        assert!(!is_inline_only_mail_part_with_mime(
            disposition,
            Some(true),
            cid,
            Some("application/pdf")
        ));
        assert!(!is_inline_only_mail_part_with_mime(
            disposition,
            Some(true),
            cid,
            None
        ));
        assert!(!is_inline_only_mail_part_with_mime(
            disposition,
            Some(true),
            cid,
            Some("application/x-coreldraw")
        ));
        assert!(!is_inline_only_mail_part_with_mime(
            Some("attachment"),
            Some(true),
            cid,
            Some("image/png")
        ));
    }
}
