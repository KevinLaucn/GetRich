use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use getrich_core::contracts::{NotificationKind, NotificationTarget};
use getrich_core::task_contracts::{
    AddTaskNoteRequest, BatchTaskLinksLookupRequest, BatchTaskLinksLookupResponse,
    CreateTaskLinkInput, CreateTaskRequest, LinkedTaskSummaryItem, TaskActionType,
    TaskActivityListResponse, TaskActivityRecord, TaskActivityType, TaskLinkEntityType,
    TaskLinkRecord, TaskListResponse, TaskOriginType, TaskPriority, TaskRecord,
    TaskReminderJobPayload, TaskReminderPreset, TaskReminderRecord, TaskReminderStatus, TaskStatus,
    TaskSummaryResponse, UpdateTaskRequest, UpdateTaskStatusRequest, UpsertTaskReminderInput,
    compute_reminder_time, validate_status_transition, validate_task_title,
};
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Postgres, QueryBuilder, Row, Transaction};
use uuid::Uuid;

use crate::jobs::{BackgroundJobQueue, SYSTEM_WORKSPACE_ID, insert_job};
use crate::notifications::{NewNotificationEvent, UnifiedNotificationStore};
use crate::pool::DbError;

pub const TASK_REMINDER_QUEUE: &str = "task_reminders";
pub const TASK_REMINDER_JOB_TYPE: &str = "trigger_task_reminder";

#[derive(Debug, Clone, Default)]
pub struct TaskListFilter {
    pub search: Option<String>,
    pub status: Option<TaskStatus>,
    pub open_only: bool,
    pub due_today: bool,
    pub overdue: bool,
    pub assignee: Option<String>,
    pub priority: Option<TaskPriority>,
    pub origin_type: Option<TaskOriginType>,
    pub customer_ref: Option<String>,
    // CRM requires a separate company link when contact and company are both supplied.
    pub crm_company_ref: Option<String>,
    pub exclude_cancelled: bool,
    pub completed: Option<bool>,
    pub mail_thread_ref: Option<String>,
    pub chat_conversation_ref: Option<String>,
    pub cursor: Option<String>,
    pub limit: i64,
    pub tz_offset_minutes: i32,
}

#[derive(Debug, thiserror::Error)]
pub enum TaskStoreError {
    #[error("validation error: {0}")]
    Validation(String),
    #[error("task not found")]
    NotFound,
    #[error("version conflict: {0}")]
    Conflict(String),
    #[error("database error: {0}")]
    Db(#[from] DbError),
}

impl From<sqlx::Error> for TaskStoreError {
    fn from(err: sqlx::Error) -> Self {
        Self::Db(DbError::Sqlx(err))
    }
}

#[derive(Clone)]
pub struct TaskStore {
    pool: PgPool,
}

fn task_day_bounds(now: DateTime<Utc>, offset_minutes: i32) -> (DateTime<Utc>, DateTime<Utc>) {
    let offset = Duration::minutes(i64::from(offset_minutes.clamp(-840, 840)));
    let start = (now + offset)
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .expect("midnight is valid")
        .and_utc()
        - offset;
    (start, start + Duration::days(1))
}

fn push_crm_scope(qb: &mut QueryBuilder<'_, Postgres>, filter: &TaskListFilter) {
    if filter.exclude_cancelled {
        qb.push(" AND t.status <> 'cancelled'");
    }
    if let Some(ref customer_ref) = filter.customer_ref {
        let trimmed = customer_ref.trim();
        if !trimmed.is_empty() {
            qb.push(
                " AND EXISTS (
                        SELECT 1 FROM facai.task_links l
                        WHERE l.workspace_id = t.workspace_id AND l.task_id = t.id
                          AND l.entity_type IN ('customer', 'contact')
                          AND l.entity_ref = ",
            );
            qb.push_bind(trimmed.to_owned());
            qb.push(")");
        }
    }

    if let Some(company_ref) = filter.crm_company_ref.as_deref() {
        qb.push(
            " AND EXISTS (SELECT 1 FROM facai.task_links l
                 WHERE l.workspace_id = t.workspace_id AND l.task_id = t.id
                   AND l.entity_type = 'customer' AND l.entity_ref = ",
        );
        qb.push_bind(company_ref.to_owned());
        qb.push(")");
    }
}

impl TaskStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub fn reminder_job_queue(&self) -> BackgroundJobQueue {
        BackgroundJobQueue::new(self.pool.clone(), SYSTEM_WORKSPACE_ID, TASK_REMINDER_QUEUE)
            .expect("valid task reminder queue")
    }

    pub async fn resolve_workspace_id(
        &self,
        account_subject: &str,
    ) -> Result<Uuid, TaskStoreError> {
        let mut tx = self.pool.begin().await?;
        let ws = resolve_workspace_id_tx(&mut tx, account_subject).await?;
        tx.commit().await?;
        Ok(ws)
    }

    pub async fn list_tasks(
        &self,
        account_subject: &str,
        filter: &TaskListFilter,
    ) -> Result<TaskListResponse, TaskStoreError> {
        let workspace_id = self.resolve_workspace_id(account_subject).await?;
        let limit = filter.limit.clamp(1, 100);
        let parsed_cursor = filter
            .cursor
            .as_deref()
            .map(|cursor| {
                parse_cursor(cursor)
                    .ok_or_else(|| TaskStoreError::Validation("invalid_task_cursor".to_string()))
            })
            .transpose()?;

        let mut qb = QueryBuilder::<Postgres>::new(
            "SELECT t.workspace_id, t.id, t.created_by, t.assignee, t.title, t.description,
                    t.status, t.priority, t.action_type, t.origin_type, t.customer_label,
                    t.order_ref, t.due_at, t.due_has_time, t.completed_at, t.cancelled_at,
                    t.created_at, t.updated_at, t.version
             FROM facai.tasks t
             WHERE t.workspace_id = ",
        );
        qb.push_bind(workspace_id);
        qb.push(" AND t.account_subject = ");
        qb.push_bind(account_subject);

        if let Some(status) = filter.status {
            qb.push(" AND t.status = ");
            qb.push_bind(status.as_str());
        } else if filter.open_only {
            qb.push(" AND t.status IN ('not_started', 'in_progress', 'waiting')");
        }

        push_crm_scope(&mut qb, filter);
        if let Some(completed) = filter.completed {
            qb.push(if completed {
                " AND t.completed_at IS NOT NULL"
            } else {
                " AND t.completed_at IS NULL"
            });
        }

        if let Some(priority) = filter.priority {
            qb.push(" AND t.priority = ");
            qb.push_bind(priority.as_str());
        }

        if let Some(origin) = filter.origin_type {
            qb.push(" AND t.origin_type = ");
            qb.push_bind(origin.as_str());
        }

        if let Some(ref assignee) = filter.assignee {
            let trimmed = assignee.trim();
            if !trimmed.is_empty() {
                if trimmed == "__unassigned__" {
                    qb.push(" AND (t.assignee IS NULL OR btrim(t.assignee) = '')");
                } else {
                    qb.push(" AND t.assignee = ");
                    qb.push_bind(trimmed);
                }
            }
        }

        let (day_start, day_end) = task_day_bounds(Utc::now(), filter.tz_offset_minutes);
        if filter.due_today {
            qb.push(" AND t.status IN ('not_started', 'in_progress', 'waiting') AND t.due_at >= ");
            qb.push_bind(day_start);
            qb.push(" AND t.due_at < ");
            qb.push_bind(day_end);
        }
        if filter.overdue {
            qb.push(
                " AND t.status IN ('not_started', 'in_progress', 'waiting') AND t.due_at < now()
                       AND (t.due_has_time OR t.due_at < ",
            );
            qb.push_bind(day_start);
            qb.push(")");
        }

        if let Some(ref thread_ref) = filter.mail_thread_ref {
            let trimmed = thread_ref.trim();
            if !trimmed.is_empty() {
                qb.push(
                    " AND EXISTS (
                        SELECT 1 FROM facai.task_links l
                        WHERE l.workspace_id = t.workspace_id AND l.task_id = t.id
                          AND l.entity_type = 'mail_thread'
                          AND l.entity_ref = ",
                );
                qb.push_bind(trimmed);
                qb.push(")");
            }
        }

        if let Some(ref conv_ref) = filter.chat_conversation_ref {
            let trimmed = conv_ref.trim();
            if !trimmed.is_empty() {
                qb.push(
                    " AND EXISTS (
                        SELECT 1 FROM facai.task_links l
                        WHERE l.workspace_id = t.workspace_id AND l.task_id = t.id
                          AND l.entity_type = 'chat_conversation'
                          AND l.entity_ref = ",
                );
                qb.push_bind(trimmed);
                qb.push(")");
            }
        }

        if let Some(ref search) = filter.search {
            let trimmed = search.trim();
            if !trimmed.is_empty() {
                let pattern = format!("%{}%", escape_like(trimmed));
                qb.push(" AND (t.title ILIKE ");
                qb.push_bind(pattern.clone());
                qb.push(" ESCAPE '\\' OR COALESCE(t.description, '') ILIKE ");
                qb.push_bind(pattern.clone());
                qb.push(" ESCAPE '\\' OR COALESCE(t.customer_label, '') ILIKE ");
                qb.push_bind(pattern.clone());
                qb.push(" ESCAPE '\\' OR COALESCE(t.assignee, '') ILIKE ");
                qb.push_bind(pattern.clone());
                qb.push(" ESCAPE '\\' OR COALESCE(t.order_ref, '') ILIKE ");
                qb.push_bind(pattern.clone());
                qb.push(
                    " ESCAPE '\\' OR EXISTS (
                        SELECT 1 FROM facai.task_links l
                        WHERE l.workspace_id = t.workspace_id AND l.task_id = t.id
                          AND (COALESCE(l.label, '') ILIKE ",
                );
                qb.push_bind(pattern.clone());
                qb.push(" ESCAPE '\\' OR COALESCE(l.subtitle, '') ILIKE ");
                qb.push_bind(pattern);
                qb.push(" ESCAPE '\\')))");
            }
        }

        if let Some((cursor_ts, cursor_id)) = parsed_cursor {
            qb.push(" AND (t.updated_at, t.id) < (");
            qb.push_bind(cursor_ts);
            qb.push(", ");
            qb.push_bind(cursor_id);
            qb.push(")");
        }

        qb.push(" ORDER BY t.updated_at DESC, t.id DESC LIMIT ");
        qb.push_bind(limit + 1);

        let rows = qb.build().fetch_all(&self.pool).await?;
        let has_more = rows.len() as i64 > limit;
        let page_rows: Vec<PgRow> = rows.into_iter().take(limit as usize).collect();

        let mut tasks = Vec::with_capacity(page_rows.len());
        for row in &page_rows {
            tasks.push(row_to_task_base(row)?);
        }
        self.hydrate_tasks(workspace_id, &mut tasks).await?;

        let next_cursor = if has_more {
            tasks
                .last()
                .map(|last| encode_cursor(last.updated_at, last.id))
        } else {
            None
        };

        Ok(TaskListResponse {
            items: tasks,
            next_cursor,
            has_more,
        })
    }

    /// CRM counts cover all matching non-cancelled tasks, independent of page/status.
    pub async fn crm_counts(
        &self,
        account_subject: &str,
        filter: &TaskListFilter,
    ) -> Result<(i64, i64), TaskStoreError> {
        let workspace_id = self.resolve_workspace_id(account_subject).await?;
        let mut qb = QueryBuilder::<Postgres>::new(
            "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE t.completed_at IS NULL) AS pending
             FROM facai.tasks t WHERE t.workspace_id = ",
        );
        qb.push_bind(workspace_id);
        qb.push(" AND t.account_subject = ");
        qb.push_bind(account_subject);
        push_crm_scope(&mut qb, filter);
        let row = qb.build().fetch_one(&self.pool).await?;
        Ok((row.try_get("total")?, row.try_get("pending")?))
    }

    pub async fn summary(
        &self,
        account_subject: &str,
        tz_offset_minutes: i32,
    ) -> Result<TaskSummaryResponse, TaskStoreError> {
        let workspace_id = self.resolve_workspace_id(account_subject).await?;
        let (day_start, day_end) = task_day_bounds(Utc::now(), tz_offset_minutes);

        let counts = sqlx::query(
            "SELECT
                COUNT(*)::bigint AS total,
                COUNT(*) FILTER (WHERE status IN ('not_started', 'in_progress', 'waiting'))::bigint AS open_count,
                COUNT(*) FILTER (
                    WHERE status IN ('not_started', 'in_progress', 'waiting')
                      AND due_at IS NOT NULL
                      AND due_at >= $3 AND due_at < $4
                )::bigint AS due_today_count,
                COUNT(*) FILTER (
                    WHERE status IN ('not_started', 'in_progress', 'waiting')
                      AND due_at IS NOT NULL
                      AND (due_at < now() AND (due_has_time OR due_at < $3))
                )::bigint AS overdue_count,
                COUNT(*) FILTER (WHERE status = 'not_started')::bigint AS not_started_count,
                COUNT(*) FILTER (WHERE status = 'in_progress')::bigint AS in_progress_count,
                COUNT(*) FILTER (WHERE status = 'waiting')::bigint AS waiting_count,
                COUNT(*) FILTER (WHERE status = 'completed')::bigint AS completed_count,
                COUNT(*) FILTER (WHERE status = 'cancelled')::bigint AS cancelled_count
             FROM facai.tasks
             WHERE workspace_id = $1 AND account_subject = $2",
        )
        .bind(workspace_id)
        .bind(account_subject)
        .bind(day_start)
        .bind(day_end)
        .fetch_one(&self.pool)
        .await?;

        let home_rows = sqlx::query(
            "SELECT workspace_id, id, created_by, assignee, title, description,
                    status, priority, action_type, origin_type, customer_label,
                    order_ref, due_at, due_has_time, completed_at, cancelled_at,
                    created_at, updated_at, version
             FROM facai.tasks
             WHERE workspace_id = $1
               AND account_subject = $2
               AND status IN ('not_started', 'in_progress', 'waiting')
             ORDER BY
               CASE
                 WHEN due_at IS NOT NULL AND (due_at < now() AND (due_has_time OR due_at < $3)) THEN 0
                 WHEN due_at IS NOT NULL AND due_at >= $3 AND due_at < $4 THEN 1
                 WHEN due_at IS NOT NULL THEN 2
                 ELSE 3
               END ASC,
               due_at ASC NULLS LAST,
               CASE priority
                 WHEN 'urgent' THEN 0
                 WHEN 'high' THEN 1
                 WHEN 'normal' THEN 2
                 ELSE 3
               END ASC,
               updated_at DESC,
               id DESC
             LIMIT 8",
        )
        .bind(workspace_id)
        .bind(account_subject)
        .bind(day_start)
        .bind(day_end)
        .fetch_all(&self.pool)
        .await?;

        let mut home_tasks = Vec::with_capacity(home_rows.len());
        for row in &home_rows {
            home_tasks.push(row_to_task_base(row)?);
        }
        self.hydrate_tasks(workspace_id, &mut home_tasks).await?;

        Ok(TaskSummaryResponse {
            total: counts.try_get("total")?,
            open_count: counts.try_get("open_count")?,
            due_today_count: counts.try_get("due_today_count")?,
            overdue_count: counts.try_get("overdue_count")?,
            not_started_count: counts.try_get("not_started_count")?,
            in_progress_count: counts.try_get("in_progress_count")?,
            waiting_count: counts.try_get("waiting_count")?,
            completed_count: counts.try_get("completed_count")?,
            cancelled_count: counts.try_get("cancelled_count")?,
            home_tasks,
        })
    }

    pub async fn get_task(
        &self,
        account_subject: &str,
        task_id: Uuid,
    ) -> Result<TaskRecord, TaskStoreError> {
        let workspace_id = self.resolve_workspace_id(account_subject).await?;
        let mut tx = self.pool.begin().await?;
        let task = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id).await?;
        tx.commit().await?;
        task.ok_or(TaskStoreError::NotFound)
    }

    pub async fn create_task(
        &self,
        account_subject: &str,
        req: &CreateTaskRequest,
    ) -> Result<TaskRecord, TaskStoreError> {
        let mut tx = self.pool.begin().await?;
        let workspace_id = resolve_workspace_id_tx(&mut tx, account_subject).await?;
        let (created, scheduled_reminder) =
            Self::create_task_tx(&mut tx, workspace_id, account_subject, req).await?;
        tx.commit().await?;
        if scheduled_reminder {
            let _ = self.reminder_job_queue().notify_due().await;
        }
        Ok(created)
    }

    pub(crate) async fn create_task_tx(
        tx: &mut Transaction<'_, Postgres>,
        workspace_id: Uuid,
        account_subject: &str,
        req: &CreateTaskRequest,
    ) -> Result<(TaskRecord, bool), TaskStoreError> {
        let title = validate_task_title(&req.title)
            .map_err(|e| TaskStoreError::Validation(e.to_string()))?;
        let description = clean_optional_text(req.description.as_deref(), 8000);
        let assignee = clean_optional_text(req.assignee.as_deref(), 200)
            .or_else(|| Some(account_subject.to_string()));
        let customer_label = clean_optional_text(req.customer_label.as_deref(), 240);
        let order_ref = clean_optional_text(req.order_ref.as_deref(), 120);
        let status = req.status.unwrap_or(TaskStatus::NotStarted);
        let priority = req.priority.unwrap_or(TaskPriority::Normal);
        let action_type = req.action_type.unwrap_or(TaskActionType::Internal);
        let origin_type = req.origin_type.unwrap_or(TaskOriginType::Manual);
        let due_has_time = req.due_has_time.unwrap_or(req.due_at.is_some());
        let idempotency_key = clean_optional_text(req.idempotency_key.as_deref(), 160);

        let now = Utc::now();
        let completed_at = (status == TaskStatus::Completed).then_some(now);
        let cancelled_at = (status == TaskStatus::Cancelled).then_some(now);

        let row = sqlx::query(
            "INSERT INTO facai.tasks (
                workspace_id, account_subject, created_by, assignee, title, description,
                status, priority, action_type, origin_type, customer_label, order_ref,
                due_at, due_has_time, completed_at, cancelled_at, idempotency_key
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
             ON CONFLICT (workspace_id, account_subject, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
             RETURNING id",
        )
        .bind(workspace_id)
        .bind(account_subject)
        .bind(account_subject)
        .bind(&assignee)
        .bind(&title)
        .bind(&description)
        .bind(status.as_str())
        .bind(priority.as_str())
        .bind(action_type.as_str())
        .bind(origin_type.as_str())
        .bind(&customer_label)
        .bind(&order_ref)
        .bind(req.due_at)
        .bind(due_has_time)
        .bind(completed_at)
        .bind(cancelled_at)
        .bind(&idempotency_key)
        .fetch_optional(&mut **tx)
        .await?;

        let Some(row) = row else {
            // A concurrent insert can commit while ON CONFLICT waits. Read it in a fresh statement.
            let id = sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM facai.tasks WHERE workspace_id=$1 AND account_subject=$2 AND idempotency_key=$3"
            ).bind(workspace_id).bind(account_subject).bind(&idempotency_key)
             .fetch_one(&mut **tx).await?;
            let existing = fetch_task_by_id_tx(tx, workspace_id, account_subject, id)
                .await?
                .ok_or(TaskStoreError::NotFound)?;
            return Ok((existing, false));
        };
        let task_id: Uuid = row.try_get("id")?;

        for link in &req.links {
            insert_task_link_tx(tx, workspace_id, task_id, link).await?;
        }

        insert_activity_tx(
            tx,
            workspace_id,
            task_id,
            account_subject,
            TaskActivityType::TaskCreated,
            &format!("创建了待办：{title}"),
        )
        .await?;

        let mut scheduled_reminder = false;
        if let Some(ref reminder_input) = req.reminder
            && reminder_input.preset != TaskReminderPreset::None
            && status.is_open()
        {
            upsert_reminder_tx(
                tx,
                workspace_id,
                task_id,
                account_subject,
                req.due_at,
                reminder_input,
            )
            .await?;
            scheduled_reminder = true;
        }

        let created = fetch_task_by_id_tx(tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;

        Ok((created, scheduled_reminder))
    }

    pub async fn update_task(
        &self,
        account_subject: &str,
        task_id: Uuid,
        req: &UpdateTaskRequest,
    ) -> Result<TaskRecord, TaskStoreError> {
        let mut tx = self.pool.begin().await?;
        let workspace_id = resolve_workspace_id_tx(&mut tx, account_subject).await?;

        let current = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;

        if current.version != req.expected_version {
            return Err(TaskStoreError::Conflict(format!(
                "任务已被更新（当前版本 {}，请求版本 {}），请刷新后重试",
                current.version, req.expected_version
            )));
        }

        let new_title = match req.title.as_deref() {
            Some(t) => {
                validate_task_title(t).map_err(|e| TaskStoreError::Validation(e.to_string()))?
            }
            None => current.title.clone(),
        };
        let new_description = match &req.description {
            Some(v) => clean_optional_text(v.as_deref(), 8000),
            None => current.description.clone(),
        };
        let new_status = req.status.unwrap_or(current.status);
        validate_status_transition(current.status, new_status)
            .map_err(|e| TaskStoreError::Validation(e.to_string()))?;

        let new_priority = req.priority.unwrap_or(current.priority);
        let new_action_type = req.action_type.unwrap_or(current.action_type);
        let new_assignee = match &req.assignee {
            Some(v) => clean_optional_text(v.as_deref(), 200),
            None => current.assignee.clone(),
        };
        let new_customer_label = match &req.customer_label {
            Some(v) => clean_optional_text(v.as_deref(), 240),
            None => current.customer_label.clone(),
        };
        let new_order_ref = match &req.order_ref {
            Some(v) => clean_optional_text(v.as_deref(), 120),
            None => current.order_ref.clone(),
        };
        let new_due_at = match &req.due_at {
            Some(v) => *v,
            None => current.due_at,
        };
        let new_due_has_time = req.due_has_time.unwrap_or(current.due_has_time);

        let now = Utc::now();
        let (new_completed_at, new_cancelled_at) = resolve_terminal_timestamps(
            current.status,
            new_status,
            current.completed_at,
            current.cancelled_at,
            now,
        );

        let updated_row = sqlx::query(
            "UPDATE facai.tasks
             SET title = $4,
                 description = $5,
                 status = $6,
                 priority = $7,
                 action_type = $8,
                 assignee = $9,
                 customer_label = $10,
                 order_ref = $11,
                 due_at = $12,
                 due_has_time = $13,
                 completed_at = $14,
                 cancelled_at = $15,
                 version = version + 1,
                 updated_at = now()
             WHERE workspace_id = $1 AND account_subject = $2 AND id = $3 AND version = $16
             RETURNING version",
        )
        .bind(workspace_id)
        .bind(account_subject)
        .bind(task_id)
        .bind(&new_title)
        .bind(&new_description)
        .bind(new_status.as_str())
        .bind(new_priority.as_str())
        .bind(new_action_type.as_str())
        .bind(&new_assignee)
        .bind(&new_customer_label)
        .bind(&new_order_ref)
        .bind(new_due_at)
        .bind(new_due_has_time)
        .bind(new_completed_at)
        .bind(new_cancelled_at)
        .bind(req.expected_version)
        .fetch_optional(&mut *tx)
        .await?;

        if updated_row.is_none() {
            return Err(TaskStoreError::Conflict(
                "任务状态已变更，请刷新后重试".to_string(),
            ));
        }

        if current.status != new_status {
            let act_type = status_change_activity_type(current.status, new_status);
            let msg = format!("状态变更为 {}", status_label_zh(new_status));
            insert_activity_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                act_type,
                &msg,
            )
            .await?;
        }
        if current.assignee != new_assignee {
            let msg = match &new_assignee {
                Some(a) => format!("负责人变更为 {a}"),
                None => "已取消分配负责人".to_string(),
            };
            insert_activity_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                TaskActivityType::AssigneeChanged,
                &msg,
            )
            .await?;
        }
        if current.due_at != new_due_at {
            let msg = match new_due_at {
                Some(dt) => format!("截止时间更新为 {}", dt.to_rfc3339()),
                None => "清除了截止时间".to_string(),
            };
            insert_activity_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                TaskActivityType::DueChanged,
                &msg,
            )
            .await?;
        }
        if current.priority != new_priority {
            insert_activity_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                TaskActivityType::PriorityChanged,
                &format!("优先级调整为 {}", priority_label_zh(new_priority)),
            )
            .await?;
        }
        if current.title != new_title
            || current.description != new_description
            || current.order_ref != new_order_ref
            || current.customer_label != new_customer_label
            || current.action_type != new_action_type
        {
            insert_activity_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                TaskActivityType::TaskUpdated,
                "更新了任务信息",
            )
            .await?;
        }

        let mut reschedule_notify = false;
        if new_status.is_terminal() {
            cancel_scheduled_reminder_tx(&mut tx, workspace_id, task_id).await?;
        } else if let Some(ref rem_input) = req.reminder {
            if rem_input.preset == TaskReminderPreset::None {
                cancel_scheduled_reminder_tx(&mut tx, workspace_id, task_id).await?;
            } else {
                upsert_reminder_tx(
                    &mut tx,
                    workspace_id,
                    task_id,
                    account_subject,
                    new_due_at,
                    rem_input,
                )
                .await?;
                reschedule_notify = true;
            }
        } else if current.due_at != new_due_at
            && let Some(ref existing_rem) = current.reminder
            && existing_rem.status == TaskReminderStatus::Scheduled
            && existing_rem.preset != TaskReminderPreset::Custom
        {
            if let Ok(Some(new_remind_at)) =
                compute_reminder_time(existing_rem.preset, new_due_at, None)
            {
                let input = UpsertTaskReminderInput {
                    preset: existing_rem.preset,
                    remind_at: Some(new_remind_at),
                    recipient_subject: Some(existing_rem.recipient_subject.clone()),
                };
                upsert_reminder_tx(
                    &mut tx,
                    workspace_id,
                    task_id,
                    account_subject,
                    new_due_at,
                    &input,
                )
                .await?;
                reschedule_notify = true;
            } else {
                cancel_scheduled_reminder_tx(&mut tx, workspace_id, task_id).await?;
            }
        }

        let updated = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;

        tx.commit().await?;

        if reschedule_notify {
            let _ = self.reminder_job_queue().notify_due().await;
        }

        Ok(updated)
    }

    pub async fn update_status(
        &self,
        account_subject: &str,
        task_id: Uuid,
        req: &UpdateTaskStatusRequest,
    ) -> Result<TaskRecord, TaskStoreError> {
        let mut tx = self.pool.begin().await?;
        let workspace_id = resolve_workspace_id_tx(&mut tx, account_subject).await?;

        let current = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;

        if current.status == req.status {
            tx.commit().await?;
            return Ok(current);
        }

        if current.version != req.expected_version {
            return Err(TaskStoreError::Conflict(format!(
                "任务已被更新（当前版本 {}，请求版本 {}），请刷新后重试",
                current.version, req.expected_version
            )));
        }

        validate_status_transition(current.status, req.status)
            .map_err(|e| TaskStoreError::Validation(e.to_string()))?;

        let now = Utc::now();
        let (completed_at, cancelled_at) = resolve_terminal_timestamps(
            current.status,
            req.status,
            current.completed_at,
            current.cancelled_at,
            now,
        );

        let updated_row = sqlx::query(
            "UPDATE facai.tasks
             SET status = $4,
                 completed_at = $5,
                 cancelled_at = $6,
                 version = version + 1,
                 updated_at = now()
             WHERE workspace_id = $1 AND account_subject = $2 AND id = $3 AND version = $7
             RETURNING version",
        )
        .bind(workspace_id)
        .bind(account_subject)
        .bind(task_id)
        .bind(req.status.as_str())
        .bind(completed_at)
        .bind(cancelled_at)
        .bind(req.expected_version)
        .fetch_optional(&mut *tx)
        .await?;

        if updated_row.is_none() {
            return Err(TaskStoreError::Conflict(
                "任务状态已变更，请刷新后重试".to_string(),
            ));
        }

        let act_type = status_change_activity_type(current.status, req.status);
        let summary = match clean_optional_text(req.reason.as_deref(), 400) {
            Some(reason) => format!("状态变更为 {}（{}）", status_label_zh(req.status), reason),
            None => format!("状态变更为 {}", status_label_zh(req.status)),
        };

        insert_activity_tx(
            &mut tx,
            workspace_id,
            task_id,
            account_subject,
            act_type,
            &summary,
        )
        .await?;

        if req.status.is_terminal() {
            cancel_scheduled_reminder_tx(&mut tx, workspace_id, task_id).await?;
        }

        let updated = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;
        tx.commit().await?;
        Ok(updated)
    }

    pub async fn add_note(
        &self,
        account_subject: &str,
        task_id: Uuid,
        req: &AddTaskNoteRequest,
    ) -> Result<TaskActivityRecord, TaskStoreError> {
        let content = clean_optional_text(Some(&req.content), 2000)
            .ok_or_else(|| TaskStoreError::Validation("补充记录内容不能为空".to_string()))?;
        let act_type = req.activity_type.unwrap_or(TaskActivityType::NoteAdded);

        let mut tx = self.pool.begin().await?;
        let workspace_id = resolve_workspace_id_tx(&mut tx, account_subject).await?;
        let exists = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM facai.tasks WHERE workspace_id = $1 AND account_subject = $2 AND id = $3",
        )
        .bind(workspace_id)
        .bind(account_subject)
        .bind(task_id)
        .fetch_optional(&mut *tx)
        .await?;

        if exists.is_none() {
            return Err(TaskStoreError::NotFound);
        }

        let activity = insert_activity_tx(
            &mut tx,
            workspace_id,
            task_id,
            account_subject,
            act_type,
            &content,
        )
        .await?;

        sqlx::query(
            "UPDATE facai.tasks SET updated_at = now() WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(task_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(activity)
    }

    pub async fn add_link(
        &self,
        account_subject: &str,
        task_id: Uuid,
        input: &CreateTaskLinkInput,
    ) -> Result<TaskRecord, TaskStoreError> {
        let mut tx = self.pool.begin().await?;
        let workspace_id = resolve_workspace_id_tx(&mut tx, account_subject).await?;

        let _task = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;

        insert_task_link_tx(&mut tx, workspace_id, task_id, input).await?;
        let label = input
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&input.entity_ref);
        insert_activity_tx(
            &mut tx,
            workspace_id,
            task_id,
            account_subject,
            TaskActivityType::Linked,
            &format!("关联了对象：{label}"),
        )
        .await?;

        let updated = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;
        tx.commit().await?;
        Ok(updated)
    }

    pub async fn remove_link(
        &self,
        account_subject: &str,
        task_id: Uuid,
        link_id: Uuid,
    ) -> Result<TaskRecord, TaskStoreError> {
        let mut tx = self.pool.begin().await?;
        let workspace_id = resolve_workspace_id_tx(&mut tx, account_subject).await?;

        let _task = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;

        let deleted = sqlx::query(
            "DELETE FROM facai.task_links
             WHERE workspace_id = $1 AND task_id = $2 AND id = $3
             RETURNING entity_ref, label",
        )
        .bind(workspace_id)
        .bind(task_id)
        .bind(link_id)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(row) = deleted {
            let label: Option<String> = row.try_get("label")?;
            let entity_ref: String = row.try_get("entity_ref")?;
            let shown = label.unwrap_or(entity_ref);
            insert_activity_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                TaskActivityType::Unlinked,
                &format!("解除了对象关联：{shown}"),
            )
            .await?;
        }

        let updated = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;
        tx.commit().await?;
        Ok(updated)
    }

    pub async fn upsert_reminder(
        &self,
        account_subject: &str,
        task_id: Uuid,
        input: &UpsertTaskReminderInput,
    ) -> Result<TaskRecord, TaskStoreError> {
        let mut tx = self.pool.begin().await?;
        let workspace_id = resolve_workspace_id_tx(&mut tx, account_subject).await?;

        let task = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;

        if input.preset == TaskReminderPreset::None {
            cancel_scheduled_reminder_tx(&mut tx, workspace_id, task_id).await?;
            insert_activity_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                TaskActivityType::ReminderChanged,
                "关闭了任务提醒",
            )
            .await?;
        } else {
            if task.status.is_terminal() {
                return Err(TaskStoreError::Validation(
                    "已结束的任务无法设置提醒".to_string(),
                ));
            }
            let reminder = upsert_reminder_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                task.due_at,
                input,
            )
            .await?;
            insert_activity_tx(
                &mut tx,
                workspace_id,
                task_id,
                account_subject,
                TaskActivityType::ReminderChanged,
                &format!("设置提醒时间：{}", reminder.remind_at.to_rfc3339()),
            )
            .await?;
        }

        let updated = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;
        tx.commit().await?;

        if input.preset != TaskReminderPreset::None {
            let _ = self.reminder_job_queue().notify_due().await;
        }
        Ok(updated)
    }

    pub async fn delete_reminder(
        &self,
        account_subject: &str,
        task_id: Uuid,
    ) -> Result<TaskRecord, TaskStoreError> {
        let mut tx = self.pool.begin().await?;
        let workspace_id = resolve_workspace_id_tx(&mut tx, account_subject).await?;

        let _task = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;

        cancel_scheduled_reminder_tx(&mut tx, workspace_id, task_id).await?;
        insert_activity_tx(
            &mut tx,
            workspace_id,
            task_id,
            account_subject,
            TaskActivityType::ReminderChanged,
            "关闭了任务提醒",
        )
        .await?;

        let updated = fetch_task_by_id_tx(&mut tx, workspace_id, account_subject, task_id)
            .await?
            .ok_or(TaskStoreError::NotFound)?;
        tx.commit().await?;
        Ok(updated)
    }

    pub async fn list_activities(
        &self,
        account_subject: &str,
        task_id: Uuid,
        cursor: Option<&str>,
        limit: i64,
    ) -> Result<TaskActivityListResponse, TaskStoreError> {
        let workspace_id = self.resolve_workspace_id(account_subject).await?;
        let exists = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM facai.tasks WHERE workspace_id = $1 AND account_subject = $2 AND id = $3",
        )
        .bind(workspace_id)
        .bind(account_subject)
        .bind(task_id)
        .fetch_optional(&self.pool)
        .await?;

        if exists.is_none() {
            return Err(TaskStoreError::NotFound);
        }

        let safe_limit = limit.clamp(1, 100);
        let parsed = cursor.and_then(parse_cursor);

        let rows = if let Some((cursor_ts, cursor_id)) = parsed {
            sqlx::query(
                "SELECT id, task_id, actor_subject, activity_type, summary, created_at
                 FROM facai.task_activities
                 WHERE workspace_id = $1 AND task_id = $2
                   AND (created_at, id) < ($3, $4)
                 ORDER BY created_at DESC, id DESC
                 LIMIT $5",
            )
            .bind(workspace_id)
            .bind(task_id)
            .bind(cursor_ts)
            .bind(cursor_id)
            .bind(safe_limit + 1)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT id, task_id, actor_subject, activity_type, summary, created_at
                 FROM facai.task_activities
                 WHERE workspace_id = $1 AND task_id = $2
                 ORDER BY created_at DESC, id DESC
                 LIMIT $3",
            )
            .bind(workspace_id)
            .bind(task_id)
            .bind(safe_limit + 1)
            .fetch_all(&self.pool)
            .await?
        };

        let has_more = rows.len() as i64 > safe_limit;
        let items: Vec<TaskActivityRecord> = rows
            .into_iter()
            .take(safe_limit as usize)
            .map(|r| row_to_activity(&r))
            .collect::<Result<Vec<_>, _>>()?;

        let next_cursor = if has_more {
            items.last().map(|a| encode_cursor(a.created_at, a.id))
        } else {
            None
        };

        Ok(TaskActivityListResponse {
            items,
            next_cursor,
            has_more,
        })
    }

    pub async fn batch_lookup_links(
        &self,
        account_subject: &str,
        req: &BatchTaskLinksLookupRequest,
    ) -> Result<BatchTaskLinksLookupResponse, TaskStoreError> {
        let workspace_id = self.resolve_workspace_id(account_subject).await?;
        let refs: Vec<String> = req
            .entity_refs
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect::<HashSet<_>>()
            .into_iter()
            .take(200)
            .collect();

        if refs.is_empty() {
            return Ok(BatchTaskLinksLookupResponse { items: Vec::new() });
        }

        let source_filter = req
            .source_account_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let rows = sqlx::query(
            "SELECT l.entity_ref, t.id AS task_id, t.title, t.status, t.updated_at
             FROM facai.task_links l
             JOIN facai.tasks t ON t.workspace_id = l.workspace_id AND t.id = l.task_id
             WHERE l.workspace_id = $1
               AND t.account_subject = $2
               AND l.entity_type = $3
               AND l.entity_ref = ANY($4)
               AND ($5::text IS NULL OR l.source_account_ref = $5 OR l.source_account_ref = '')
             ORDER BY
               CASE WHEN t.status IN ('not_started', 'in_progress', 'waiting') THEN 0 ELSE 1 END ASC,
               t.updated_at DESC,
               t.id DESC",
        )
        .bind(workspace_id)
        .bind(account_subject)
        .bind(req.entity_type.as_str())
        .bind(&refs)
        .bind(source_filter)
        .fetch_all(&self.pool)
        .await?;

        let mut map: HashMap<String, LinkedTaskSummaryItem> = HashMap::new();
        for row in rows {
            let entity_ref: String = row.try_get("entity_ref")?;
            let task_id: Uuid = row.try_get("task_id")?;
            let title: String = row.try_get("title")?;
            let status_raw: String = row.try_get("status")?;
            let status = TaskStatus::from_db(&status_raw).unwrap_or(TaskStatus::NotStarted);

            let entry = map
                .entry(entity_ref.clone())
                .or_insert_with(|| LinkedTaskSummaryItem {
                    entity_ref,
                    open_count: 0,
                    total_count: 0,
                    primary_task_id: Some(task_id),
                    primary_task_title: Some(title),
                    primary_task_status: Some(status),
                });
            entry.total_count += 1;
            if status.is_open() {
                entry.open_count += 1;
            }
        }

        Ok(BatchTaskLinksLookupResponse {
            items: map.into_values().collect(),
        })
    }

    /// Executes a due reminder job atomically: re-reads authoritative task & reminder state,
    /// verifies status/revision/recipient, marks reminder triggered, and enqueues unified
    /// `NotificationKind::TaskReminder` (`NotificationTarget::TaskDetail`) in one DB transaction.
    pub async fn trigger_due_reminder(
        &self,
        payload: &TaskReminderJobPayload,
    ) -> Result<Option<Uuid>, TaskStoreError> {
        let mut tx = self.pool.begin().await?;

        let row = sqlx::query(
            "SELECT t.account_subject, t.title, t.status, t.customer_label, t.due_at,
                    r.id AS reminder_id, r.revision, r.status AS reminder_status,
                    r.recipient_subject, r.remind_at
             FROM facai.tasks t
             JOIN facai.task_reminders r ON r.workspace_id = t.workspace_id AND r.task_id = t.id
             WHERE t.workspace_id = $1 AND t.id = $2 AND r.id = $3
             FOR UPDATE OF r",
        )
        .bind(payload.workspace_id)
        .bind(payload.task_id)
        .bind(payload.reminder_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(row) = row else {
            tx.rollback().await?;
            return Ok(None);
        };

        let task_status_raw: String = row.try_get("status")?;
        let task_status = TaskStatus::from_db(&task_status_raw).unwrap_or(TaskStatus::NotStarted);
        let reminder_status_raw: String = row.try_get("reminder_status")?;
        let reminder_status = TaskReminderStatus::from_db(&reminder_status_raw)
            .unwrap_or(TaskReminderStatus::Cancelled);
        let current_revision: i32 = row.try_get("revision")?;
        let recipient_subject: String = row.try_get("recipient_subject")?;
        let account_subject: String = row.try_get("account_subject")?;
        let title: String = row.try_get("title")?;
        let customer_label: Option<String> = row.try_get("customer_label")?;

        if !task_status.is_open()
            || reminder_status != TaskReminderStatus::Scheduled
            || current_revision != payload.revision
            || recipient_subject != payload.recipient_subject
        {
            tx.rollback().await?;
            return Ok(None);
        }

        let updated = sqlx::query(
            "UPDATE facai.task_reminders
             SET status = 'triggered', triggered_at = now(), updated_at = now()
             WHERE workspace_id = $1 AND id = $2 AND revision = $3 AND status = 'scheduled'
             RETURNING id",
        )
        .bind(payload.workspace_id)
        .bind(payload.reminder_id)
        .bind(payload.revision)
        .fetch_optional(&mut *tx)
        .await?;

        if updated.is_none() {
            tx.rollback().await?;
            return Ok(None);
        }

        let target = NotificationTarget::TaskDetail {
            task_id: payload.task_id.to_string(),
        };
        let target_payload = serde_json::to_value(&target).unwrap_or_else(|_| json!({}));
        let event_key = format!(
            "task-reminder:{}:{}:{}:{}",
            payload.workspace_id, payload.task_id, payload.reminder_id, payload.revision
        );

        let event = NewNotificationEvent {
            event_key,
            kind: match NotificationKind::TaskReminder {
                NotificationKind::TaskReminder => "task_reminder".to_string(),
                NotificationKind::MailNew => "mail_new".to_string(),
                NotificationKind::ChatMessage => "chat_message".to_string(),
            },
            workspace_scope: payload.workspace_id.to_string(),
            recipient_subject: account_subject,
            source_account_id: "tasks".to_string(),
            channel: None,
            target_type: "task_detail".to_string(),
            target_payload,
            sender_label: customer_label,
            title_label: Some(title),
            preview_snippet: Some("任务到期提醒".to_string()),
        };

        let event_id = UnifiedNotificationStore::enqueue_event_within_tx(&mut tx, &event).await?;
        tx.commit().await?;

        if event_id.is_some() {
            let notif_queue = UnifiedNotificationStore::new(self.pool.clone()).job_queue();
            let _ = notif_queue.notify_due().await;
        }
        Ok(event_id)
    }

    async fn hydrate_tasks(
        &self,
        workspace_id: Uuid,
        tasks: &mut [TaskRecord],
    ) -> Result<(), TaskStoreError> {
        if tasks.is_empty() {
            return Ok(());
        }
        let ids: Vec<Uuid> = tasks.iter().map(|t| t.id).collect();
        let links_map = fetch_links_map(&self.pool, workspace_id, &ids).await?;
        let reminders_map = fetch_reminders_map(&self.pool, workspace_id, &ids).await?;

        for task in tasks.iter_mut() {
            if let Some(links) = links_map.get(&task.id) {
                task.links = links.clone();
            }
            if let Some(reminder) = reminders_map.get(&task.id) {
                task.reminder = Some(reminder.clone());
            }
        }
        Ok(())
    }
}

async fn resolve_workspace_id_tx(
    tx: &mut Transaction<'_, Postgres>,
    account_subject: &str,
) -> Result<Uuid, TaskStoreError> {
    let ws = sqlx::query_scalar::<_, Uuid>("SELECT facai.resolve_task_workspace_id($1)")
        .bind(account_subject)
        .fetch_one(&mut **tx)
        .await?;
    Ok(ws)
}

async fn fetch_task_by_id_tx(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: Uuid,
    account_subject: &str,
    task_id: Uuid,
) -> Result<Option<TaskRecord>, TaskStoreError> {
    let row = sqlx::query(
        "SELECT workspace_id, id, created_by, assignee, title, description,
                status, priority, action_type, origin_type, customer_label,
                order_ref, due_at, due_has_time, completed_at, cancelled_at,
                created_at, updated_at, version
         FROM facai.tasks
         WHERE workspace_id = $1 AND account_subject = $2 AND id = $3",
    )
    .bind(workspace_id)
    .bind(account_subject)
    .bind(task_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };

    let mut task = row_to_task_base(&row)?;

    let link_rows = sqlx::query(
        "SELECT id, task_id, entity_type, entity_ref, source_account_ref, label, subtitle, created_at
         FROM facai.task_links
         WHERE workspace_id = $1 AND task_id = $2
         ORDER BY created_at ASC, id ASC",
    )
    .bind(workspace_id)
    .bind(task_id)
    .fetch_all(&mut **tx)
    .await?;

    for lr in &link_rows {
        task.links.push(row_to_link(lr)?);
    }

    let rem_row = sqlx::query(
        "SELECT id, task_id, preset, remind_at, revision, status, recipient_subject,
                background_job_id, triggered_at, updated_at
         FROM facai.task_reminders
         WHERE workspace_id = $1 AND task_id = $2",
    )
    .bind(workspace_id)
    .bind(task_id)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some(rr) = rem_row {
        task.reminder = Some(row_to_reminder(&rr)?);
    }

    Ok(Some(task))
}

async fn insert_task_link_tx(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: Uuid,
    task_id: Uuid,
    input: &CreateTaskLinkInput,
) -> Result<(), TaskStoreError> {
    let entity_ref = input.entity_ref.trim();
    if entity_ref.is_empty() {
        return Err(TaskStoreError::Validation(
            "关联对象标识不能为空".to_string(),
        ));
    }
    let source_account_ref = input
        .source_account_ref
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let label = clean_optional_text(input.label.as_deref(), 240);
    let subtitle = clean_optional_text(input.subtitle.as_deref(), 240);

    sqlx::query(
        "INSERT INTO facai.task_links (
            workspace_id, task_id, entity_type, entity_ref, source_account_ref, label, subtitle
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (workspace_id, task_id, entity_type, source_account_ref, entity_ref)
         DO UPDATE SET label = COALESCE(excluded.label, facai.task_links.label),
                       subtitle = COALESCE(excluded.subtitle, facai.task_links.subtitle)",
    )
    .bind(workspace_id)
    .bind(task_id)
    .bind(input.entity_type.as_str())
    .bind(entity_ref)
    .bind(&source_account_ref)
    .bind(&label)
    .bind(&subtitle)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn insert_activity_tx(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: Uuid,
    task_id: Uuid,
    actor_subject: &str,
    activity_type: TaskActivityType,
    summary: &str,
) -> Result<TaskActivityRecord, TaskStoreError> {
    let row = sqlx::query(
        "INSERT INTO facai.task_activities (workspace_id, task_id, actor_subject, activity_type, summary)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING id, task_id, actor_subject, activity_type, summary, created_at",
    )
    .bind(workspace_id)
    .bind(task_id)
    .bind(actor_subject)
    .bind(activity_type.as_str())
    .bind(summary.trim())
    .fetch_one(&mut **tx)
    .await?;

    row_to_activity(&row)
}

async fn upsert_reminder_tx(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: Uuid,
    task_id: Uuid,
    account_subject: &str,
    due_at: Option<DateTime<Utc>>,
    input: &UpsertTaskReminderInput,
) -> Result<TaskReminderRecord, TaskStoreError> {
    let remind_at = compute_reminder_time(input.preset, due_at, input.remind_at)
        .map_err(|e| TaskStoreError::Validation(e.to_string()))?
        .ok_or_else(|| TaskStoreError::Validation("提醒时间不能为空".to_string()))?;

    let recipient = clean_optional_text(input.recipient_subject.as_deref(), 200)
        .unwrap_or_else(|| account_subject.to_string());

    // Cancel any previous scheduled background job first.
    let old_job_id = sqlx::query_scalar::<_, Option<Uuid>>(
        "SELECT background_job_id FROM facai.task_reminders
         WHERE workspace_id = $1 AND task_id = $2",
    )
    .bind(workspace_id)
    .bind(task_id)
    .fetch_optional(&mut **tx)
    .await?
    .flatten();

    if let Some(job_id) = old_job_id {
        cancel_background_job_tx(tx, job_id).await?;
    }

    let row = sqlx::query(
        "INSERT INTO facai.task_reminders (
            workspace_id, task_id, recipient_subject, preset, remind_at, revision, status
         ) VALUES ($1,$2,$3,$4,$5,1,'scheduled')
         ON CONFLICT (workspace_id, task_id) DO UPDATE
           SET recipient_subject = excluded.recipient_subject,
               preset = excluded.preset,
               remind_at = excluded.remind_at,
               revision = facai.task_reminders.revision + 1,
               status = 'scheduled',
               triggered_at = NULL,
               updated_at = now()
         RETURNING id, task_id, preset, remind_at, revision, status, recipient_subject,
                   background_job_id, triggered_at, updated_at",
    )
    .bind(workspace_id)
    .bind(task_id)
    .bind(&recipient)
    .bind(input.preset.as_str())
    .bind(remind_at)
    .fetch_one(&mut **tx)
    .await?;

    let reminder_id: Uuid = row.try_get("id")?;
    let revision: i32 = row.try_get("revision")?;

    let job_payload = serde_json::to_value(TaskReminderJobPayload {
        workspace_id,
        task_id,
        reminder_id,
        revision,
        recipient_subject: recipient.clone(),
    })
    .unwrap_or_else(|_| json!({}));

    let dedupe_key =
        format!("task-reminder:{workspace_id}:{task_id}:{reminder_id}:{revision}:{recipient}");
    let subject_ref = task_id.to_string();

    let job_id: Uuid = insert_job(remind_at)
        .bind(SYSTEM_WORKSPACE_ID)
        .bind(TASK_REMINDER_QUEUE)
        .bind(TASK_REMINDER_JOB_TYPE)
        .bind(&subject_ref)
        .bind(&dedupe_key)
        .bind(5_i16)
        .bind(&job_payload)
        .fetch_one(&mut **tx)
        .await?
        .try_get("id")?;

    sqlx::query(
        "UPDATE facai.task_reminders
         SET background_job_id = $3, updated_at = now()
         WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(reminder_id)
    .bind(job_id)
    .execute(&mut **tx)
    .await?;

    let mut record = row_to_reminder(&row)?;
    record.background_job_id = Some(job_id);
    Ok(record)
}

async fn cancel_scheduled_reminder_tx(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: Uuid,
    task_id: Uuid,
) -> Result<(), TaskStoreError> {
    let row = sqlx::query(
        "UPDATE facai.task_reminders
         SET status = 'cancelled', revision = revision + 1, updated_at = now()
         WHERE workspace_id = $1 AND task_id = $2 AND status = 'scheduled'
         RETURNING background_job_id",
    )
    .bind(workspace_id)
    .bind(task_id)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some(row) = row {
        let job_id: Option<Uuid> = row.try_get("background_job_id")?;
        if let Some(job_id) = job_id {
            cancel_background_job_tx(tx, job_id).await?;
        }
    }
    Ok(())
}

async fn cancel_background_job_tx(
    tx: &mut Transaction<'_, Postgres>,
    job_id: Uuid,
) -> Result<(), TaskStoreError> {
    sqlx::query(
        "UPDATE facai.background_jobs
         SET status = 'cancelled',
             lease_token = NULL,
             lease_until = NULL,
             updated_at = now()
         WHERE workspace_id = $1
           AND queue = $2
           AND id = $3
           AND status = 'pending'",
    )
    .bind(SYSTEM_WORKSPACE_ID)
    .bind(TASK_REMINDER_QUEUE)
    .bind(job_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn fetch_links_map(
    pool: &PgPool,
    workspace_id: Uuid,
    task_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<TaskLinkRecord>>, TaskStoreError> {
    let rows = sqlx::query(
        "SELECT id, task_id, entity_type, entity_ref, source_account_ref, label, subtitle, created_at
         FROM facai.task_links
         WHERE workspace_id = $1 AND task_id = ANY($2)
         ORDER BY created_at ASC, id ASC",
    )
    .bind(workspace_id)
    .bind(task_ids)
    .fetch_all(pool)
    .await?;

    let mut map: HashMap<Uuid, Vec<TaskLinkRecord>> = HashMap::new();
    for row in &rows {
        let task_id: Uuid = row.try_get("task_id")?;
        map.entry(task_id).or_default().push(row_to_link(row)?);
    }
    Ok(map)
}

async fn fetch_reminders_map(
    pool: &PgPool,
    workspace_id: Uuid,
    task_ids: &[Uuid],
) -> Result<HashMap<Uuid, TaskReminderRecord>, TaskStoreError> {
    let rows = sqlx::query(
        "SELECT id, task_id, preset, remind_at, revision, status, recipient_subject,
                background_job_id, triggered_at, updated_at
         FROM facai.task_reminders
         WHERE workspace_id = $1 AND task_id = ANY($2)",
    )
    .bind(workspace_id)
    .bind(task_ids)
    .fetch_all(pool)
    .await?;

    let mut map = HashMap::new();
    for row in &rows {
        let task_id: Uuid = row.try_get("task_id")?;
        map.insert(task_id, row_to_reminder(row)?);
    }
    Ok(map)
}

fn row_to_task_base(row: &PgRow) -> Result<TaskRecord, TaskStoreError> {
    let status_raw: String = row.try_get("status")?;
    let priority_raw: String = row.try_get("priority")?;
    let action_raw: String = row.try_get("action_type")?;
    let origin_raw: String = row.try_get("origin_type")?;

    Ok(TaskRecord {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        created_by: row.try_get("created_by")?,
        assignee: row.try_get("assignee")?,
        title: row.try_get("title")?,
        description: row.try_get("description")?,
        status: TaskStatus::from_db(&status_raw).unwrap_or(TaskStatus::NotStarted),
        priority: TaskPriority::from_db(&priority_raw).unwrap_or(TaskPriority::Normal),
        action_type: TaskActionType::from_db(&action_raw).unwrap_or(TaskActionType::Internal),
        origin_type: TaskOriginType::from_db(&origin_raw).unwrap_or(TaskOriginType::Manual),
        customer_label: row.try_get("customer_label")?,
        order_ref: row.try_get("order_ref")?,
        due_at: row.try_get("due_at")?,
        due_has_time: row.try_get("due_has_time")?,
        completed_at: row.try_get("completed_at")?,
        cancelled_at: row.try_get("cancelled_at")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        version: row.try_get("version")?,
        links: Vec::new(),
        reminder: None,
    })
}

fn row_to_link(row: &PgRow) -> Result<TaskLinkRecord, TaskStoreError> {
    let entity_raw: String = row.try_get("entity_type")?;
    Ok(TaskLinkRecord {
        id: row.try_get("id")?,
        entity_type: TaskLinkEntityType::from_db(&entity_raw)
            .unwrap_or(TaskLinkEntityType::Customer),
        entity_ref: row.try_get("entity_ref")?,
        source_account_ref: row.try_get("source_account_ref")?,
        label: row.try_get("label")?,
        subtitle: row.try_get("subtitle")?,
        created_at: row.try_get("created_at")?,
    })
}

fn row_to_reminder(row: &PgRow) -> Result<TaskReminderRecord, TaskStoreError> {
    let preset_raw: String = row.try_get("preset")?;
    let status_raw: String = row.try_get("status")?;
    Ok(TaskReminderRecord {
        id: row.try_get("id")?,
        preset: TaskReminderPreset::from_db(&preset_raw).unwrap_or(TaskReminderPreset::Custom),
        remind_at: row.try_get("remind_at")?,
        revision: row.try_get("revision")?,
        status: TaskReminderStatus::from_db(&status_raw).unwrap_or(TaskReminderStatus::Scheduled),
        recipient_subject: row.try_get("recipient_subject")?,
        background_job_id: row.try_get("background_job_id")?,
        triggered_at: row.try_get("triggered_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn row_to_activity(row: &PgRow) -> Result<TaskActivityRecord, TaskStoreError> {
    let type_raw: String = row.try_get("activity_type")?;
    Ok(TaskActivityRecord {
        id: row.try_get("id")?,
        task_id: row.try_get("task_id")?,
        actor_subject: row.try_get("actor_subject")?,
        activity_type: TaskActivityType::from_db(&type_raw)
            .unwrap_or(TaskActivityType::TaskUpdated),
        summary: row.try_get("summary")?,
        created_at: row.try_get("created_at")?,
    })
}

fn resolve_terminal_timestamps(
    from: TaskStatus,
    to: TaskStatus,
    current_completed: Option<DateTime<Utc>>,
    current_cancelled: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> (Option<DateTime<Utc>>, Option<DateTime<Utc>>) {
    if from == to {
        return (current_completed, current_cancelled);
    }
    match to {
        TaskStatus::Completed => (Some(now), None),
        TaskStatus::Cancelled => (None, Some(now)),
        TaskStatus::NotStarted | TaskStatus::InProgress | TaskStatus::Waiting => (None, None),
    }
}

fn status_change_activity_type(from: TaskStatus, to: TaskStatus) -> TaskActivityType {
    if from.is_terminal() && to.is_open() {
        TaskActivityType::Reopened
    } else if to == TaskStatus::Completed {
        TaskActivityType::Completed
    } else if to == TaskStatus::Cancelled {
        TaskActivityType::Cancelled
    } else {
        TaskActivityType::StatusChanged
    }
}

fn status_label_zh(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::NotStarted => "未开始",
        TaskStatus::InProgress => "进行中",
        TaskStatus::Waiting => "待确认",
        TaskStatus::Completed => "已完成",
        TaskStatus::Cancelled => "已取消",
    }
}

fn priority_label_zh(priority: TaskPriority) -> &'static str {
    match priority {
        TaskPriority::Low => "低",
        TaskPriority::Normal => "普通",
        TaskPriority::High => "高",
        TaskPriority::Urgent => "紧急",
    }
}

fn clean_optional_text(raw: Option<&str>, max_chars: usize) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(max_chars).collect())
}

fn escape_like(input: &str) -> String {
    input
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn encode_cursor(ts: DateTime<Utc>, id: Uuid) -> String {
    format!("{},{}", ts.timestamp_micros(), id)
}

fn parse_cursor(raw: &str) -> Option<(DateTime<Utc>, Uuid)> {
    let (ts_str, id_str) = raw.split_once(',')?;
    let micros = ts_str.parse::<i64>().ok()?;
    let ts = DateTime::<Utc>::from_timestamp_micros(micros)?;
    let id = Uuid::parse_str(id_str).ok()?;
    Some((ts, id))
}
