use super::{ChatCoreError, ProviderCapabilities};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatQuickReply {
    pub title: String,
    pub payload: String,
}

/// A button offered to the recipient and a selection returned by the
/// recipient are different events. Selection is accepted only on inbound paths.
#[derive(Default, Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatInteraction {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_external_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(required = false)]
    pub quick_replies: Vec<ChatQuickReply>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quick_reply_payload: Option<String>,
}
pub fn bounded(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.chars().count() <= limit
        && !value.chars().any(char::is_control)
}
impl ChatInteraction {
    pub fn validate(
        &self,
        caps: &ProviderCapabilities,
        text: &str,
        media: bool,
        guest: bool,
    ) -> Result<(), ChatCoreError> {
        let invalid = ChatCoreError::Conflict("invalid_request");
        if self == &Self::default() {
            return Err(invalid);
        }
        if let Some(id) = &self.reply_to_external_message_id {
            if !caps.quote_reply {
                return Err(ChatCoreError::CapabilityUnsupported("quote_reply"));
            }
            if !bounded(id, 1024) || id.len() > 1024 {
                return Err(invalid);
            }
        }
        if let Some(payload) = &self.quick_reply_payload {
            if !guest
                || !bounded(payload, 256)
                || self.reply_to_external_message_id.is_none()
                || media
                || text.is_empty()
            {
                return Err(invalid);
            }
        }
        if !self.quick_replies.is_empty() {
            if guest
                || media
                || text.is_empty()
                || self.quick_replies.len() > caps.quick_reply_limit as usize
            {
                return Err(ChatCoreError::CapabilityUnsupported("quick_replies"));
            }
            for (i, button) in self.quick_replies.iter().enumerate() {
                if !bounded(&button.title, 20)
                    || !bounded(&button.payload, 256)
                    || button.payload.len() > 256
                    || self.quick_replies[..i]
                        .iter()
                        .any(|b| b.title == button.title || b.payload == button.payload)
                {
                    return Err(invalid);
                }
            }
        }
        Ok(())
    }
    pub fn inbound(reply: Option<String>, selection: Option<String>) -> Option<Self> {
        let data = Self {
            reply_to_external_message_id: reply.filter(|id| id.len() <= 1024 && bounded(id, 1024)),
            quick_reply_payload: selection.filter(|v| v.len() <= 1024 && bounded(v, 1024)),
            quick_replies: vec![],
        };
        (data != Self::default()).then_some(data)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReplyWindowState {
    Unrestricted,
    Unknown,
    Open,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReplyWindow {
    pub state: ReplyWindowState,
    pub expires_at_ms: Option<i64>,
}
impl ReplyWindow {
    pub fn at(enforced: bool, last: i64, blocked: i64, now: i64) -> Self {
        use ReplyWindowState::*;
        if !enforced {
            return Self {
                state: Unrestricted,
                expires_at_ms: None,
            };
        }
        let expires = (last > 0 && last <= now).then(|| last.saturating_add(24 * 60 * 60 * 1000));
        let state = if blocked > 0 && blocked >= last {
            Closed
        } else if let Some(end) = expires {
            if end <= now { Closed } else { Open }
        } else {
            Unknown
        };
        Self {
            state,
            expires_at_ms: expires,
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capabilities_do_not_cross_channels_or_actor_roles() {
        use crate::chat::{ChatChannel::*, ChatProviderKind::*, chat_provider_policy};
        let caps = |provider, channel| {
            chat_provider_policy(provider, channel)
                .unwrap()
                .capabilities
        };
        let quote = ChatInteraction::inbound(Some("m1".into()), None).unwrap();
        assert!(
            quote
                .validate(&caps(Zernio, Instagram), "text", false, false)
                .is_err()
        );
        for (provider, channel) in [
            (Meta, Facebook),
            (Meta, Instagram),
            (Zernio, Whatsapp),
            (Zernio, Facebook),
            (NativeWebsite, Website),
        ] {
            assert!(
                quote
                    .validate(&caps(provider, channel), "", true, false)
                    .is_ok()
            );
        }
        let mut buttons = ChatInteraction {
            quick_replies: (0..4)
                .map(|i| ChatQuickReply {
                    title: i.to_string(),
                    payload: i.to_string(),
                })
                .collect(),
            ..Default::default()
        };
        let wa = caps(Zernio, Whatsapp);
        let ig = caps(Zernio, Instagram);
        assert!(buttons.validate(&wa, "text", false, false).is_err());
        assert!(buttons.validate(&ig, "text", false, false).is_ok());
        assert!(buttons.validate(&ig, "text", true, false).is_err());
        assert!(buttons.validate(&ig, "text", false, true).is_err());
        buttons.quick_replies[1].title = "0".into();
        assert!(buttons.validate(&ig, "text", false, false).is_err());
        let choice =
            ChatInteraction::inbound(Some("parent".into()), Some("picked".into())).unwrap();
        assert!(choice.validate(&ig, "picked", false, false).is_err());
        assert!(
            choice
                .validate(&caps(NativeWebsite, Website), "picked", false, true)
                .is_ok()
        );
    }

    #[test]
    fn cutoff_is_exclusive_and_only_newer_inbound_reopens() {
        use ReplyWindowState::*;
        let day = 86_400_000;
        assert_eq!(ReplyWindow::at(false, 1, 10, day + 1).state, Unrestricted);
        assert_eq!(ReplyWindow::at(true, 0, 0, day).state, Unknown);
        assert_eq!(ReplyWindow::at(true, 1, 0, day).state, Open);
        assert_eq!(ReplyWindow::at(true, 1, 0, day + 1).state, Closed);
        assert_eq!(ReplyWindow::at(true, 1, 2, day).state, Closed);
        assert_eq!(ReplyWindow::at(true, 3, 2, day).state, Open);
    }
}
