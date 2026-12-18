use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::jobs::{BackgroundJobQueue, INSERT_BACKGROUND_JOB_SQL, SYSTEM_WORKSPACE_ID};
use crate::pool::DbError;

pub const NOTIFICATION_QUEUE: &str = "notifications";
pub const NOTIFICATION_JOB_TYPE: &str = "deliver_notification";

#[derive(Debug, Clone)]
pub struct NewNotificationEvent {
    pub event_key: String,
    pub kind: String,
    pub workspace_scope: String,
    pub recipient_subject: String,
    pub source_account_id: String,
    pub channel: Option<String>,
    pub target_type: String,
    pub target_payload: Value,
    pub sender_label: Option<String>,
    pub title_label: Option<String>,
    pub preview_snippet: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StoredNotificationEvent {
    pub id: Uuid,
    pub event_key: String,
    pub kind: String,
    pub workspace_scope: String,
    pub recipient_subject: String,
    pub source_account_id: String,
    pub channel: Option<String>,
    pub target_type: String,
    pub target_payload: Value,
    pub sender_label: Option<String>,
    pub title_label: Option<String>,
    pub preview_snippet: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct NotificationTargetDevice {
    pub device_id: Uuid,
    pub encrypted_subscription: String,
    pub time_zone: String,
    pub browser_notifications_enabled: bool,
    pub mail_notifications_enabled: bool,
    pub chat_notifications_enabled: bool,
    pub task_notifications_enabled: bool,
    pub mail_notification_scope: String,
    pub mail_notification_preview: bool,
    pub quiet_now: bool,
}

#[derive(Clone)]
pub struct UnifiedNotificationStore {
    pool: PgPool,
}

impl UnifiedNotificationStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub fn job_queue(&self) -> BackgroundJobQueue {
        BackgroundJobQueue::new(self.pool.clone(), SYSTEM_WORKSPACE_ID, NOTIFICATION_QUEUE)
            .expect("valid notification queue")
    }

    pub async fn enqueue_event_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        event: &NewNotificationEvent,
    ) -> Result<Option<Uuid>, DbError> {
        let row = sqlx::query(
            "INSERT INTO facai.notification_events (
                event_key, kind, workspace_scope, recipient_subject, source_account_id,
                channel, target_type, target_payload, sender_label, title_label, preview_snippet
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (event_key) DO NOTHING
             RETURNING id",
        )
        .bind(&event.event_key)
        .bind(&event.kind)
        .bind(&event.workspace_scope)
        .bind(&event.recipient_subject)
        .bind(&event.source_account_id)
        .bind(&event.channel)
        .bind(&event.target_type)
        .bind(&event.target_payload)
        .bind(&event.sender_label)
        .bind(&event.title_label)
        .bind(&event.preview_snippet)
        .fetch_optional(&mut **tx)
        .await?;

        let Some(inserted) = row else {
            return Ok(None);
        };
        let event_id: Uuid = inserted.try_get("id")?;
        let job_payload = json!({ "eventId": event_id });
        let subject_ref = event_id.to_string();

        sqlx::query(INSERT_BACKGROUND_JOB_SQL)
            .bind(SYSTEM_WORKSPACE_ID)
            .bind(NOTIFICATION_QUEUE)
            .bind(NOTIFICATION_JOB_TYPE)
            .bind(&subject_ref)
            .bind(&event.event_key)
            .bind(chrono::Utc::now())
            .bind(5_i16)
            .bind(&job_payload)
            .fetch_one(&mut **tx)
            .await?;

        Ok(Some(event_id))
    }

    /// Atomically persists the notification event (idempotently by `event_key`) and
    /// enqueues its durable delivery job in `facai.background_jobs` within one transaction,
    /// eliminating any silent gap between event storage and background queuing.
    pub async fn enqueue_event_tx(
        &self,
        event: &NewNotificationEvent,
    ) -> Result<Option<Uuid>, DbError> {
        let mut tx = self.pool.begin().await?;
        let Some(event_id) = Self::enqueue_event_within_tx(&mut tx, event).await? else {
            tx.rollback().await?;
            return Ok(None);
        };
        tx.commit().await?;
        let _ = self.job_queue().notify_due().await;
        Ok(Some(event_id))
    }

    pub async fn read_event(
        &self,
        event_id: Uuid,
    ) -> Result<Option<StoredNotificationEvent>, DbError> {
        let row = sqlx::query(
            "SELECT id, event_key, kind, workspace_scope, recipient_subject, source_account_id,
                    channel, target_type, target_payload, sender_label, title_label, preview_snippet,
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at
             FROM facai.notification_events
             WHERE id = $1",
        )
        .bind(event_id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(|r| {
            Ok(StoredNotificationEvent {
                id: r.try_get("id")?,
                event_key: r.try_get("event_key")?,
                kind: r.try_get("kind")?,
                workspace_scope: r.try_get("workspace_scope")?,
                recipient_subject: r.try_get("recipient_subject")?,
                source_account_id: r.try_get("source_account_id")?,
                channel: r.try_get("channel")?,
                target_type: r.try_get("target_type")?,
                target_payload: r.try_get("target_payload")?,
                sender_label: r.try_get("sender_label")?,
                title_label: r.try_get("title_label")?,
                preview_snippet: r.try_get("preview_snippet")?,
                created_at: r.try_get("created_at")?,
            })
        })
        .transpose()
    }

    pub async fn list_pending_targets(
        &self,
        event_id: Uuid,
        recipient_subject: &str,
    ) -> Result<Vec<NotificationTargetDevice>, DbError> {
        let v2_res = sqlx::query(
            "SELECT target.*
             FROM facai.list_notification_targets_v2($1) AS target
             WHERE NOT EXISTS (
                 SELECT 1 FROM facai.notification_deliveries AS delivery
                 WHERE delivery.event_id = $2 AND delivery.device_id = target.device_id
                   AND delivery.status IN ('foreground_sent', 'push_sent', 'suppressed', 'gone')
             )",
        )
        .bind(recipient_subject)
        .bind(event_id)
        .fetch_all(&self.pool)
        .await;

        let rows = match v2_res {
            Ok(rows) => rows,
            Err(sqlx::Error::Database(db_err))
                if matches!(db_err.code().as_deref(), Some("42883" | "42501")) =>
            {
                sqlx::query(
                    "SELECT target.*
                     FROM facai.list_notification_targets($1) AS target
                     WHERE NOT EXISTS (
                         SELECT 1 FROM facai.notification_deliveries AS delivery
                         WHERE delivery.event_id = $2 AND delivery.device_id = target.device_id
                           AND delivery.status IN ('foreground_sent', 'push_sent', 'suppressed', 'gone')
                     )",
                )
                .bind(recipient_subject)
                .bind(event_id)
                .fetch_all(&self.pool)
                .await?
            }
            Err(err) => return Err(DbError::Sqlx(err)),
        };

        rows.into_iter()
            .map(|r| {
                Ok(NotificationTargetDevice {
                    device_id: r.try_get("device_id")?,
                    encrypted_subscription: r.try_get("encrypted_subscription")?,
                    time_zone: r.try_get("time_zone")?,
                    browser_notifications_enabled: r.try_get("browser_notifications_enabled")?,
                    mail_notifications_enabled: r.try_get("mail_notifications_enabled")?,
                    chat_notifications_enabled: r.try_get("chat_notifications_enabled")?,
                    task_notifications_enabled: r
                        .try_get::<Option<bool>, _>("task_notifications_enabled")
                        .ok()
                        .flatten()
                        .unwrap_or(true),
                    mail_notification_scope: r.try_get("mail_notification_scope")?,
                    mail_notification_preview: r.try_get("mail_notification_preview")?,
                    quiet_now: r.try_get("quiet_now")?,
                })
            })
            .collect()
    }

    pub async fn record_delivery(
        &self,
        event_id: Uuid,
        device_id: Uuid,
        status: &str,
        attempts: i16,
        last_error: Option<&str>,
    ) -> Result<(), DbError> {
        sqlx::query(
            "INSERT INTO facai.notification_deliveries (event_id, device_id, status, attempts, last_error, updated_at)
             VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (event_id, device_id) DO UPDATE
               SET status = excluded.status,
                   attempts = GREATEST(facai.notification_deliveries.attempts, excluded.attempts),
                   last_error = excluded.last_error,
                   updated_at = now()",
        )
        .bind(event_id)
        .bind(device_id)
        .bind(status)
        .bind(attempts)
        .bind(last_error)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn remove_device(&self, device_id: Uuid) -> Result<(), DbError> {
        sqlx::query("SELECT facai.remove_notification_device($1)")
            .bind(device_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn prune(&self) -> Result<(), DbError> {
        sqlx::query(
            "DELETE FROM facai.notification_events WHERE created_at < now() - interval '14 days'",
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}
