use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    NotStarted,
    InProgress,
    Waiting,
    Completed,
    Cancelled,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotStarted => "not_started",
            Self::InProgress => "in_progress",
            Self::Waiting => "waiting",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "not_started" => Some(Self::NotStarted),
            "in_progress" => Some(Self::InProgress),
            "waiting" => Some(Self::Waiting),
            "completed" => Some(Self::Completed),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled)
    }

    pub fn is_open(self) -> bool {
        !self.is_terminal()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskPriority {
    Low,
    Normal,
    High,
    Urgent,
}

impl TaskPriority {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Normal => "normal",
            Self::High => "high",
            Self::Urgent => "urgent",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "low" => Some(Self::Low),
            "normal" => Some(Self::Normal),
            "high" => Some(Self::High),
            "urgent" => Some(Self::Urgent),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskActionType {
    ReplyMail,
    ContinueChat,
    CheckOrder,
    Internal,
}

impl TaskActionType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReplyMail => "reply_mail",
            Self::ContinueChat => "continue_chat",
            Self::CheckOrder => "check_order",
            Self::Internal => "internal",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "reply_mail" => Some(Self::ReplyMail),
            "continue_chat" => Some(Self::ContinueChat),
            "check_order" => Some(Self::CheckOrder),
            "internal" => Some(Self::Internal),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskOriginType {
    Manual,
    Mail,
    Chat,
    Customer,
    Order,
    Routine,
}

impl TaskOriginType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Mail => "mail",
            Self::Chat => "chat",
            Self::Customer => "customer",
            Self::Order => "order",
            Self::Routine => "routine",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "manual" => Some(Self::Manual),
            "mail" => Some(Self::Mail),
            "chat" => Some(Self::Chat),
            "customer" => Some(Self::Customer),
            "order" => Some(Self::Order),
            "routine" => Some(Self::Routine),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskLinkEntityType {
    Customer,
    Contact,
    MailThread,
    MailMessage,
    ChatConversation,
    Order,
}

impl TaskLinkEntityType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Customer => "customer",
            Self::Contact => "contact",
            Self::MailThread => "mail_thread",
            Self::MailMessage => "mail_message",
            Self::ChatConversation => "chat_conversation",
            Self::Order => "order",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "customer" => Some(Self::Customer),
            "contact" => Some(Self::Contact),
            "mail_thread" => Some(Self::MailThread),
            "mail_message" => Some(Self::MailMessage),
            "chat_conversation" => Some(Self::ChatConversation),
            "order" => Some(Self::Order),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskReminderPreset {
    None,
    AtDue,
    Before10m,
    Before30m,
    Before1h,
    Before1d,
    Custom,
}

impl TaskReminderPreset {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::AtDue => "at_due",
            Self::Before10m => "before_10m",
            Self::Before30m => "before_30m",
            Self::Before1h => "before_1h",
            Self::Before1d => "before_1d",
            Self::Custom => "custom",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "none" => Some(Self::None),
            "at_due" => Some(Self::AtDue),
            "before_10m" => Some(Self::Before10m),
            "before_30m" => Some(Self::Before30m),
            "before_1h" => Some(Self::Before1h),
            "before_1d" => Some(Self::Before1d),
            "custom" => Some(Self::Custom),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskReminderStatus {
    Scheduled,
    Triggered,
    Cancelled,
}

impl TaskReminderStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Scheduled => "scheduled",
            Self::Triggered => "triggered",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "scheduled" => Some(Self::Scheduled),
            "triggered" => Some(Self::Triggered),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskActivityType {
    TaskCreated,
    TaskUpdated,
    StatusChanged,
    AssigneeChanged,
    DueChanged,
    PriorityChanged,
    Linked,
    Unlinked,
    NoteAdded,
    Completed,
    Reopened,
    Cancelled,
    ReminderChanged,
    ReplySent,
}

impl TaskActivityType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TaskCreated => "task_created",
            Self::TaskUpdated => "task_updated",
            Self::StatusChanged => "status_changed",
            Self::AssigneeChanged => "assignee_changed",
            Self::DueChanged => "due_changed",
            Self::PriorityChanged => "priority_changed",
            Self::Linked => "linked",
            Self::Unlinked => "unlinked",
            Self::NoteAdded => "note_added",
            Self::Completed => "completed",
            Self::Reopened => "reopened",
            Self::Cancelled => "cancelled",
            Self::ReminderChanged => "reminder_changed",
            Self::ReplySent => "reply_sent",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "task_created" => Some(Self::TaskCreated),
            "task_updated" => Some(Self::TaskUpdated),
            "status_changed" => Some(Self::StatusChanged),
            "assignee_changed" => Some(Self::AssigneeChanged),
            "due_changed" => Some(Self::DueChanged),
            "priority_changed" => Some(Self::PriorityChanged),
            "linked" => Some(Self::Linked),
            "unlinked" => Some(Self::Unlinked),
            "note_added" => Some(Self::NoteAdded),
            "completed" => Some(Self::Completed),
            "reopened" => Some(Self::Reopened),
            "cancelled" => Some(Self::Cancelled),
            "reminder_changed" => Some(Self::ReminderChanged),
            "reply_sent" => Some(Self::ReplySent),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskLinkRecord {
    pub id: Uuid,
    pub entity_type: TaskLinkEntityType,
    pub entity_ref: String,
    pub source_account_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskReminderRecord {
    pub id: Uuid,
    pub preset: TaskReminderPreset,
    pub remind_at: DateTime<Utc>,
    pub revision: i32,
    pub status: TaskReminderStatus,
    pub recipient_subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_job_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub triggered_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub created_by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub status: TaskStatus,
    pub priority: TaskPriority,
    pub action_type: TaskActionType,
    pub origin_type: TaskOriginType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub customer_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_at: Option<DateTime<Utc>>,
    pub due_has_time: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub version: i32,
    pub links: Vec<TaskLinkRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reminder: Option<TaskReminderRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskActivityRecord {
    pub id: Uuid,
    pub task_id: Uuid,
    pub actor_subject: String,
    pub activity_type: TaskActivityType,
    pub summary: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskSummaryResponse {
    pub total: i64,
    pub open_count: i64,
    pub due_today_count: i64,
    pub overdue_count: i64,
    pub not_started_count: i64,
    pub in_progress_count: i64,
    pub waiting_count: i64,
    pub completed_count: i64,
    pub cancelled_count: i64,
    pub home_tasks: Vec<TaskRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskListResponse {
    pub items: Vec<TaskRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskActivityListResponse {
    pub items: Vec<TaskActivityRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskLinkInput {
    pub entity_type: TaskLinkEntityType,
    pub entity_ref: String,
    #[serde(default)]
    pub source_account_ref: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub subtitle: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpsertTaskReminderInput {
    pub preset: TaskReminderPreset,
    #[serde(default)]
    pub remind_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub recipient_subject: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskRequest {
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub status: Option<TaskStatus>,
    #[serde(default)]
    pub priority: Option<TaskPriority>,
    #[serde(default)]
    pub action_type: Option<TaskActionType>,
    #[serde(default)]
    pub origin_type: Option<TaskOriginType>,
    #[serde(default)]
    pub assignee: Option<String>,
    #[serde(default)]
    pub customer_label: Option<String>,
    #[serde(default)]
    pub order_ref: Option<String>,
    #[serde(default)]
    pub due_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub due_has_time: Option<bool>,
    #[serde(default)]
    pub links: Vec<CreateTaskLinkInput>,
    #[serde(default)]
    pub reminder: Option<UpsertTaskReminderInput>,
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

// Missing fields use the outer None via serde(default); explicit JSON null
// must reach the store as Some(None) so PATCH can clear a nullable value.
fn deserialize_nullable_patch<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskRequest {
    pub expected_version: i32,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable_patch")]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub status: Option<TaskStatus>,
    #[serde(default)]
    pub priority: Option<TaskPriority>,
    #[serde(default)]
    pub action_type: Option<TaskActionType>,
    #[serde(default, deserialize_with = "deserialize_nullable_patch")]
    pub assignee: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_patch")]
    pub customer_label: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_patch")]
    pub order_ref: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_patch")]
    pub due_at: Option<Option<DateTime<Utc>>>,
    #[serde(default)]
    pub due_has_time: Option<bool>,
    #[serde(default)]
    pub reminder: Option<UpsertTaskReminderInput>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskStatusRequest {
    pub expected_version: i32,
    pub status: TaskStatus,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddTaskNoteRequest {
    pub content: String,
    #[serde(default)]
    pub activity_type: Option<TaskActivityType>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BatchTaskLinksLookupRequest {
    pub entity_type: TaskLinkEntityType,
    pub entity_refs: Vec<String>,
    #[serde(default)]
    pub source_account_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LinkedTaskSummaryItem {
    pub entity_ref: String,
    pub open_count: i64,
    pub total_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_task_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_task_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_task_status: Option<TaskStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BatchTaskLinksLookupResponse {
    pub items: Vec<LinkedTaskSummaryItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskReminderJobPayload {
    pub workspace_id: Uuid,
    pub task_id: Uuid,
    pub reminder_id: Uuid,
    pub revision: i32,
    pub recipient_subject: String,
}

pub fn validate_task_title(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("任务标题不能为空");
    }
    if trimmed.chars().count() > 240 {
        return Err("任务标题不能超过 240 个字符");
    }
    Ok(trimmed.to_string())
}

pub fn compute_reminder_time(
    preset: TaskReminderPreset,
    due_at: Option<DateTime<Utc>>,
    custom_remind_at: Option<DateTime<Utc>>,
) -> Result<Option<DateTime<Utc>>, &'static str> {
    match preset {
        TaskReminderPreset::None => Ok(None),
        TaskReminderPreset::Custom => match custom_remind_at {
            Some(dt) => Ok(Some(dt)),
            None => Err("自定义提醒必须指定提醒时间"),
        },
        TaskReminderPreset::AtDue => due_at
            .map(Some)
            .ok_or("按截止时间提醒必须先设置任务截止时间"),
        TaskReminderPreset::Before10m => due_at
            .map(|dt| Some(dt - chrono::Duration::minutes(10)))
            .ok_or("按截止时间提醒必须先设置任务截止时间"),
        TaskReminderPreset::Before30m => due_at
            .map(|dt| Some(dt - chrono::Duration::minutes(30)))
            .ok_or("按截止时间提醒必须先设置任务截止时间"),
        TaskReminderPreset::Before1h => due_at
            .map(|dt| Some(dt - chrono::Duration::hours(1)))
            .ok_or("按截止时间提醒必须先设置任务截止时间"),
        TaskReminderPreset::Before1d => due_at
            .map(|dt| Some(dt - chrono::Duration::days(1)))
            .ok_or("按截止时间提醒必须先设置任务截止时间"),
    }
}

pub fn validate_status_transition(from: TaskStatus, to: TaskStatus) -> Result<(), &'static str> {
    if from == to {
        return Ok(());
    }
    match (from, to) {
        (
            TaskStatus::NotStarted | TaskStatus::InProgress | TaskStatus::Waiting,
            TaskStatus::NotStarted
            | TaskStatus::InProgress
            | TaskStatus::Waiting
            | TaskStatus::Completed
            | TaskStatus::Cancelled,
        ) => Ok(()),
        (
            TaskStatus::Completed | TaskStatus::Cancelled,
            TaskStatus::NotStarted | TaskStatus::InProgress | TaskStatus::Waiting,
        ) => Ok(()),
        (TaskStatus::Completed, TaskStatus::Cancelled)
        | (TaskStatus::Cancelled, TaskStatus::Completed) => {
            Err("已结束的任务请先重新打开后再切换为其他终态")
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn task_patch_distinguishes_missing_null_and_concrete_values() {
        let omitted: UpdateTaskRequest =
            serde_json::from_value(json!({ "expectedVersion": 1 })).unwrap();
        assert_eq!(omitted.description, None);
        assert_eq!(omitted.assignee, None);
        assert_eq!(omitted.customer_label, None);
        assert_eq!(omitted.order_ref, None);
        assert_eq!(omitted.due_at, None);

        let cleared: UpdateTaskRequest = serde_json::from_value(json!({
            "expectedVersion": 1,
            "description": null,
            "assignee": null,
            "customerLabel": null,
            "orderRef": null,
            "dueAt": null
        }))
        .unwrap();
        assert_eq!(cleared.description, Some(None));
        assert_eq!(cleared.assignee, Some(None));
        assert_eq!(cleared.customer_label, Some(None));
        assert_eq!(cleared.order_ref, Some(None));
        assert_eq!(cleared.due_at, Some(None));

        let changed: UpdateTaskRequest = serde_json::from_value(json!({
            "expectedVersion": 1,
            "description": "new description",
            "assignee": "assignee@example.test",
            "customerLabel": "new customer",
            "orderRef": "ORDER-1",
            "dueAt": "2027-01-01T12:00:00Z"
        }))
        .unwrap();
        assert_eq!(changed.description, Some(Some("new description".into())));
        assert_eq!(changed.assignee, Some(Some("assignee@example.test".into())));
        assert_eq!(changed.customer_label, Some(Some("new customer".into())));
        assert_eq!(changed.order_ref, Some(Some("ORDER-1".into())));
        assert_eq!(
            changed.due_at,
            Some(Some(
                DateTime::parse_from_rfc3339("2027-01-01T12:00:00Z")
                    .unwrap()
                    .with_timezone(&Utc)
            ))
        );
        assert!(
            serde_json::from_value::<UpdateTaskRequest>(json!({
                "expectedVersion": 1,
                "dueAt": "invalid"
            }))
            .is_err()
        );
    }
}
