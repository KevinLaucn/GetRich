use getrich_core::contracts::MailPreferences;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use std::collections::HashSet;
use uuid::Uuid;

use crate::account::AccountMailPreferencesStore;
use crate::jobs::{BackgroundJobQueue, INSERT_BACKGROUND_JOB_SQL, SYSTEM_WORKSPACE_ID};
use crate::pool::DbError;

pub const NOTIFICATION_QUEUE: &str = "notifications";
pub const NOTIFICATION_JOB_TYPE: &str = "deliver_notification";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeliveryReservation {
    Selected,
    AlreadyDelivered,
    Busy,
}

pub struct MailNotificationQueueHealth {
    pub queued: i64,
    pub oldest_due_at: Option<chrono::DateTime<chrono::Utc>>,
    pub failed_jobs_7d: i64,
    pub processed_without_delivery_7d: i64,
    pub foreground_acknowledged_7d: i64,
    pub push_service_accepted_7d: i64,
    pub active_subscriptions: i64,
}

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
    pub(crate) pool: PgPool,
}

impl UnifiedNotificationStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Stale normalized chat deliveries must not expose a previously authorized
    /// account's preview after that connection was disabled or reauthorized.
    pub async fn chat_generation_current(
        &self,
        connection_id: Uuid,
        generation: Uuid,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM facai.chat_connections
             WHERE connection_id=$1 AND auth_generation=$2 AND enabled
               AND ((authorization_state='authorized' AND connection_state IN ('connected','pending_verification'))
                    OR (provider='meta' AND authorization_state='expired'
                        AND connection_state<>'disabled')))",
        )
        .bind(connection_id)
        .bind(generation)
        .fetch_one(&self.pool)
        .await?)
    }

    /// The authoritative configuration revision is required even when a
    /// projection exists: an upgrade/recovery may not yet have reconciled it.
    /// A legacy account without a projection is still fenced by that exact
    /// revision. Conservatively suppress a notice queued before a config edit.
    pub async fn zernio_notification_current(
        &self,
        revision: Uuid,
        account_id: &str,
        channel: &str,
        projection: Option<(Uuid, Uuid)>,
    ) -> Result<bool, DbError> {
        if let Some((connection_id, generation)) = projection {
            Ok(sqlx::query_scalar(
              "SELECT EXISTS(SELECT 1 FROM facai.chat_connections c
               JOIN facai.workspaces w ON w.id=c.workspace_id AND w.slug='studio'
               WHERE c.connection_id=$1 AND c.auth_generation=$2 AND c.provider='zernio'
                 AND c.provider_integration_ref='zernio' AND c.provider_account_id=$3 AND c.channel=$4
                 AND c.enabled AND c.authorization_state='authorized' AND c.connection_state='connected'
                 AND EXISTS (SELECT 1 FROM facai.integration_settings WHERE provider='zernio' AND revision=$5))",
            ).bind(connection_id).bind(generation).bind(account_id).bind(channel).bind(revision).fetch_one(&self.pool).await?)
        } else {
            Ok(sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM facai.integration_settings WHERE provider='zernio' AND revision=$1)",
            ).bind(revision).fetch_one(&self.pool).await?)
        }
    }

    pub fn job_queue(&self) -> BackgroundJobQueue {
        BackgroundJobQueue::new(self.pool.clone(), SYSTEM_WORKSPACE_ID, NOTIFICATION_QUEUE)
            .expect("valid notification queue")
    }

    pub async fn enqueue_event_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        event: &NewNotificationEvent,
    ) -> Result<Option<Uuid>, DbError> {
        Self::enqueue_at(tx, event, None).await
    }

    pub(crate) async fn enqueue_at(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        event: &NewNotificationEvent,
        occurred_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<Option<Uuid>, DbError> {
        let row = sqlx::query(
            "INSERT INTO facai.notification_events (
                event_key, kind, workspace_scope, recipient_subject, source_account_id,
                channel, target_type, target_payload, sender_label, title_label, preview_snippet, created_at
             ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($15,now())
             WHERE NOT EXISTS (
               SELECT 1 FROM facai.background_jobs
               WHERE workspace_id=$12 AND queue=$13 AND job_type=$14 AND dedupe_key=$1
             )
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
        // Terminal delivery jobs outlive the preview/event retention window;
        // their dedupe key remains the durable proof a notice was already queued.
        .bind(SYSTEM_WORKSPACE_ID)
        .bind(NOTIFICATION_QUEUE)
        .bind(NOTIFICATION_JOB_TYPE)
        .bind(occurred_at)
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

    /// Drain only new terminal send transitions for the current owner and
    /// integration. Acknowledge the durable marker in the same transaction
    /// that persists its notification and queues delivery.
    pub async fn enqueue_mail_failure_notices(
        &self,
        owner_scope: &str,
        app_id: &str,
        region: &str,
        build_event: impl Fn(Uuid) -> NewNotificationEvent,
    ) -> Result<usize, DbError> {
        let mut tx = self.pool.begin().await?;
        let jobs = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM facai.background_jobs
             WHERE workspace_id = $1 AND queue = 'mail_send' AND job_type = 'mail.send'
               AND status = 'failed' AND mail_failure_notice_pending
               AND payload->>'owner_scope' = $2 AND payload->>'app_id' = $3
               AND payload->>'region' = $4
             ORDER BY updated_at, id LIMIT 20 FOR UPDATE SKIP LOCKED",
        )
        .bind(SYSTEM_WORKSPACE_ID)
        .bind(owner_scope)
        .bind(app_id)
        .bind(region)
        .fetch_all(&mut *tx)
        .await?;
        if jobs.is_empty() {
            return Ok(0);
        }
        for &id in &jobs {
            Self::enqueue_event_within_tx(&mut tx, &build_event(id)).await?;
        }
        sqlx::query(
            "UPDATE facai.background_jobs SET mail_failure_notice_pending = false
             WHERE id = ANY($1)",
        )
        .bind(&jobs)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        let _ = self.job_queue().notify_due().await;
        Ok(jobs.len())
    }

    /// Terminal mailbox mutations can finish long after the HTTP caller has
    /// gone away. Persist the user's failure notice and consume the marker in
    /// the same transaction; a crash or retry cannot silently lose the notice.
    pub async fn enqueue_mail_mutation_failure_notices(
        &self,
        owner_scope: &str,
        build_event: impl Fn(Uuid, Option<Uuid>) -> NewNotificationEvent,
    ) -> Result<usize, DbError> {
        let mut tx = self.pool.begin().await?;
        let jobs = sqlx::query(
            "SELECT id, payload->>'threadRef' AS thread_ref FROM facai.background_jobs
             WHERE workspace_id=$1 AND queue='mail_mutations' AND job_type='mail.mutate'
               AND status IN ('failed','blocked') AND payload->>'ownerScope'=$2
               AND payload->>'noticeEmitted' IS DISTINCT FROM 'true'
             ORDER BY updated_at,id LIMIT 20 FOR UPDATE SKIP LOCKED",
        )
        .bind(SYSTEM_WORKSPACE_ID)
        .bind(owner_scope)
        .fetch_all(&mut *tx)
        .await?;
        if jobs.is_empty() {
            return Ok(0);
        }
        let mut ids = Vec::with_capacity(jobs.len());
        for job in &jobs {
            let id: Uuid = job.try_get("id")?;
            let thread = job
                .try_get::<Option<String>, _>("thread_ref")?
                .and_then(|value| Uuid::parse_str(&value).ok());
            Self::enqueue_event_within_tx(&mut tx, &build_event(id, thread)).await?;
            ids.push(id);
        }
        sqlx::query(
            "UPDATE facai.background_jobs SET payload=jsonb_set(payload,'{noticeEmitted}','true'::jsonb,true)
             WHERE workspace_id=$1 AND queue='mail_mutations' AND id=ANY($2)"
        ).bind(SYSTEM_WORKSPACE_ID).bind(&ids).execute(&mut *tx).await?;
        tx.commit().await?;
        let _ = self.job_queue().notify_due().await;
        Ok(ids.len())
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

    /// Read the user's current settings even for clients without a Web Push
    /// subscription. Only the device time zone comes from the polling client.
    pub async fn online_preferences(
        &self,
        subject: &str,
        zones: &[String],
    ) -> Result<(MailPreferences, Option<HashSet<String>>), DbError> {
        let prefs = AccountMailPreferencesStore::new(self.pool.clone())
            .read(subject)
            .await?;
        let start = &prefs.quiet_hours_start;
        let end = &prefs.quiet_hours_end;
        if !prefs.quiet_hours_enabled || start == end {
            return Ok((prefs, None));
        }
        // A name unknown to PostgreSQL is excluded rather than bypassing DND.
        let awake = sqlx::query_scalar::<_, String>(
            "SELECT name FROM (
               SELECT name, to_char(now() AT TIME ZONE name,'HH24:MI') AS local_time
               FROM pg_catalog.pg_timezone_names WHERE name = ANY($1)
             ) AS clocks WHERE CASE WHEN $2::text < $3::text
               THEN local_time < $2 OR local_time >= $3
               ELSE local_time >= $3 AND local_time < $2 END",
        )
        .bind(zones)
        .bind(start)
        .bind(end)
        .fetch_all(&self.pool)
        .await?;
        Ok((prefs, Some(awake.into_iter().collect())))
    }

    /// Serialise selection on the immutable event, including when a queue lease
    /// expires. The transaction always ends before waiting on a network peer.
    pub async fn reserve_delivery(
        &self,
        event_id: Uuid,
        device_id: Uuid,
        attempt: i16,
        confirmed: bool,
    ) -> Result<DeliveryReservation, DbError> {
        self.reserve_attempt(event_id, device_id, attempt, confirmed, !confirmed)
            .await
    }

    pub async fn reserve_legacy_stream(
        &self,
        event_id: Uuid,
        device_id: Uuid,
        attempt: i16,
    ) -> Result<DeliveryReservation, DbError> {
        self.reserve_attempt(event_id, device_id, attempt, false, false)
            .await
    }

    async fn reserve_attempt(
        &self,
        event_id: Uuid,
        device_id: Uuid,
        attempt: i16,
        confirmed: bool,
        push: bool,
    ) -> Result<DeliveryReservation, DbError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT id FROM facai.notification_events WHERE id=$1 FOR UPDATE")
            .bind(event_id)
            .fetch_one(&mut *tx)
            .await?;
        // The target list is only a snapshot. Recheck the pin under the same
        // event lock that decides a winner, including an expired worker lease.
        let delivered = sqlx::query_scalar::<_, bool>(
            "SELECT status IN ('foreground_sent','push_sent') AS delivered
             FROM facai.notification_deliveries WHERE event_id=$1
              AND (status IN ('foreground_sent','push_sent')
                OR (status='pending' AND updated_at > clock_timestamp() - interval '120 seconds')
                OR ((status='pending' OR last_error='push_delivery_retry')
                    AND (NOT $4 OR device_id <> $2 OR attempts >= $3)))
              ORDER BY delivered DESC LIMIT 1",
        )
        .bind(event_id)
        .bind(device_id)
        .bind(attempt)
        .bind(push)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(delivered) = delivered {
            tx.commit().await?;
            return Ok(if delivered {
                DeliveryReservation::AlreadyDelivered
            } else {
                DeliveryReservation::Busy
            });
        }
        let result = sqlx::query(
            "INSERT INTO facai.notification_deliveries (event_id,device_id,status,attempts)
             VALUES ($1,$2,$3,$4)
             ON CONFLICT (event_id,device_id) DO UPDATE SET
                 status=excluded.status, attempts=excluded.attempts,
                 last_error=CASE WHEN facai.notification_deliveries.status='pending'
                      OR facai.notification_deliveries.last_error='push_delivery_retry'
                      THEN 'push_delivery_retry' END,
                 updated_at=clock_timestamp()
             WHERE facai.notification_deliveries.attempts <= excluded.attempts
               AND facai.notification_deliveries.status IN ('pending','failed')",
        )
        .bind(event_id)
        .bind(device_id)
        .bind(if confirmed {
            "foreground_sent"
        } else {
            "pending"
        })
        .bind(attempt)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(if result.rows_affected() == 1 {
            DeliveryReservation::Selected
        } else {
            DeliveryReservation::Busy
        })
    }

    /// A timeout after submitting Web Push is ambiguous. Retry the same device
    /// and notification ID so its worker's durable receipt can suppress repeats.
    pub async fn retry_device(&self, event_id: Uuid) -> Result<Option<Uuid>, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT device_id FROM facai.notification_deliveries WHERE event_id=$1
               AND (status='pending' OR last_error='push_delivery_retry')
             ORDER BY updated_at DESC LIMIT 1",
        )
        .bind(event_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Only for a local one-shot claim whose decision channel was dropped
    /// before the positive answer could be sent. Never release on HTTP timeout.
    pub async fn release_unclaimed_offer(
        &self,
        event_id: Uuid,
        waiter_id: Uuid,
        attempt: i16,
    ) -> Result<(), DbError> {
        sqlx::query(
            "DELETE FROM facai.notification_deliveries
             WHERE event_id=$1 AND device_id=$2 AND attempts=$3 AND status='foreground_sent'",
        )
        .bind(event_id)
        .bind(waiter_id)
        .bind(attempt)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn record_delivery(
        &self,
        event_id: Uuid,
        device_id: Uuid,
        status: &str,
        attempts: i16,
        last_error: Option<&str>,
    ) -> Result<(), DbError> {
        // A stale result must not overwrite another attempt or a confirmed
        // winner. A later 410 does not disprove acceptance of the first POST.
        sqlx::query(
            "UPDATE facai.notification_deliveries
             SET status=$3, updated_at=clock_timestamp(),
                 last_error=CASE WHEN last_error='push_delivery_retry' AND $3 <> 'push_sent'
                     THEN last_error ELSE $5 END
             WHERE event_id=$1 AND device_id=$2 AND attempts=$4 AND status='pending'",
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

    pub async fn has_acknowledged_or_accepted_delivery(
        &self,
        event_id: Uuid,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (
               SELECT 1 FROM facai.notification_deliveries
               WHERE event_id = $1 AND status IN ('foreground_sent','push_sent')
             )",
        )
        .bind(event_id)
        .fetch_one(&self.pool)
        .await?)
    }

    pub async fn mail_health(
        &self,
        workspace_scope: &str,
        recipient_subject: &str,
    ) -> Result<MailNotificationQueueHealth, DbError> {
        use chrono::{DateTime, Utc};
        let (queued, oldest_due_at, failed_jobs_7d, processed_without_delivery_7d,
             foreground_acknowledged_7d, push_service_accepted_7d) =
            sqlx::query_as::<_, (i64, Option<DateTime<Utc>>, i64, i64, i64, i64)>(
                "WITH owned AS MATERIALIZED (
                   SELECT e.id, j.status, j.next_run_at, j.lease_until, j.updated_at
                   FROM facai.notification_events e
                   JOIN facai.background_jobs j
                     ON (j.workspace_id,j.queue,j.job_type,j.dedupe_key) =
                       ($1,'notifications','deliver_notification',e.event_key)
                   WHERE e.kind='mail_new' AND e.workspace_scope=$2 AND e.recipient_subject=$3
                     AND (e.target_payload->>'opened') IS DISTINCT FROM 'true'
                 ), device_outcomes AS (
                   SELECT
                     count(*) FILTER (WHERE d.status='foreground_sent') AS as_ack,
                     count(*) FILTER (WHERE d.status='push_sent') AS as_accepted
                   FROM owned o JOIN facai.notification_deliveries d ON d.event_id=o.id
                   WHERE d.updated_at >= statement_timestamp() - interval '7 days'
                 )
                 SELECT count(*) FILTER (WHERE status IN ('pending','running')),
                   min(CASE WHEN status='pending' AND next_run_at <= statement_timestamp()
                              THEN next_run_at
                            WHEN status='running' AND (lease_until IS NULL OR lease_until <= statement_timestamp())
                              THEN coalesce(lease_until,updated_at) END),
                   count(*) FILTER (WHERE status='failed' AND updated_at >= statement_timestamp() - interval '7 days'),
                   count(*) FILTER (WHERE status='succeeded' AND updated_at >= statement_timestamp() - interval '7 days'
                     AND NOT EXISTS (SELECT 1 FROM facai.notification_deliveries d WHERE d.event_id=owned.id
                                     AND d.status IN ('foreground_sent','push_sent'))),
                   (SELECT as_ack FROM device_outcomes), (SELECT as_accepted FROM device_outcomes)
                 FROM owned",
            )
            .bind(SYSTEM_WORKSPACE_ID)
            .bind(workspace_scope)
            .bind(recipient_subject)
            .fetch_one(&self.pool)
            .await?;
        let active_subscriptions =
            sqlx::query_scalar::<_, i64>("SELECT facai.count_local_mail_push_subscriptions($1)")
                .bind(recipient_subject)
                .fetch_one(&self.pool)
                .await
                .unwrap_or(0);
        Ok(MailNotificationQueueHealth {
            queued,
            oldest_due_at,
            failed_jobs_7d,
            processed_without_delivery_7d,
            foreground_acknowledged_7d,
            push_service_accepted_7d,
            active_subscriptions,
        })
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
            "DELETE FROM facai.notification_events e
             WHERE e.created_at < now() - interval '14 days'
               AND NOT EXISTS (
                 SELECT 1 FROM facai.background_jobs j
                 WHERE (j.workspace_id,j.queue,j.job_type,j.dedupe_key) =
                       ($1,'notifications','deliver_notification',e.event_key)
                   AND j.status IN ('pending','running')
               )",
        )
        .bind(SYSTEM_WORKSPACE_ID)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}
