//! Versioned controls for a channel's existing durable outbound queue.
//! next_run_at remains the only clock. Do not enqueue a second delivery.
use super::{BackgroundJobQueue, DbError};
use chrono::{DateTime, Utc};
use getrich_core::contracts::scheduled_send::Change;
use serde_json::{Value, json};
use uuid::Uuid;

pub const PAGE_SIZE: usize = 50;

pub struct ScheduledRow {
    pub id: Uuid,
    pub dedupe_key: String,
    pub next_run_at: DateTime<Utc>,
    pub revision: String,
    pub summary: Value,
}

/// Attach in the same INSERT as the channel's immutable delivery intent.
/// Generic jobs should pass references only. A channel must derive scope
/// from authenticated identities and the active authorization generation.
pub fn metadata(scope: &str, summary: Value) -> Value {
    json!({"scope":scope, "revision":Uuid::new_v4(), "summary":summary})
}

impl BackgroundJobQueue {
    pub async fn database_time(&self) -> Result<DateTime<Utc>, DbError> {
        Ok(sqlx::query_scalar("SELECT clock_timestamp()")
            .fetch_one(&self.pool)
            .await?)
    }

    pub async fn scheduled_sends(
        &self,
        kind: &str,
        scope: &str,
        after: Option<(DateTime<Utc>, Uuid)>,
    ) -> Result<Vec<ScheduledRow>, DbError> {
        let (time, id) = after.unwrap_or((DateTime::<Utc>::UNIX_EPOCH, Uuid::nil()));
        let rows: Vec<(Uuid, String, DateTime<Utc>, String, Value)> = sqlx::query_as(
            "SELECT id, dedupe_key, next_run_at,
                    scheduled_send->>'revision' AS revision,
                    scheduled_send->'summary' AS summary
             FROM facai.background_jobs
             WHERE workspace_id=$1 AND queue=$2 AND job_type=$3
               AND status='pending' AND attempts=0 AND scheduled_send IS NOT NULL
               AND scheduled_send->>'scope'=$4
               AND next_run_at > statement_timestamp()
               AND (next_run_at,id)>($5,$6)
             ORDER BY next_run_at,id LIMIT $7",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(kind)
        .bind(scope)
        .bind(time)
        .bind(id)
        .bind((PAGE_SIZE + 1) as i64)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(id, dedupe_key, next_run_at, revision, summary)| ScheduledRow {
                    id,
                    dedupe_key,
                    next_run_at,
                    revision,
                    summary,
                },
            )
            .collect())
    }

    pub async fn change_scheduled_send(
        &self,
        kind: &str,
        scope: &str,
        id: Uuid,
        revision: Uuid,
        change: Change,
    ) -> Result<bool, DbError> {
        let target = match change {
            Change::Reschedule(at) => Some(at),
            _ => None,
        };
        // Lock before checking the deadline. An editor racing another window
        // or the lease holder must never cancel or move a claimed delivery.
        let updated = sqlx::query(
            "WITH owned AS MATERIALIZED (
               SELECT id, next_run_at FROM facai.background_jobs
               WHERE workspace_id=$1 AND queue=$2 AND job_type=$3 AND id=$4
                 AND status='pending' AND attempts=0 AND scheduled_send IS NOT NULL
                 AND scheduled_send->>'scope'=$5
                 AND scheduled_send->>'revision'=$6 FOR UPDATE
             ), checked AS MATERIALIZED (
               SELECT id, next_run_at, clock_timestamp() AS checked_at FROM owned
             )
             UPDATE facai.background_jobs j SET
               updated_at=checked.checked_at,
               status=CASE WHEN $7 THEN 'cancelled' ELSE j.status END,
               next_run_at=CASE WHEN $7 THEN j.next_run_at ELSE COALESCE($8,checked.checked_at) END,
               scheduled_send=CASE WHEN $8::timestamptz IS NULL THEN NULL
                            ELSE jsonb_set(j.scheduled_send,'{revision}',to_jsonb($9::text)) END
             FROM checked WHERE j.id=checked.id AND j.workspace_id=$1
               AND checked.next_run_at>checked.checked_at
               AND ($8 IS NULL OR ($8>checked.checked_at AND $8<=checked.checked_at+interval '8760 hours'))",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(kind)
        .bind(id)
        .bind(scope)
        .bind(revision.to_string())
        .bind(matches!(change, Change::Cancel))
        .bind(target)
        .bind(Uuid::new_v4().to_string())
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok(false);
        }
        // Hints are best-effort. The durable change has already committed.
        if !matches!(change, Change::Cancel) {
            let _ = self.notify_due().await;
        }
        Ok(true)
    }
}
