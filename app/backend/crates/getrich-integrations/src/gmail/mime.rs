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
    /// Legacy retrieval identity retained for mutable draft revision fingerprints.
    pub attachment_id: String,
    /// Archive/cache identity: Gmail partId is immutable; attachmentId is a retrieval token.
    pub stable_part_ref: String,
    pub filename: String,
    pub mime_type: String,
    pub size: i64,
    pub is_inline: bool,
    pub content_id: Option<String>,
    pub content_disposition: Option<String>,
}

const STABLE_MIME_PART_PREFIX: &str = "gmail-part:";

/// Use an explicitly namespaced immutable MIME identity, never a raw provider
/// retrieval token or filename. Legacy IDs remain valid when partId is absent.
pub fn stable_message_part_ref(part: &MessagePart) -> Option<String> {
    let part_id = part.part_id.as_deref()?;
    if part_id.is_empty()
        || part_id.len() > 1024 - STABLE_MIME_PART_PREFIX.len()
        || part_id.chars().any(char::is_control)
    {
        return None;
    }
    Some(format!("{STABLE_MIME_PART_PREFIX}{part_id}"))
}

pub fn is_stable_message_part_ref(value: &str) -> bool {
    value.starts_with(STABLE_MIME_PART_PREFIX)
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
    pub body_parse_error: bool,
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
    let unfolded = raw
        .replace("\r\n\t", " ")
        .replace("\r\n ", " ")
        .replace("\n\t", " ")
        .replace("\n ", " ");
    let mut result = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut escaped = false;
    let mut comment_depth: usize = 0;

    for ch in unfolded.chars() {
        if escaped {
            if comment_depth == 0 {
                current.push(ch);
            }
            escaped = false;
            continue;
        }
        if ch == '\\' && (in_quotes || comment_depth > 0) {
            escaped = true;
            if comment_depth == 0 {
                current.push(ch);
            }
            continue;
        }
        if in_quotes {
            if ch == '"' {
                in_quotes = false;
            }
            if comment_depth == 0 {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '"' if comment_depth == 0 => {
                in_quotes = true;
                current.push(ch);
            }
            '(' => {
                comment_depth += 1;
            }
            ')' => {
                comment_depth = comment_depth.saturating_sub(1);
            }
            ':' if comment_depth == 0 => {
                // RFC 5322 group syntax: `Group Name: member1, member2;`
                // Discard the group label prefix and continue collecting group members.
                current.clear();
            }
            ',' | ';' if comment_depth == 0 => {
                if let Some(addr) = parse_single_address(&current) {
                    result.push(addr);
                }
                current.clear();
            }
            _ => {
                if comment_depth == 0 {
                    current.push(ch);
                }
            }
        }
    }
    if let Some(addr) = parse_single_address(&current) {
        result.push(addr);
    }
    result
}

fn unquote_display_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut escaped = false;
        for ch in inner.chars() {
            if escaped {
                out.push(ch);
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else {
                out.push(ch);
            }
        }
        return out.trim().to_string();
    }
    trimmed.to_string()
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
        if email.contains('@') && !email.chars().any(char::is_whitespace) {
            let name = unquote_display_name(&trimmed[..lt]);
            return Some(ParsedAddress { name, email });
        }
    }
    let email = trimmed.trim_matches('"').trim().to_ascii_lowercase();
    if email.contains('@') && !email.chars().any(char::is_whitespace) {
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
    let mut body_parse_error = false;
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
            &mut body_parse_error,
            &mut external_body_parts,
            &mut attachments,
        );
        recompute_inline_cid_flags(
            body_html.as_deref(),
            !external_body_parts.is_empty(),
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
        body_parse_error,
        external_body_parts,
        attachments,
        internal_date_ms,
        label_ids: msg.label_ids.clone(),
        unread,
        starred,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachmentSource {
    Inline(Vec<u8>),
    Provider(String),
    Missing,
}

fn collect_parts(
    part: &MessagePart,
    body_html: &mut Option<String>,
    body_text: &mut Option<String>,
    body_parse_error: &mut bool,
    external_body_parts: &mut Vec<(String, String)>,
    attachments: &mut Vec<ParsedAttachment>,
) {
    walk_parts(
        part,
        "root",
        &mut 0,
        body_html,
        body_text,
        body_parse_error,
        external_body_parts,
        attachments,
        &mut Vec::new(),
        None,
        true,
        false,
    );
}

fn part_flags(part: &MessagePart) -> (String, Option<String>, Option<String>, bool, bool) {
    let mime = part
        .mime_type
        .as_deref()
        .unwrap_or("application/octet-stream")
        .to_ascii_lowercase();
    let disposition = header_value(part, "Content-Disposition").map(str::to_string);
    let cid = header_value(part, "Content-ID")
        .or_else(|| header_value(part, "Content-Id"))
        .map(|s| s.trim().trim_matches(|c| c == '<' || c == '>').to_string())
        .filter(|s| !s.is_empty());
    let attached = disposition
        .as_deref()
        .and_then(|d| d.split(';').next())
        .is_some_and(|d| d.trim().eq_ignore_ascii_case("attachment"));
    let named = part
        .filename
        .as_deref()
        .is_some_and(|f| !f.trim().is_empty());
    (mime, disposition, cid, attached, named)
}

// Preserve the historical synthetic attachment ordinal even when an attached
// message's descendants are excluded now. A cached legacy ID must not become
// the ID of a different outer attachment after the traversal boundary changes.
fn legacy_attachment_count(part: &MessagePart) -> usize {
    let (mime, _, cid, attached, named) = part_flags(part);
    let primary =
        (mime == "text/html" || mime == "text/plain") && !attached && !named && cid.is_none();
    if let Some(body) = &part.body {
        if body.attachment_id.is_some() {
            return usize::from(!primary);
        }
        if (attached || named || cid.is_some()) && body.data.is_some() {
            return 1;
        }
    }
    part.parts.iter().map(legacy_attachment_count).sum()
}

/// RFC 2387: the start parameter identifies the root resource; without it,
/// the first enclosed body part is the root. A malformed or ambiguous start
/// never promotes another resource into the message body.
fn related_root_index(part: &MessagePart) -> Option<usize> {
    let start = header_value(part, "Content-Type").and_then(|header| {
        header.split(';').skip(1).find_map(|param| {
            let (key, value) = param.split_once('=')?;
            key.trim().eq_ignore_ascii_case("start").then(|| {
                value
                    .trim()
                    .trim_matches('"')
                    .trim()
                    .trim_matches(|c| c == '<' || c == '>')
                    .to_owned()
            })
        })
    });
    match start {
        None => (!part.parts.is_empty()).then_some(0),
        Some(cid) if !cid.is_empty() => {
            let mut matches = part
                .parts
                .iter()
                .enumerate()
                .filter(|(_, child)| part_flags(child).2.as_deref() == Some(cid.as_str()));
            let (index, _) = matches.next()?;
            matches.next().is_none().then_some(index)
        }
        Some(_) => None,
    }
}

fn append_body(body: &mut Option<String>, value: String, separator: &str) {
    if let Some(existing) = body {
        existing.push_str(separator);
        existing.push_str(&value);
    } else {
        *body = Some(value);
    }
}

#[allow(clippy::too_many_arguments)]
fn walk_parts(
    part: &MessagePart,
    path: &str,
    legacy_index: &mut usize,
    body_html: &mut Option<String>,
    body_text: &mut Option<String>,
    body_parse_error: &mut bool,
    external_body_parts: &mut Vec<(String, String)>,
    attachments: &mut Vec<ParsedAttachment>,
    sources: &mut Vec<(String, AttachmentSource)>,
    target_id: Option<&str>,
    body_allowed: bool,
    related_root: bool,
) {
    let (mime, disposition, content_id, is_attachment_disp, has_filename) = part_flags(part);
    let is_inline_disp = disposition
        .as_deref()
        .and_then(|d| d.split(';').next())
        .is_some_and(|d| d.trim().eq_ignore_ascii_case("inline"));
    let embedded = matches!(mime.as_str(), "message/rfc822" | "message/global");
    let text = mime == "text/html" || mime == "text/plain";
    let old_primary = text && !is_attachment_disp && !has_filename && content_id.is_none();
    let primary = body_allowed
        && text
        && !is_attachment_disp
        && !has_filename
        && (content_id.is_none() || related_root);
    let body = part.body.as_ref();
    let provider_id = body.and_then(|b| b.attachment_id.as_ref());
    let old_attached = provider_id.is_some_and(|_| !old_primary)
        || ((is_attachment_disp || has_filename || content_id.is_some())
            && body.is_some_and(|b| b.data.is_some()));
    if primary {
        // Previously a CID root was counted as an attachment. Preserve that
        // ordinal without making it accessible as an unrelated attachment.
        if old_attached {
            *legacy_index += 1;
        }
        if let Some(id) = provider_id {
            external_body_parts.push((mime, id.clone()));
            return;
        }
    }
    let related_resource =
        !body_allowed && (provider_id.is_some() || body.is_some_and(|b| b.data.is_some()));
    if !primary && (old_attached || embedded || related_resource) {
        let id = provider_id
            .cloned()
            .or_else(|| part.part_id.clone().filter(|s| !s.is_empty()))
            .unwrap_or_else(|| {
                if old_attached {
                    format!("part-{}", *legacy_index)
                } else {
                    format!("embedded-{path}")
                }
            });
        let immutable_ref = stable_message_part_ref(part);
        let stable_part_ref = immutable_ref.clone().unwrap_or_else(|| id.clone());
        *legacy_index += legacy_attachment_count(part);
        // An old provider token is still accepted as an exact match, but a
        // stable reference can only match an immutable partId, never a token
        // or a filename. Duplicate identities fail closed below.
        if let Some(target) = target_id
            && (immutable_ref.as_deref() == Some(target)
                || (!is_stable_message_part_ref(target) && target == id))
        {
            let source = if let Some(provider) = provider_id {
                AttachmentSource::Provider(provider.clone())
            } else if let Some(data) = body.and_then(|b| b.data.as_deref()) {
                decode_base64url(data)
                    .map(AttachmentSource::Inline)
                    .unwrap_or(AttachmentSource::Missing)
            } else {
                AttachmentSource::Missing
            };
            sources.push((target.to_owned(), source));
        }
        attachments.push(ParsedAttachment {
            attachment_id: id,
            stable_part_ref,
            filename: part
                .filename
                .clone()
                .filter(|f| !f.trim().is_empty())
                .or_else(|| provider_id.is_none().then(|| content_id.clone()).flatten())
                .unwrap_or_else(|| {
                    if embedded {
                        "attached-message.eml".into()
                    } else {
                        "attachment".into()
                    }
                }),
            mime_type: mime.clone(),
            size: body.and_then(|b| b.size).unwrap_or(0).max(0),
            is_inline: !embedded
                && mime.to_ascii_lowercase().starts_with("image/")
                && !is_attachment_disp
                && (is_inline_disp || content_id.is_some()),
            content_id: if embedded { None } else { content_id },
            content_disposition: disposition,
        });
        return;
    }
    if primary && target_id.is_none() {
        match body.and_then(|b| b.data.as_ref()) {
            Some(encoded) => match decode_base64url(encoded) {
                Some(bytes) => {
                    let content_type = header_value(part, "Content-Type");
                    if mime == "text/html" {
                        let decoded = decode_mime_text(&bytes, content_type);
                        match body_html {
                            Some(existing) => {
                                existing.push('\n');
                                existing.push_str(&decoded);
                            }
                            None => *body_html = Some(decoded),
                        }
                    } else if mime == "text/plain" {
                        let decoded = decode_mime_text(&bytes, content_type);
                        match body_text {
                            Some(existing) => {
                                existing.push_str("\n\n");
                                existing.push_str(&decoded);
                            }
                            None => *body_text = Some(decoded),
                        }
                    }
                }
                None => *body_parse_error = true,
            },
            None if body.is_some_and(|b| b.size.is_some_and(|size| size > 0)) => {
                *body_parse_error = true;
            }
            None => {}
        }
    }
    let child_body_allowed = body_allowed && !is_attachment_disp && !has_filename;
    let related = mime == "multipart/related";
    let mixed = mime == "multipart/mixed";
    let root_index = if related {
        related_root_index(part)
    } else {
        None
    };
    if related && child_body_allowed && root_index.is_none() && target_id.is_none() {
        *body_parse_error = true;
    }
    // Alternatives are interchangeable representations, not consecutive body sections.
    // Retain the last usable representation of each supported type (RFC 2046 order).
    // Keep walking all children for stable attachment ordinals and metadata.
    if mime == "multipart/alternative" && target_id.is_none() {
        let mut selected_html = None;
        let mut selected_text = None;
        let mut selected_external = Vec::new();
        for (index, child) in part.parts.iter().enumerate() {
            let (mut html, mut text, mut external) = (None, None, Vec::new());
            walk_parts(
                child,
                &format!("{path}-{index}"),
                legacy_index,
                &mut html,
                &mut text,
                body_parse_error,
                &mut external,
                attachments,
                sources,
                target_id,
                child_body_allowed,
                related_root && child_body_allowed,
            );
            for (kind, body, selected) in [
                ("text/html", html, &mut selected_html),
                ("text/plain", text, &mut selected_text),
            ] {
                if body.as_ref().is_some_and(|v| !v.trim().is_empty())
                    || external.iter().any(|(mime, _)| mime == kind)
                {
                    *selected = body;
                    selected_external.retain(|(mime, _): &(String, String)| mime != kind);
                    selected_external
                        .extend(external.iter().filter(|(mime, _)| mime == kind).cloned());
                }
            }
        }
        if let Some(html) = selected_html {
            append_body(body_html, html, "\n");
        }
        if let Some(text) = selected_text {
            append_body(body_text, text, "\n\n");
        }
        external_body_parts.extend(selected_external);
        return;
    }
    if mixed && target_id.is_none() {
        let mut mixed_segments: Vec<(Option<String>, Option<String>)> = Vec::new();
        let mut any_html = body_html.is_some();
        for (index, child) in part.parts.iter().enumerate() {
            let mut seg_html = None;
            let mut seg_text = None;
            walk_parts(
                child,
                &format!("{path}-{index}"),
                legacy_index,
                &mut seg_html,
                &mut seg_text,
                body_parse_error,
                external_body_parts,
                attachments,
                sources,
                target_id,
                child_body_allowed,
                false,
            );
            if seg_html.is_some() {
                any_html = true;
            }
            if seg_html.is_some() || seg_text.is_some() {
                mixed_segments.push((seg_html, seg_text));
            }
        }
        for (seg_html, seg_text) in mixed_segments {
            if let Some(t) = seg_text {
                match body_text {
                    Some(existing) => {
                        existing.push_str("\n\n");
                        existing.push_str(&t);
                    }
                    None => *body_text = Some(t.clone()),
                }
                if seg_html.is_none() && any_html {
                    let escaped = escape_html_text(&t);
                    let html_frag = format!(
                        "<div style=\"white-space:pre-wrap;font-family:inherit\">{escaped}</div>"
                    );
                    match body_html {
                        Some(existing) => {
                            existing.push('\n');
                            existing.push_str(&html_frag);
                        }
                        None => *body_html = Some(html_frag),
                    }
                }
            }
            if let Some(h) = seg_html {
                match body_html {
                    Some(existing) => {
                        existing.push('\n');
                        existing.push_str(&h);
                    }
                    None => *body_html = Some(h),
                }
            }
        }
        return;
    }
    for (index, child) in part.parts.iter().enumerate() {
        let selected = if related {
            root_index == Some(index)
        } else {
            true
        };
        walk_parts(
            child,
            &format!("{path}-{index}"),
            legacy_index,
            body_html,
            body_text,
            body_parse_error,
            external_body_parts,
            attachments,
            sources,
            target_id,
            child_body_allowed && selected,
            child_body_allowed
                && selected
                && (related || (related_root && mime == "multipart/alternative")),
        );
    }
}

/// Resolve only exact attachment identifiers in the authoritative message tree.
/// A CID is not an attachment identifier; duplicate identifiers fail closed.
pub fn resolve_attachment_source(root: &MessagePart, target_id: &str) -> Option<AttachmentSource> {
    let mut sources = Vec::new();
    walk_parts(
        root,
        "root",
        &mut 0,
        &mut None,
        &mut None,
        &mut false,
        &mut Vec::new(),
        &mut Vec::new(),
        &mut sources,
        Some(target_id),
        true,
        false,
    );
    let mut matches = sources.into_iter().filter(|(id, _)| id == target_id);
    let (_, source) = matches.next()?;
    if matches.next().is_some() {
        return None;
    }
    Some(source)
}

pub fn find_inline_part_bytes(root: &MessagePart, target_id: &str) -> Option<Vec<u8>> {
    match resolve_attachment_source(root, target_id)? {
        AttachmentSource::Inline(bytes) => Some(bytes),
        _ => None,
    }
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

fn escape_html_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn strip_html_comments(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn percent_decode_cid(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_referenced_cids(html: &str) -> std::collections::HashSet<String> {
    // Mirror the reader's actual image source surface, not raw text, titles,
    // hyperlinks, scripts, comments or CSS URLs (the reader strips URLs in CSS).
    static TAG: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?is)<([a-z][a-z0-9:-]*)\b((?:[^<>'"]|"[^"]*"|'[^']*')*)>"#).unwrap()
    });
    static ATTR: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?is)\s+([^\s=/'"<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?"#,
        )
        .unwrap()
    });
    static RAW: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?is)<(?:script|style|textarea|title)\b[^>]*>.*?</(?:script|style|textarea|title)\s*>"#).unwrap()
    });
    let uncommented = strip_html_comments(html);
    let visible = RAW.replace_all(&uncommented, "");
    let mut refs = std::collections::HashSet::new();
    for tag in TAG.captures_iter(&visible) {
        if !tag[1].eq_ignore_ascii_case("img") {
            continue;
        }
        for attr in ATTR.captures_iter(&tag[2]) {
            if !attr[1].eq_ignore_ascii_case("src") {
                continue;
            }
            let Some(raw) = (2..=4).find_map(|i| attr.get(i).map(|m| m.as_str())) else {
                break;
            };
            let raw = raw.trim();
            if raw
                .get(..4)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("cid:"))
            {
                let decoded = percent_decode_cid(&raw[4..]);
                let cid = decoded.trim().trim_matches(|c| c == '<' || c == '>');
                if !cid.is_empty() {
                    refs.insert(cid.to_ascii_lowercase());
                }
            }
            break;
        }
    }
    refs
}

pub fn recompute_inline_cid_flags(
    body_html: Option<&str>,
    has_external_body: bool,
    attachments: &mut [ParsedAttachment],
) {
    let referenced = body_html.map(extract_referenced_cids);
    for att in attachments.iter_mut() {
        let is_image = att.mime_type.to_ascii_lowercase().starts_with("image/");
        let is_attachment_disp = att
            .content_disposition
            .as_deref()
            .and_then(|d| d.split(';').next())
            .is_some_and(|d| d.trim().eq_ignore_ascii_case("attachment"));
        if !is_image || is_attachment_disp || att.content_id.is_none() {
            att.is_inline = false;
            continue;
        }
        if !has_external_body {
            att.is_inline = match (&referenced, &att.content_id) {
                (Some(refs), Some(cid)) => refs.contains(&cid.to_ascii_lowercase()),
                _ => false,
            };
        }
    }
}

fn strip_c1_controls(text: String) -> String {
    if !text.chars().any(|c| ('\u{0080}'..='\u{009F}').contains(&c)) {
        return text;
    }
    text.chars()
        .filter(|&c| !('\u{0080}'..='\u{009F}').contains(&c))
        .collect()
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

    let utf8_if_multibyte = || -> Option<String> {
        if !bytes.is_ascii()
            && let Ok(s) = std::str::from_utf8(bytes)
        {
            return Some(strip_c1_controls(s.to_owned()));
        }
        None
    };

    if charset == "iso-8859-1"
        || charset == "latin1"
        || charset == "iso8859-1"
        || charset == "windows-1252"
        || charset == "cp1252"
    {
        if let Some(s) = utf8_if_multibyte()
            && s.chars()
                .any(|c| matches!(c, '\u{2e80}'..='\u{9fff}' | '\u{ac00}'..='\u{d7af}'))
        {
            return s;
        }
        let (decoded, _, _) = encoding_rs::WINDOWS_1252.decode(bytes);
        return strip_c1_controls(decoded.into_owned());
    }

    if !charset.is_empty() && charset != "utf-8" && charset != "utf8" {
        let encoding = match charset.as_str() {
            "gbk" | "gb2312" | "x-gbk" | "cp936" | "ms936" => Some(encoding_rs::GBK),
            "gb18030" => Some(encoding_rs::GB18030),
            "big5" | "big5-hkscs" | "x-big5" => Some(encoding_rs::BIG5),
            "shift_jis" | "shift-jis" | "sjis" | "ms932" | "cp932" | "x-sjis" => {
                Some(encoding_rs::SHIFT_JIS)
            }
            other => encoding_rs::Encoding::for_label(other.as_bytes()),
        };
        if let Some(enc) = encoding {
            let (decoded, _, had_errors) = enc.decode(bytes);
            if !had_errors || std::str::from_utf8(bytes).is_err() {
                return strip_c1_controls(decoded.into_owned());
            }
        }
    }

    if let Ok(s) = std::str::from_utf8(bytes) {
        return strip_c1_controls(s.to_owned());
    }
    let (decoded, _, _) = encoding_rs::WINDOWS_1252.decode(bytes);
    strip_c1_controls(decoded.into_owned())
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
