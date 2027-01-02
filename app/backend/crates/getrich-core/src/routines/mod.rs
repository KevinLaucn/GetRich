mod engine;
pub use engine::*;
mod actions;
pub use actions::*;

use crate::task_contracts::{TaskActionType, TaskPriority};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

pub fn scheduled_date(trigger: &RoutineTrigger, slot: DateTime<Utc>) -> Result<String, String> {
    let zone: chrono_tz::Tz = trigger
        .timezone
        .as_deref()
        .unwrap_or_default()
        .parse()
        .map_err(|_| "无效的时区".to_owned())?;
    Ok(slot.with_timezone(&zone).date_naive().to_string())
}

macro_rules! options {
    ($name:ident { $($variant:ident),+ }) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
        #[serde(rename_all = "snake_case")]
        pub enum $name { $($variant),+ }
    };
}

options!(RoutineTriggerKind {
    Manual,
    Schedule,
    Mail,
    Chat,
    Webhook
});
options!(RoutineNodeKind {
    AiAgent,
    SendMail,
    ReplyChat,
    Http,
    Script,
    Html,
    Extract,
    Condition,
    Delay,
    Task
});
options!(RoutineOperator {
    Contains,
    Equals,
    Present
});

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutineDefinition {
    pub schema_version: u8,
    pub trigger: RoutineTrigger,
    pub first: Uuid,
    pub nodes: Vec<RoutineNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutineTrigger {
    pub kind: RoutineTriggerKind,
    pub source_account_id: Option<String>,
    pub channel: Option<crate::chat::ChatChannel>,
    pub time: Option<String>,
    pub weekday: Option<u8>,
    pub timezone: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutineNode {
    pub id: Uuid,
    pub kind: RoutineNodeKind,
    pub code: Option<String>,
    pub mail_account_id: Option<String>,
    pub to: Option<String>,
    pub subject: Option<String>,
    pub instruction: Option<String>,
    pub json_output: Option<bool>,
    pub body: Option<String>,
    pub method: Option<String>,
    pub url: Option<String>,
    pub next: Option<Uuid>,
    pub otherwise: Option<Uuid>,
    pub field: Option<String>,
    pub output: Option<String>,
    pub operator: Option<RoutineOperator>,
    pub value: Option<String>,
    pub minutes: Option<u32>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub priority: Option<TaskPriority>,
    pub action_type: Option<TaskActionType>,
    pub due_hours: Option<u32>,
    pub remind: Option<bool>,
    pub assignee: Option<String>,
    pub customer_label: Option<String>,
    pub customer_ref: Option<String>,
    pub x: Option<f64>,
    pub y: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoutinePreview {
    pub steps: Vec<RoutinePreviewStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoutinePreviewStep {
    pub node_id: Uuid,
    pub summary: String,
    pub task_title: Option<String>,
    pub output_json: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutineSave {
    pub id: Option<Uuid>,
    pub revision: Option<i32>,
    pub name: String,
    pub definition: RoutineDefinition,
    pub publish: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutineToggle {
    pub revision: i32,
    pub enabled: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutinePreviewRequest {
    pub definition: RoutineDefinition,
    pub sample: String,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutineStart {
    pub request_id: Uuid,
    /// Required for real outbound actions. Must match the version shown for confirmation.
    pub published_revision: Option<i32>,
    pub sample: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoutineRecord {
    pub id: Uuid,
    pub name: String,
    pub definition: RoutineDefinition,
    pub revision: i32,
    pub enabled: bool,
    pub published_revision: Option<i32>,
    pub published_trigger: Option<RoutineTrigger>,
    pub published_actions: Vec<RoutineNodeKind>,
    pub next_fire_at: Option<DateTime<Utc>>,
    pub has_key: bool,
    pub webhook_path: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoutineRun {
    pub id: Uuid,
    pub rule_id: Uuid,
    pub name: String,
    pub revision: i32,
    pub source: RoutineTriggerKind,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
    pub steps: Vec<RoutineStepRecord>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoutineStepRecord {
    pub retry_blocked: bool,
    pub node_id: Uuid,
    pub kind: RoutineNodeKind,
    pub status: String,
    pub summary: String,
    pub task_id: Option<Uuid>,
    pub task_title: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RoutineHistory {
    pub runs: Vec<RoutineRun>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoutineListResponse {
    pub rules: Vec<RoutineRecord>,
    pub runs: Vec<RoutineRun>,
    pub last_task_id: Option<Uuid>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RoutineKey {
    pub path: String,
    pub secret: String,
}
