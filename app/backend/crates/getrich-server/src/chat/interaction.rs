use crate::state::AppState;
use getrich_core::{
    chat::{
        ChatCoreError as Error, ChatInteraction, ChatMessage, MessageDirection, MessageVisibility,
    },
    crypto::EncryptionContext,
};
use uuid::Uuid;

type Scope = (Uuid, Uuid, Uuid);
fn record(scope: Scope, thread: &str) -> String {
    // The shared encryption context limits record IDs to 128 ASCII bytes.
    crate::r2_storage::sha256_hex(format!("{}:{}:{thread}", scope.1, scope.2).as_bytes())
}
pub fn seal(
    state: &AppState,
    scope: Scope,
    thread: &str,
    data: &ChatInteraction,
) -> Result<String, Error> {
    let context = EncryptionContext {
        purpose: "chat-interaction",
        workspace_id: &scope.0.to_string(),
        record_id: &record(scope, thread),
    };
    state
        .crypto
        .as_ref()
        .ok_or(Error::UpstreamUnavailable)?
        .encrypt(
            &serde_json::to_string(data).map_err(|_| Error::InvalidTarget)?,
            &context,
        )
        .map_err(|_| Error::UpstreamUnavailable)
}
pub fn restore(
    state: &AppState,
    scope: Scope,
    thread: &str,
    msg: &mut ChatMessage,
    sealed: Option<String>,
) {
    if msg.deleted {
        return;
    }
    let (Some(sealed), Some(crypto)) = (sealed, state.crypto.as_ref()) else {
        return;
    };
    let context = EncryptionContext {
        purpose: "chat-interaction",
        workspace_id: &scope.0.to_string(),
        record_id: &record(scope, thread),
    };
    if let Ok(plain) = crypto.decrypt(&sealed, &context)
        && let Ok(data) = serde_json::from_str::<ChatInteraction>(&plain)
    {
        msg.interaction = Some(data);
    }
}

pub fn inbound_ms(msg: &ChatMessage) -> Option<i64> {
    if msg.deleted
        || msg.visibility != MessageVisibility::Public
        || msg.direction != MessageDirection::Inbound
    {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(&msg.sent_at)
        .or_else(|_| chrono::DateTime::parse_from_str(&msg.sent_at, "%Y-%m-%dT%H:%M:%S%.f%z"))
        .ok()
        .map(|date| date.timestamp_millis())
        .filter(|ms| *ms > 0 && *ms <= chrono::Utc::now().timestamp_millis())
}

pub fn fingerprint(
    text: &str,
    sha: Option<&str>,
    data: Option<&ChatInteraction>,
) -> Result<String, Error> {
    let base = super::media::fingerprint(text, sha)?;
    let Some(data) = data else { return Ok(base) };
    let options = serde_json::to_string(data).map_err(|_| Error::InvalidTarget)?;
    Ok(crate::r2_storage::sha256_hex(
        format!("interaction-v1\0{base}\0{options}").as_bytes(),
    ))
}
