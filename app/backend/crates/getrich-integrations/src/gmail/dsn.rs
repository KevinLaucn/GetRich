use crate::gmail::mime::{decode_base64url, normalize_rfc_message_id};
use crate::gmail::types::{MessagePart, MessageResource};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DsnFailureKind {
    Permanent,
    Transient,
    Ambiguous,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDsnRecipient {
    pub final_recipient: Option<String>,
    pub action: String,
    pub status_code: Option<String>,
    pub smtp_code: Option<i16>,
    pub failure_kind: DsnFailureKind,
    pub diagnostic: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDsnReport {
    pub original_rfc_message_id: Option<String>,
    pub recipients: Vec<ParsedDsnRecipient>,
    pub ambiguous: bool,
}

/// Inspects a Gmail MessageResource for an RFC 3464 Delivery Status Notification
/// (`multipart/report; report-type=delivery-status` or `message/delivery-status`).
/// Never guesses by email subject; requires structural DSN parts and an
/// Original-Message-ID (or embedded `message/rfc822` / `text/rfc822-headers` Message-ID).
pub fn parse_dsn_message(msg: &MessageResource) -> Option<ParsedDsnReport> {
    let payload = msg.payload.as_ref()?;
    let mut delivery_status_texts = Vec::new();
    let mut embedded_rfc_message_id: Option<String> = None;
    let mut is_delivery_report = is_delivery_report_content_type(payload);

    collect_dsn_parts(
        payload,
        &mut is_delivery_report,
        &mut delivery_status_texts,
        &mut embedded_rfc_message_id,
    );

    if !is_delivery_report && delivery_status_texts.is_empty() {
        return None;
    }

    let mut original_message_id: Option<String> = None;
    let mut recipients = Vec::new();

    for raw_block_text in delivery_status_texts {
        let unfolded = unfold_rfc822_headers(&raw_block_text);
        let groups = split_blank_line_groups(&unfolded);
        for (idx, group) in groups.into_iter().enumerate() {
            let fields = parse_key_value_group(&group);
            if idx == 0 {
                if let Some(orig) = fields
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("original-message-id"))
                    .and_then(|(_, v)| normalize_rfc_message_id(v))
                {
                    original_message_id = Some(orig);
                }
                if fields.iter().any(|(k, _)| k.eq_ignore_ascii_case("action"))
                    && let Some(rec) = parse_recipient_fields(&fields)
                {
                    recipients.push(rec);
                }
            } else if let Some(rec) = parse_recipient_fields(&fields) {
                recipients.push(rec);
            }
        }
    }

    if original_message_id.is_none() {
        original_message_id = embedded_rfc_message_id;
    }

    let actionable: Vec<ParsedDsnRecipient> = recipients
        .into_iter()
        .filter(|r| matches!(r.action.as_str(), "failed" | "delayed"))
        .collect();

    if actionable.is_empty() {
        return None;
    }

    let ambiguous = original_message_id.is_none();
    Some(ParsedDsnReport {
        original_rfc_message_id: original_message_id,
        recipients: actionable,
        ambiguous,
    })
}

fn is_delivery_report_content_type(part: &MessagePart) -> bool {
    let mime = part.mime_type.as_deref().unwrap_or("").to_ascii_lowercase();
    if mime == "message/delivery-status" {
        return true;
    }
    if mime == "multipart/report" {
        return part.headers.iter().any(|h| {
            h.name.eq_ignore_ascii_case("Content-Type")
                && h.value.to_ascii_lowercase().contains("delivery-status")
        });
    }
    false
}

fn collect_dsn_parts(
    part: &MessagePart,
    is_delivery_report: &mut bool,
    status_texts: &mut Vec<String>,
    embedded_msg_id: &mut Option<String>,
) {
    let mime = part.mime_type.as_deref().unwrap_or("").to_ascii_lowercase();
    if is_delivery_report_content_type(part) {
        *is_delivery_report = true;
    }
    if mime == "message/delivery-status" {
        if let Some(data) = part.body.as_ref().and_then(|b| b.data.as_deref())
            && let Some(bytes) = decode_base64url(data)
            && let Ok(text) = String::from_utf8(bytes)
        {
            status_texts.push(text);
        }
    } else if (mime == "message/rfc822" || mime == "text/rfc822-headers")
        && embedded_msg_id.is_none()
    {
        if let Some(data) = part.body.as_ref().and_then(|b| b.data.as_deref())
            && let Some(bytes) = decode_base64url(data)
            && let Ok(text) = String::from_utf8(bytes)
        {
            *embedded_msg_id = extract_message_id_from_headers(&text);
        }
        for sub in &part.parts {
            if let Some(val) = sub
                .headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case("Message-ID"))
                .and_then(|h| normalize_rfc_message_id(&h.value))
            {
                *embedded_msg_id = Some(val);
                break;
            }
        }
    }
    for sub in &part.parts {
        collect_dsn_parts(sub, is_delivery_report, status_texts, embedded_msg_id);
    }
}

fn extract_message_id_from_headers(raw: &str) -> Option<String> {
    let unfolded = unfold_rfc822_headers(raw);
    for line in unfolded.lines() {
        if line.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':')
            && k.trim().eq_ignore_ascii_case("Message-ID")
        {
            return normalize_rfc_message_id(v);
        }
    }
    None
}

fn unfold_rfc822_headers(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n");
    let mut out = String::with_capacity(normalized.len());
    for line in normalized.lines() {
        if (line.starts_with(' ') || line.starts_with('\t')) && !out.is_empty() {
            out.push(' ');
            out.push_str(line.trim());
        } else {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(line.trim_end());
        }
    }
    out
}

fn split_blank_line_groups(text: &str) -> Vec<String> {
    let mut groups = Vec::new();
    let mut current = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            if !current.is_empty() {
                groups.push(current.join("\n"));
                current.clear();
            }
        } else {
            current.push(line);
        }
    }
    if !current.is_empty() {
        groups.push(current.join("\n"));
    }
    groups
}

fn parse_key_value_group(group: &str) -> Vec<(String, String)> {
    group
        .lines()
        .filter_map(|line| {
            let (k, v) = line.split_once(':')?;
            Some((k.trim().to_string(), v.trim().to_string()))
        })
        .collect()
}

fn parse_recipient_fields(fields: &[(String, String)]) -> Option<ParsedDsnRecipient> {
    let action = fields
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("action"))
        .map(|(_, v)| v.trim().to_ascii_lowercase())?;
    let status_code = fields
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("status"))
        .map(|(_, v)| v.trim().to_string());
    let final_recipient = fields
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("final-recipient"))
        .map(|(_, v)| extract_rfc822_address(v));
    let diagnostic = fields
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("diagnostic-code"))
        .map(|(_, v)| v.trim().to_string());
    let smtp_code = diagnostic
        .as_deref()
        .and_then(extract_smtp_code)
        .or_else(|| status_code.as_deref().and_then(map_dsn_status_to_smtp));
    let failure_kind = match action.as_str() {
        "failed" => DsnFailureKind::Permanent,
        "delayed" => DsnFailureKind::Transient,
        _ => DsnFailureKind::Ambiguous,
    };
    Some(ParsedDsnRecipient {
        final_recipient,
        action,
        status_code,
        smtp_code,
        failure_kind,
        diagnostic,
    })
}

fn extract_rfc822_address(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((_, addr)) = trimmed.split_once(';') {
        addr.trim().to_ascii_lowercase()
    } else {
        trimmed.to_ascii_lowercase()
    }
}

fn extract_smtp_code(diagnostic: &str) -> Option<i16> {
    for token in diagnostic.split(|c: char| !c.is_ascii_digit()) {
        if token.len() == 3
            && let Ok(code) = token.parse::<i16>()
            && (400..=599).contains(&code)
        {
            return Some(code);
        }
    }
    None
}

fn map_dsn_status_to_smtp(status: &str) -> Option<i16> {
    let first = status.trim().chars().next()?;
    match first {
        '5' => Some(550),
        '4' => Some(451),
        _ => None,
    }
}
