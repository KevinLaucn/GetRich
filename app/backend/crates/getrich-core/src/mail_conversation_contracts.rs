use crate::contracts::MailContact;
use crate::validation::{is_opaque_id, is_thread_id, is_uuid};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MailConversationLinkSource {
    AutomaticReply,
    Manual,
    MessageReference,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MailThreadScopeMode {
    Conversation,
    OriginalThread,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationThreadInfo {
    pub thread_id: String,
    pub provider_thread_id: String,
    pub subject: Option<String>,
    pub message_count: u32,
    pub last_activity_at: Option<u64>,
    pub link_source: Option<MailConversationLinkSource>,
    pub linked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationMeta {
    pub conversation_id: Option<String>,
    pub custom_subject: Option<String>,
    pub is_merged: bool,
    pub provider_thread_count: u32,
    pub message_count: u32,
    pub pending_link_count: u32,
    pub threads: Vec<MailConversationThreadInfo>,
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationQuery {
    pub account: String,
    pub target: String,
}

impl MailConversationQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account) && is_thread_id(&self.target)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationSearchQuery {
    pub account: String,
    pub q: Option<String>,
    pub exclude: Option<String>,
    pub limit: Option<u8>,
}

impl MailConversationSearchQuery {
    pub fn is_valid(&self) -> bool {
        if !is_opaque_id(&self.account) {
            return false;
        }
        if let Some(ref q) = self.q
            && (q.len() > 200 || q.chars().any(|c| c.is_control()))
        {
            return false;
        }
        if let Some(ref ex) = self.exclude
            && !is_thread_id(ex)
        {
            return false;
        }
        if let Some(lim) = self.limit
            && (lim == 0 || lim > 50)
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationSearchItem {
    pub target_id: String,
    pub conversation_id: Option<String>,
    pub thread_id: String,
    pub provider_thread_id: String,
    pub subject: Option<String>,
    pub snippet: Option<String>,
    pub last_activity_at: Option<u64>,
    pub message_count: u32,
    pub is_merged: bool,
    pub participants: Vec<MailContact>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationSearchResponse {
    pub items: Vec<MailConversationSearchItem>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationMergeRequest {
    pub account: String,
    pub targets: Vec<String>,
    pub preferred_conversation_id: Option<String>,
}

impl MailConversationMergeRequest {
    pub fn is_valid(&self) -> bool {
        if !is_opaque_id(&self.account) || self.targets.len() < 2 || self.targets.len() > 20 {
            return false;
        }
        if !self.targets.iter().all(|t| is_thread_id(t)) {
            return false;
        }
        if let Some(ref pref) = self.preferred_conversation_id
            && !is_uuid(pref)
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationUnlinkRequest {
    pub account: String,
    pub conversation_id: String,
    pub thread_id: String,
}

impl MailConversationUnlinkRequest {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account) && is_uuid(&self.conversation_id) && is_uuid(&self.thread_id)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationSplitRequest {
    pub account: String,
    pub conversation_id: String,
}

impl MailConversationSplitRequest {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account) && is_uuid(&self.conversation_id)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationRenameRequest {
    pub account: String,
    pub conversation_id: String,
    pub custom_subject: Option<String>,
}

impl MailConversationRenameRequest {
    pub fn is_valid(&self) -> bool {
        if !is_opaque_id(&self.account) || !is_uuid(&self.conversation_id) {
            return false;
        }
        if let Some(ref subj) = self.custom_subject
            && (subj.len() > 1024 || subj.chars().any(|c| c.is_control()))
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationUnlinkResponse {
    pub conversation_id: String,
    pub dissolved: bool,
    pub remaining_thread_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailConversationSplitResponse {
    pub conversation_id: String,
    pub dissolved: bool,
}
