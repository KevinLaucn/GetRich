use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LabelEntityType {
    MailThread,
    ChatConversation,
    Customer,
    Contact,
    Task,
}

impl LabelEntityType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MailThread => "mail_thread",
            Self::ChatConversation => "chat_conversation",
            Self::Customer => "customer",
            Self::Contact => "contact",
            Self::Task => "task",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "mail_thread" => Some(Self::MailThread),
            "chat_conversation" => Some(Self::ChatConversation),
            "customer" => Some(Self::Customer),
            "contact" => Some(Self::Contact),
            "task" => Some(Self::Task),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLabelDto {
    pub id: String,
    pub code: String,
    pub name: String,
    pub color_token: String,
    pub is_preset: bool,
    pub sort_order: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLabelListResponse {
    pub items: Vec<WorkspaceLabelDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLabelCreateRequest {
    pub name: String,
    pub color_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLabelUpdateRequest {
    pub name: Option<String>,
    pub color_token: Option<String>,
    pub sort_order: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLabelReorderRequest {
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLabelAssignmentsItem {
    pub entity_ref: String,
    pub label_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLabelAssignmentsResponse {
    pub items: Vec<WorkspaceLabelAssignmentsItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLabelAssignmentSetRequest {
    pub entity_type: LabelEntityType,
    pub entity_ref: String,
    pub label_ids: Vec<String>,
}
