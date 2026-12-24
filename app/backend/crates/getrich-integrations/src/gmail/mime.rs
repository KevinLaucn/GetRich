use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD};
use rand::RngCore;

use super::types::{GmailError, GmailErrorKind, MAX_RAW_MIME_BYTES, MessagePart, MessageResource};

#[derive(Debug, Clone, serde::Serialize)]
pub struct ParsedAddress {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Clone)]
pub struct ParsedAttachment {
    pub attachment_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size: i64,
    pub is_inline: bool,
    pub content_id: Option<String>,
    pub content_disposition: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ParsedGmailMessage {
    pub id: String,
    pub thread_id: String,
    pub rfc_message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
    pub subject: String,
    pub snippet: String,
    pub from: Vec<ParsedAddress>,
    pub to: Vec<ParsedAddress>,
    pub cc: Vec<ParsedAddress>,
    pub bcc: Vec<ParsedAddress>,
    pub reply_to: Vec<ParsedAddress>,
    pub body_html: Option<String>,
    pub body_text: Option<String>,
    pub external_body_parts: Vec<(String, String)>,
    pub attachments: Vec<ParsedAttachment>,
    pub internal_date_ms: i64,
    pub label_ids: Vec<String>,
    pub unread: bool,
    pub starred: bool,
}

pub fn header_value<'a>(part: &'a MessagePart, name: &str) -> Option<&'a str> {
    part.headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

pub fn normalize_rfc_message_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(trimmed)
        .trim();
    if stripped.is_empty() || stripped.len() > 512 || stripped.chars().any(char::is_control) {
        return None;
    }
    Some(stripped.to_string())
}

pub fn parse_address_list(raw: &str) -> Vec<ParsedAddress> {
    let mut result = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    for ch in raw.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                current.push(ch);
            }
            ',' if !in_quotes => {
                if let Some(addr) = parse_single_address(&current) {
                    result.push(addr);
                }
                current.clear();
            }
            _ => current.push(ch),
        }
    }
    if let Some(addr) = parse_single_address(&current) {
        result.push(addr);
    }
    result
}

fn parse_single_address(raw: &str) -> Option<ParsedAddress> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let (Some(lt), Some(gt)) = (trimmed.rfind('<'), trimmed.rfind('>'))
        && lt < gt
    {
        let email = trimmed[lt + 1..gt].trim().to_ascii_lowercase();
        if email.contains('@') {
            let name = trimmed[..lt].trim().trim_matches('"').trim().to_string();
            return Some(ParsedAddress { name, email });
        }
    }
    let email = trimmed.trim_matches('"').trim().to_ascii_lowercase();
    if email.contains('@') && !email.contains(' ') {
        Some(ParsedAddress {
            name: String::new(),
            email,
        })
    } else {
        None
    }
}

pub fn decode_base64url(data: &str) -> Option<Vec<u8>> {
    let clean: String = data.chars().filter(|c| !c.is_whitespace()).collect();
    let unpadded = clean.trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(unpadded)
        .or_else(|_| {
            // Fallback for standard base64 if an emulator/mock uses +/
            let std_clean = unpadded.replace('-', "+").replace('_', "/");
            let pad = (4 - (std_clean.len() % 4)) % 4;
            let padded = format!("{std_clean}{}", "=".repeat(pad));
            B64_STD.decode(padded)
        })
        .ok()
}

pub fn parse_gmail_message(msg: &MessageResource) -> ParsedGmailMessage {
    let thread_id = msg.thread_id.clone().unwrap_or_else(|| msg.id.clone());
    let mut rfc_message_id = None;
    let mut in_reply_to = None;
    let mut references = None;
    let mut subject = String::new();
    let mut from = Vec::new();
    let mut to = Vec::new();
    let mut cc = Vec::new();
    let mut bcc = Vec::new();
    let mut reply_to = Vec::new();

    let mut body_html = None;
    let mut body_text = None;
    let mut external_body_parts = Vec::new();
    let mut attachments = Vec::new();

    if let Some(ref payload) = msg.payload {
        rfc_message_id = header_value(payload, "Message-ID")
            .or_else(|| header_value(payload, "Message-Id"))
            .and_then(normalize_rfc_message_id);
        in_reply_to = header_value(payload, "In-Reply-To").map(|s| s.trim().to_string());
        references = header_value(payload, "References").map(|s| s.trim().to_string());
        subject = header_value(payload, "Subject")
            .unwrap_or_default()
            .to_string();
        if let Some(v) = header_value(payload, "From") {
            from = parse_address_list(v);
        }
        if let Some(v) = header_value(payload, "To") {
            to = parse_address_list(v);
        }
        if let Some(v) = header_value(payload, "Cc") {
            cc = parse_address_list(v);
        }
        if let Some(v) = header_value(payload, "Bcc") {
            bcc = parse_address_list(v);
        }
        if let Some(v) = header_value(payload, "Reply-To") {
            reply_to = parse_address_list(v);
        }

        collect_parts(
            payload,
            &mut body_html,
            &mut body_text,
            &mut external_body_parts,
            &mut attachments,
        );
    }

    let unread = msg.label_ids.iter().any(|l| l == "UNREAD");
    let starred = msg.label_ids.iter().any(|l| l == "STARRED");
    let internal_date_ms = msg.internal_date.unwrap_or(0);

    ParsedGmailMessage {
        id: msg.id.clone(),
        thread_id,
        rfc_message_id,
        in_reply_to,
        references,
        subject,
        snippet: msg.snippet.clone().unwrap_or_default(),
        from,
        to,
        cc,
        bcc,
        reply_to,
        body_html,
        body_text,
        external_body_parts,
        attachments,
        internal_date_ms,
        label_ids: msg.label_ids.clone(),
        unread,
        starred,
    }
}

fn collect_parts(
    part: &MessagePart,
    body_html: &mut Option<String>,
    body_text: &mut Option<String>,
    external_body_parts: &mut Vec<(String, String)>,
    attachments: &mut Vec<ParsedAttachment>,
) {
    let mime = part
        .mime_type
        .as_deref()
        .unwrap_or("application/octet-stream")
        .to_ascii_lowercase();
    let disposition = header_value(part, "Content-Disposition").map(str::to_string);
    let content_id = header_value(part, "Content-ID")
        .or_else(|| header_value(part, "Content-Id"))
        .map(|s| s.trim().trim_matches(|c| c == '<' || c == '>').to_string())
        .filter(|s| !s.is_empty());

    let is_attachment_disp = disposition
        .as_deref()
        .and_then(|d| d.split(';').next())
        .is_some_and(|d| d.trim().eq_ignore_ascii_case("attachment"));
    let is_inline_disp = disposition
        .as_deref()
        .and_then(|d| d.split(';').next())
        .is_some_and(|d| d.trim().eq_ignore_ascii_case("inline"));

    let has_filename = part
        .filename
        .as_deref()
        .is_some_and(|f| !f.trim().is_empty());

    let is_primary_text_body = (mime == "text/html" || mime == "text/plain")
        && !is_attachment_disp
        && !has_filename
        && content_id.is_none();

    if let Some(ref body) = part.body {
        if let Some(ref att_id) = body.attachment_id {
            if is_primary_text_body {
                external_body_parts.push((mime, att_id.clone()));
            } else {
                attachments.push(ParsedAttachment {
                    attachment_id: att_id.clone(),
                    filename: part
                        .filename
                        .clone()
                        .filter(|f| !f.trim().is_empty())
                        .unwrap_or_else(|| "attachment".to_string()),
                    mime_type: mime.clone(),
                    size: body.size.unwrap_or(0).max(0),
                    is_inline: !is_attachment_disp && (is_inline_disp || content_id.is_some()),
                    content_id,
                    content_disposition: disposition,
                });
            }
            return;
        }
        if (is_attachment_disp || has_filename || content_id.is_some()) && body.data.is_some() {
            // Small inline/attached part with inline data; use part_id or synthetic id.
            let att_id = part
                .part_id
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("part-{}", attachments.len()));
            attachments.push(ParsedAttachment {
                attachment_id: att_id,
                filename: part
                    .filename
                    .clone()
                    .filter(|f| !f.trim().is_empty())
                    .or_else(|| content_id.clone())
                    .unwrap_or_else(|| "attachment".to_string()),
                mime_type: mime.clone(),
                size: body.size.unwrap_or(0).max(0),
                is_inline: !is_attachment_disp && (is_inline_disp || content_id.is_some()),
                content_id,
                content_disposition: disposition,
            });
            return;
        }
        if let Some(ref encoded) = body.data {
            let content_type = header_value(part, "Content-Type");
            if mime == "text/html" && body_html.is_none() {
                if let Some(bytes) = decode_base64url(encoded) {
                    *body_html = Some(decode_mime_text(&bytes, content_type));
                }
            } else if mime == "text/plain"
                && body_text.is_none()
                && let Some(bytes) = decode_base64url(encoded)
            {
                *body_text = Some(decode_mime_text(&bytes, content_type));
            }
        }
    }

    for child in &part.parts {
        collect_parts(
            child,
            body_html,
            body_text,
            external_body_parts,
            attachments,
        );
    }
}

pub fn find_inline_part_bytes(root: &MessagePart, target_id: &str) -> Option<Vec<u8>> {
    fn walk(part: &MessagePart, target_id: &str, att_counter: &mut usize) -> Option<Vec<u8>> {
        let disposition = header_value(part, "Content-Disposition").map(str::to_string);
        let content_id = header_value(part, "Content-ID")
            .or_else(|| header_value(part, "Content-Id"))
            .map(|s| s.trim().trim_matches(|c| c == '<' || c == '>').to_string())
            .filter(|s| !s.is_empty());
        let is_attachment_disp = disposition
            .as_deref()
            .and_then(|d| d.split(';').next())
            .is_some_and(|d| d.trim().eq_ignore_ascii_case("attachment"));
        let has_filename = part
            .filename
            .as_deref()
            .is_some_and(|f| !f.trim().is_empty());

        if let Some(ref body) = part.body
            && body.attachment_id.is_none()
            && (is_attachment_disp || has_filename || content_id.is_some())
            && let Some(ref data) = body.data
        {
            let synthetic = part
                .part_id
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("part-{}", *att_counter));
            *att_counter += 1;
            if synthetic == target_id
                || part.part_id.as_deref() == Some(target_id)
                || content_id.as_deref() == Some(target_id)
            {
                return decode_base64url(data);
            }
        }
        for child in &part.parts {
            if let Some(bytes) = walk(child, target_id, att_counter) {
                return Some(bytes);
            }
        }
        None
    }
    let mut counter = 0;
    walk(root, target_id, &mut counter)
}

// ============================================================================
// RFC 2822 Outbound MIME Builder
// ============================================================================

#[derive(Debug, Clone)]
pub struct OutboundAttachment {
    pub filename: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
    pub content_id: Option<String>,
    pub is_inline: bool,
}

#[derive(Debug, Clone)]
pub struct OutboundMimeSpec {
    pub from_email: String,
    pub from_name: Option<String>,
    pub to: Vec<(Option<String>, String)>,
    pub cc: Vec<(Option<String>, String)>,
    pub bcc: Vec<(Option<String>, String)>,
    pub reply_to: Option<String>,
    pub subject: String,
    pub body_html: String,
    pub body_text: Option<String>,
    pub rfc_message_id: String,
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
    pub attachments: Vec<OutboundAttachment>,
}

fn sanitize_header_text(value: &str) -> String {
    value
        .chars()
        .map(|c| if c == '\t' { ' ' } else { c })
        .filter(|&c| c != '\r' && c != '\n' && !c.is_control())
        .collect()
}

// RFC 2047 encoded-words are at most 75 ASCII bytes. Each word
// contains a complete sequence of UTF-8 characters (never split a codepoint).
fn encode_rfc2047_if_needed(value: &str) -> String {
    let clean = sanitize_header_text(value);
    if clean.is_ascii()
        && !clean.contains("=?")
        && clean.split(' ').all(|word| word.len() <= 58)
        && !clean
            .as_bytes()
            .windows(48)
            .any(|window| window.iter().all(|b| *b == b' '))
    {
        return clean;
    }
    encode_rfc2047_words(&clean)
}

fn encode_rfc2047_words(clean: &str) -> String {
    let mut words = Vec::new();
    let mut start = 0;
    let mut len = 0;
    for (idx, ch) in clean.char_indices() {
        let width = ch.len_utf8();
        if len + width > 42 {
            words.push(format!(
                "=?UTF-8?B?{}?=",
                B64_STD.encode(&clean.as_bytes()[start..idx])
            ));
            start = idx;
            len = 0;
        }
        len += width;
    }
    if start < clean.len() {
        words.push(format!(
            "=?UTF-8?B?{}?=",
            B64_STD.encode(&clean.as_bytes()[start..])
        ));
    }
    words.join(" ")
}

fn quote_parameter(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn format_mailbox(name: Option<&str>, email: &str) -> String {
    let clean_email = sanitize_header_text(email.trim());
    match name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(n) => {
            let name = sanitize_header_text(n);
            if name.is_ascii() && name.len() <= 48 && !name.contains("=?") {
                format!("\"{}\" <{clean_email}>", quote_parameter(&name))
            } else {
                // Encode a long display name as a phrase, not as a quoted
                // string containing encoded words (forbidden by RFC 2047).
                let encoded = encode_rfc2047_words(&name);
                format!("{encoded} <{clean_email}>")
            }
        }
        None => clean_email,
    }
}

/// RFC 5322 folding can add CRLF only before existing whitespace. Never
/// split an address, message-id, encoded-word, or MIME parameter token.
fn write_header(out: &mut String, name: &str, value: &str) -> Result<(), GmailError> {
    let invalid = || {
        GmailError::new(
            GmailErrorKind::InvalidResponse,
            "invalid_mail_input",
            "MIME header cannot be represented",
        )
    };
    if name.is_empty()
        || !name.bytes().all(|c| (33..=126).contains(&c) && c != b':')
        || value.contains(['\r', '\n'])
    {
        return Err(invalid());
    }
    out.push_str(name);
    out.push(':');
    let value_with_separator = format!(" {value}");
    let bytes = value_with_separator.as_bytes();
    let mut column = name.len() + 1;
    let mut start = 0;
    while start < bytes.len() {
        let whitespace_end = bytes[start..]
            .iter()
            .position(|b| *b != b' ' && *b != b'\t')
            .map_or(bytes.len(), |offset| start + offset);
        let token_end = bytes[whitespace_end..]
            .iter()
            .position(|b| *b == b' ' || *b == b'\t')
            .map_or(bytes.len(), |offset| whitespace_end + offset);
        let piece = &value_with_separator[start..token_end];
        if column + piece.len() > 76 && whitespace_end > start {
            out.push_str("\r\n");
            column = 0;
        }
        if column + piece.len() > 998 {
            return Err(invalid());
        }
        out.push_str(piece);
        column += piece.len();
        start = token_end;
    }
    out.push_str("\r\n");
    Ok(())
}

/// RFC 2231 parameters, not RFC 2047 words in quoted-string parameters.
/// Segment long/Unicode filenames on complete percent-encoded bytes.
fn filename_parameter(name: &str, filename: &str) -> String {
    let clean = sanitize_header_text(filename);
    if clean.is_ascii() && clean.len() <= 40 {
        return format!("{name}=\"{}\"", quote_parameter(&clean));
    }
    clean
        .as_bytes()
        .chunks(12)
        .enumerate()
        .map(|(i, bytes)| {
            let prefix = if i == 0 { "UTF-8''" } else { "" };
            let encoded = bytes
                .iter()
                .map(|b| format!("%{b:02X}"))
                .collect::<String>();
            format!("{name}*{i}*={prefix}{encoded}")
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn format_address_header(list: &[(Option<String>, String)]) -> String {
    list.iter()
        .map(|(name, email)| format_mailbox(name.as_deref(), email))
        .collect::<Vec<_>>()
        .join(", ")
}

fn random_boundary(prefix: &str) -> String {
    let mut bytes = [0u8; 12];
    rand::rng().fill_bytes(&mut bytes);
    format!("getrich-{prefix}-{}", hex::encode(bytes))
}

fn wrap_base64(bytes: &[u8]) -> String {
    let encoded = B64_STD.encode(bytes);
    let mut out = String::with_capacity(encoded.len() + encoded.len() / 76 * 2 + 4);
    for chunk in encoded.as_bytes().chunks(76) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        out.push_str("\r\n");
    }
    out
}

/// Builds an immutable RFC 2822 MIME message and returns `(raw_bytes, base64url_encoded)`.
pub fn build_outbound_mime(spec: &OutboundMimeSpec) -> Result<(Vec<u8>, String), GmailError> {
    build_outbound_mime_with_headers(spec, &[])
}

/// Builds an immutable RFC 2822 MIME message with optional custom headers.
pub fn build_outbound_mime_with_headers(
    spec: &OutboundMimeSpec,
    extra_headers: &[(String, String)],
) -> Result<(Vec<u8>, String), GmailError> {
    let mut out = String::with_capacity(4096);
    out.push_str("MIME-Version: 1.0\r\n");
    for (name, value) in extra_headers {
        let clean_name = sanitize_header_text(name.trim());
        let clean_val = sanitize_header_text(value.trim());
        if !clean_name.is_empty() && !clean_val.is_empty() {
            write_header(&mut out, &clean_name, &clean_val)?;
        }
    }
    write_header(
        &mut out,
        "From",
        &format_mailbox(spec.from_name.as_deref(), &spec.from_email),
    )?;
    if !spec.to.is_empty() {
        write_header(&mut out, "To", &format_address_header(&spec.to))?;
    }
    if !spec.cc.is_empty() {
        write_header(&mut out, "Cc", &format_address_header(&spec.cc))?;
    }
    if !spec.bcc.is_empty() {
        write_header(&mut out, "Bcc", &format_address_header(&spec.bcc))?;
    }
    if let Some(ref rt) = spec.reply_to {
        let clean = sanitize_header_text(rt.trim());
        if !clean.is_empty() {
            write_header(&mut out, "Reply-To", &clean)?;
        }
    }
    write_header(
        &mut out,
        "Subject",
        &encode_rfc2047_if_needed(&spec.subject),
    )?;
    let clean_msg_id = spec
        .rfc_message_id
        .trim()
        .trim_matches(|c| c == '<' || c == '>');
    write_header(
        &mut out,
        "Message-ID",
        &format!("<{}>", sanitize_header_text(clean_msg_id)),
    )?;
    if let Some(ref irt) = spec.in_reply_to {
        let clean = sanitize_header_text(irt.trim());
        if !clean.is_empty() {
            let formatted = if clean.starts_with('<') {
                clean
            } else {
                format!("<{clean}>")
            };
            write_header(&mut out, "In-Reply-To", &formatted)?;
        }
    }
    if let Some(ref refs) = spec.references {
        let clean = sanitize_header_text(refs.trim());
        if !clean.is_empty() {
            write_header(&mut out, "References", &clean)?;
        }
    }

    let plain_text = spec
        .body_text
        .clone()
        .unwrap_or_else(|| strip_html_fallback(&spec.body_html));

    let inline_atts: Vec<&OutboundAttachment> = spec
        .attachments
        .iter()
        .filter(|a| a.is_inline && a.content_id.is_some())
        .collect();
    let regular_atts: Vec<&OutboundAttachment> = spec
        .attachments
        .iter()
        .filter(|a| !(a.is_inline && a.content_id.is_some()))
        .collect();

    let alt_boundary = random_boundary("alt");
    let mut alt_body = String::new();
    alt_body.push_str(&format!(
        "Content-Type: multipart/alternative; boundary=\"{alt_boundary}\"\r\n\r\n"
    ));
    alt_body.push_str(&format!("--{alt_boundary}\r\n"));
    alt_body.push_str("Content-Type: text/plain; charset=\"UTF-8\"\r\n");
    alt_body.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
    alt_body.push_str(&wrap_base64(plain_text.as_bytes()));
    alt_body.push_str(&format!("--{alt_boundary}\r\n"));
    alt_body.push_str("Content-Type: text/html; charset=\"UTF-8\"\r\n");
    alt_body.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
    alt_body.push_str(&wrap_base64(spec.body_html.as_bytes()));
    alt_body.push_str(&format!("--{alt_boundary}--\r\n"));

    let content_block = if inline_atts.is_empty() {
        alt_body
    } else {
        let rel_boundary = random_boundary("rel");
        let mut rel = String::new();
        rel.push_str(&format!(
            "Content-Type: multipart/related; boundary=\"{rel_boundary}\"\r\n\r\n"
        ));
        rel.push_str(&format!("--{rel_boundary}\r\n"));
        rel.push_str(&alt_body);
        for att in inline_atts {
            rel.push_str(&format!("--{rel_boundary}\r\n"));
            let cid = sanitize_header_text(att.content_id.as_deref().unwrap_or_default());
            write_header(
                &mut rel,
                "Content-Type",
                &format!(
                    "{}; {}",
                    sanitize_header_text(&att.content_type),
                    filename_parameter("name", &att.filename)
                ),
            )?;
            rel.push_str("Content-Transfer-Encoding: base64\r\n");
            write_header(&mut rel, "Content-ID", &format!("<{cid}>"))?;
            write_header(
                &mut rel,
                "Content-Disposition",
                &format!("inline; {}", filename_parameter("filename", &att.filename)),
            )?;
            rel.push_str("\r\n");
            rel.push_str(&wrap_base64(&att.bytes));
        }
        rel.push_str(&format!("--{rel_boundary}--\r\n"));
        rel
    };

    if regular_atts.is_empty() {
        out.push_str(&content_block);
    } else {
        let mixed_boundary = random_boundary("mix");
        out.push_str(&format!(
            "Content-Type: multipart/mixed; boundary=\"{mixed_boundary}\"\r\n\r\n"
        ));
        out.push_str(&format!("--{mixed_boundary}\r\n"));
        out.push_str(&content_block);
        for att in regular_atts {
            out.push_str(&format!("--{mixed_boundary}\r\n"));
            write_header(
                &mut out,
                "Content-Type",
                &format!(
                    "{}; {}",
                    sanitize_header_text(&att.content_type),
                    filename_parameter("name", &att.filename)
                ),
            )?;
            out.push_str("Content-Transfer-Encoding: base64\r\n");
            write_header(
                &mut out,
                "Content-Disposition",
                &format!(
                    "attachment; {}",
                    filename_parameter("filename", &att.filename)
                ),
            )?;
            out.push_str("\r\n");
            out.push_str(&wrap_base64(&att.bytes));
        }
        out.push_str(&format!("--{mixed_boundary}--\r\n"));
    }

    let raw_bytes = out.into_bytes();
    if raw_bytes.len() > MAX_RAW_MIME_BYTES {
        return Err(GmailError::new(
            GmailErrorKind::PayloadTooLarge,
            "mail_size_limit",
            "MIME message exceeds 32 MiB limit",
        ));
    }
    let b64 = URL_SAFE_NO_PAD.encode(&raw_bytes);
    Ok((raw_bytes, b64))
}

fn decode_mime_text(bytes: &[u8], content_type: Option<&str>) -> String {
    let charset = content_type
        .and_then(|ct| {
            ct.split(';').skip(1).find_map(|param| {
                let (k, v) = param.split_once('=')?;
                k.trim().eq_ignore_ascii_case("charset").then(|| {
                    v.trim()
                        .trim_matches('"')
                        .trim_matches('\'')
                        .to_ascii_lowercase()
                })
            })
        })
        .unwrap_or_default();

    if charset.is_empty() || charset == "utf-8" || charset == "utf8" {
        return String::from_utf8(bytes.to_vec())
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    }
    if charset == "iso-8859-1" || charset == "latin1" || charset == "iso8859-1" {
        return bytes.iter().map(|&b| char::from(b)).collect();
    }
    let encoding = match charset.as_str() {
        "gbk" | "gb2312" | "x-gbk" | "cp936" | "ms936" => Some(encoding_rs::GBK),
        "gb18030" => Some(encoding_rs::GB18030),
        "big5" | "big5-hkscs" | "x-big5" => Some(encoding_rs::BIG5),
        "windows-1252" | "cp1252" => Some(encoding_rs::WINDOWS_1252),
        "shift_jis" | "shift-jis" | "sjis" | "ms932" | "cp932" | "x-sjis" => {
            Some(encoding_rs::SHIFT_JIS)
        }
        other => encoding_rs::Encoding::for_label(other.as_bytes()),
    };
    if let Some(enc) = encoding {
        let (decoded, _, had_errors) = enc.decode(bytes);
        if !had_errors || std::str::from_utf8(bytes).is_err() {
            return decoded.into_owned();
        }
    }
    String::from_utf8(bytes.to_vec())
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn strip_html_fallback(html: &str) -> String {
    let mut cleaned = String::with_capacity(html.len());
    let mut idx = 0;
    while idx < html.len() {
        let rest = &html[idx..];
        if rest.len() >= 6
            && (rest.as_bytes()[..6].eq_ignore_ascii_case(b"<style")
                && matches!(
                    rest.as_bytes().get(6),
                    Some(b'>' | b' ' | b'\t' | b'\r' | b'\n')
                ))
            && let Some(end) = find_ascii_ci(rest, "</style>")
        {
            cleaned.push(' ');
            idx += end + "</style>".len();
            continue;
        }
        if rest.len() >= 7
            && (rest.as_bytes()[..7].eq_ignore_ascii_case(b"<script")
                && matches!(
                    rest.as_bytes().get(7),
                    Some(b'>' | b' ' | b'\t' | b'\r' | b'\n')
                ))
            && let Some(end) = find_ascii_ci(rest, "</script>")
        {
            cleaned.push(' ');
            idx += end + "</script>".len();
            continue;
        }
        let ch = rest.chars().next().unwrap();
        cleaned.push(ch);
        idx += ch.len_utf8();
    }

    let mut out = String::with_capacity(cleaned.len());
    let mut in_tag = false;
    for ch in cleaned.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let decoded = out
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    (0..=h.len() - n.len())
        .find(|&i| haystack.is_char_boundary(i) && h[i..i + n.len()].eq_ignore_ascii_case(n))
}
