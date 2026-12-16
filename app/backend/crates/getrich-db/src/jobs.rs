use chrono::{DateTime, Duration, Utc};
use getrich_core::contracts::job_queue::{
    BoxFuture, JobDescriptor, JobEnqueueOutcome, JobOutcome, JobQueueError, JobQueueStore,
    JobStatus, JobSubmission,
};
use regex::Regex;
use sqlx::{PgPool, Row};
use std::sync::LazyLock;
use uuid::Uuid;

use crate::pool::DbError;

static NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9_.-]{0,63}$").unwrap());
static REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z\d_.:/-]{1,180}$").unwrap());

pub const SYSTEM_WORKSPACE_ID: Uuid = Uuid::from_u128(1);

// Shared with transactional producers that persist a domain event before enqueuing.
pub(crate) const INSERT_BACKGROUND_JOB_SQL: &str = "INSERT INTO facai.background_jobs (workspace_id, queue, job_type, subject_ref, dedupe_key, next_run_at, max_attempts, payload)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (workspace_id, queue, job_type, dedupe_key) DO NOTHING
             RETURNING id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until, payload";

#[derive(Debug, Clone)]
pub struct BackgroundJob {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub queue: String,
    pub kind: String,
    pub subject_ref: String,
    pub status: String,
    pub attempts: i32,
    pub max_attempts: i16,
    pub run_at: DateTime<Utc>,
    pub lease_token: Option<Uuid>,
    pub lease_until: Option<DateTime<Utc>>,
    pub payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone)]
pub struct EnqueueResult {
    pub created: bool,
    pub job: BackgroundJob,
}

#[derive(Clone)]
pub struct BackgroundJobQueue {
    pool: PgPool,
    workspace_id: Uuid,
    queue: String,
}

impl BackgroundJobQueue {
    pub fn new(
        pool: PgPool,
        workspace_id: Uuid,
        queue: impl Into<String>,
    ) -> Result<Self, DbError> {
        let queue = queue.into();
        if !NAME_RE.is_match(&queue) {
            return Err(DbError::InvalidInput("queue name".to_string()));
        }
        Ok(Self {
            pool,
            workspace_id,
            queue,
        })
    }

    pub async fn enqueue(
        &self,
        kind: &str,
        subject_ref: &str,
        dedupe_key: &str,
        run_at: DateTime<Utc>,
        max_attempts: i16,
    ) -> Result<EnqueueResult, DbError> {
        self.enqueue_with_payload(kind, subject_ref, dedupe_key, run_at, max_attempts, None)
            .await
    }

    pub async fn enqueue_with_payload(
        &self,
        kind: &str,
        subject_ref: &str,
        dedupe_key: &str,
        run_at: DateTime<Utc>,
        max_attempts: i16,
        payload: Option<&serde_json::Value>,
    ) -> Result<EnqueueResult, DbError> {
        if !NAME_RE.is_match(kind) {
            return Err(DbError::InvalidInput("kind".to_string()));
        }
        if !REF_RE.is_match(subject_ref) || !REF_RE.is_match(dedupe_key) {
            return Err(DbError::InvalidInput("reference".to_string()));
        }
        if !(1..=20).contains(&max_attempts) {
            return Err(DbError::InvalidInput("max_attempts".to_string()));
        }

        let created = sqlx::query(INSERT_BACKGROUND_JOB_SQL)
            .bind(self.workspace_id)
            .bind(&self.queue)
            .bind(kind)
            .bind(subject_ref)
            .bind(dedupe_key)
            .bind(run_at)
            .bind(max_attempts)
            .bind(payload)
            .fetch_optional(&self.pool)
            .await?;

        if let Some(row) = created {
            return Ok(EnqueueResult {
                created: true,
                job: row_to_job(&row),
            });
        }

        let existing = sqlx::query(
            "SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until, payload
             FROM facai.background_jobs
             WHERE workspace_id = $1 AND queue = $2 AND job_type = $3 AND dedupe_key = $4",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(kind)
        .bind(dedupe_key)
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = existing else {
            return Err(DbError::DedupeConflict);
        };
        let job = row_to_job(&row);
        if job.subject_ref != subject_ref {
            return Err(DbError::DedupeConflict);
        }
        Ok(EnqueueResult {
            created: false,
            job,
        })
    }

    pub async fn claim(
        &self,
        kinds: &[&str],
        lease_ms: i64,
    ) -> Result<Option<BackgroundJob>, DbError> {
        if kinds.is_empty() || kinds.iter().any(|k| !NAME_RE.is_match(k)) {
            return Err(DbError::InvalidInput("kinds".to_string()));
        }
        if !(1000..=3_600_000).contains(&lease_ms) {
            return Err(DbError::InvalidInput("lease_ms".to_string()));
        }
        let kinds_vec: Vec<String> = kinds.iter().map(|s| (*s).to_string()).collect();
        let lease_token = Uuid::new_v4();

        let row = sqlx::query(
            "WITH next AS (
               SELECT id, status, attempts, max_attempts FROM facai.background_jobs
               WHERE workspace_id = $1 AND queue = $2 AND job_type = ANY($3::text[])
                 AND ((status = 'pending' AND next_run_at <= statement_timestamp())
                   OR (status = 'running' AND (lease_until IS NULL OR lease_until <= statement_timestamp())))
               ORDER BY CASE WHEN status = 'running' THEN lease_until ELSE next_run_at END NULLS FIRST, id
               LIMIT 1 FOR UPDATE SKIP LOCKED
             ), expired AS (
               UPDATE facai.background_job_runs r SET status = 'failed', finished_at = clock_timestamp(), error_code = 'lease_expired'
               FROM next WHERE next.status = 'running' AND r.workspace_id = $1 AND r.job_id = next.id
                 AND r.attempt = next.attempts AND r.status = 'running'
             ), changed AS (
               UPDATE facai.background_jobs j SET
                 status = CASE WHEN next.attempts < next.max_attempts THEN 'running' ELSE 'failed' END,
                 attempts = CASE WHEN next.attempts < next.max_attempts THEN next.attempts + 1 ELSE next.attempts END,
                 lease_token = CASE WHEN next.attempts < next.max_attempts THEN $4::uuid END,
                 lease_until = CASE WHEN next.attempts < next.max_attempts THEN clock_timestamp() + ($5::bigint * interval '1 millisecond') END,
                 updated_at = clock_timestamp()
               FROM next WHERE j.workspace_id = $1 AND j.queue = $2 AND j.id = next.id
               RETURNING j.*
             ), started AS (
               INSERT INTO facai.background_job_runs (workspace_id, job_id, attempt, status)
               SELECT workspace_id, id, attempts, 'running' FROM changed WHERE status = 'running'
             )
             SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, lease_token, lease_until, payload
             FROM changed WHERE status = 'running'",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(&kinds_vec)
        .bind(lease_token)
        .bind(lease_ms)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| row_to_job(&r)))
    }

    pub async fn renew(&self, id: Uuid, lease_token: Uuid, lease_ms: i64) -> Result<bool, DbError> {
        if !(1000..=3_600_000).contains(&lease_ms) {
            return Err(DbError::InvalidInput("lease_ms".to_string()));
        }
        let row = sqlx::query(
            "UPDATE facai.background_jobs SET lease_until = clock_timestamp() + ($5::bigint * interval '1 millisecond')
             WHERE workspace_id = $1 AND queue = $2 AND id = $3 AND lease_token = $4
               AND status = 'running' AND lease_until > clock_timestamp()
             RETURNING id",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(id)
        .bind(lease_token)
        .bind(lease_ms)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.is_some())
    }

    pub async fn finish(
        &self,
        id: Uuid,
        lease_token: Uuid,
        status: &str,
        error_code: Option<&str>,
        retry_at: Option<DateTime<Utc>>,
    ) -> Result<Option<BackgroundJob>, DbError> {
        if !["succeeded", "failed", "blocked"].contains(&status) {
            return Err(DbError::InvalidInput("status".to_string()));
        }
        if let Some(code) = error_code
            && !NAME_RE.is_match(code)
        {
            return Err(DbError::InvalidInput("error_code".to_string()));
        }
        if retry_at.is_some() && status != "failed" {
            return Err(DbError::InvalidInput("retry_at".to_string()));
        }

        let row = sqlx::query(
            "WITH changed AS (
               UPDATE facai.background_jobs SET
                 status = CASE WHEN $5 = 'failed' AND $7::timestamptz IS NOT NULL AND attempts < max_attempts
                   THEN 'pending' ELSE $5 END,
                 next_run_at = COALESCE($7::timestamptz, next_run_at),
                 lease_token = NULL, lease_until = NULL, updated_at = clock_timestamp()
               WHERE workspace_id = $1 AND queue = $2 AND id = $3 AND lease_token = $4
                 AND status = 'running' AND lease_until > clock_timestamp()
               RETURNING *
             ), finished AS (
               UPDATE facai.background_job_runs r SET status = $5, finished_at = clock_timestamp(), error_code = $6
               FROM changed WHERE r.workspace_id = changed.workspace_id AND r.job_id = changed.id
                 AND r.attempt = changed.attempts AND r.status = 'running'
             )
             SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until
             FROM changed",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(id)
        .bind(lease_token)
        .bind(status)
        .bind(error_code)
        .bind(retry_at)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| row_to_job(&r)))
    }

    pub async fn cancel(&self, id: Uuid) -> Result<Option<BackgroundJob>, DbError> {
        let row = sqlx::query(
            "UPDATE facai.background_jobs SET status = 'cancelled', updated_at = clock_timestamp()
             WHERE workspace_id = $1 AND queue = $2 AND id = $3 AND status = 'pending'
             RETURNING id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| row_to_job(&r)))
    }

    pub async fn get(&self, id: Uuid) -> Result<Option<BackgroundJob>, DbError> {
        let row = sqlx::query(
            "SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until
             FROM facai.background_jobs WHERE workspace_id = $1 AND queue = $2 AND id = $3",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| row_to_job(&r)))
    }

    pub async fn latest_error_code(&self, id: Uuid) -> Result<Option<String>, DbError> {
        let row = sqlx::query(
            "SELECT error_code FROM facai.background_job_runs
             WHERE workspace_id = $1 AND job_id = $2
             ORDER BY attempt DESC LIMIT 1",
        )
        .bind(self.workspace_id)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.and_then(|r| r.try_get("error_code").ok().flatten()))
    }

    pub fn notify_channel_name(&self) -> String {
        let sanitized: String = self
            .queue
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '_' {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        format!("getrich_job_{sanitized}")
    }

    /// Best-effort PostgreSQL NOTIFY wakeup for LISTEN subscribers (workers still keep fallback scan).
    pub async fn notify_due(&self) -> Result<(), DbError> {
        let channel = self.notify_channel_name();
        sqlx::query("SELECT pg_notify($1, $2)")
            .bind(channel)
            .bind(self.workspace_id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

impl From<BackgroundJob> for JobDescriptor {
    fn from(job: BackgroundJob) -> Self {
        Self {
            id: job.id,
            workspace_id: job.workspace_id,
            queue: job.queue,
            kind: job.kind,
            subject_ref: job.subject_ref,
            status: JobStatus::parse(&job.status).unwrap_or(JobStatus::Pending),
            attempts: job.attempts,
            max_attempts: job.max_attempts,
            run_at: job.run_at,
            lease_token: job.lease_token,
            lease_until: job.lease_until,
        }
    }
}

fn map_db_err(err: DbError) -> JobQueueError {
    match err {
        DbError::InvalidInput(msg) => JobQueueError::InvalidInput(msg),
        DbError::DedupeConflict => JobQueueError::DedupeConflict,
        _ => JobQueueError::Unavailable,
    }
}

impl JobQueueStore for BackgroundJobQueue {
    fn enqueue<'a>(
        &'a self,
        submission: &'a JobSubmission,
    ) -> BoxFuture<'a, Result<JobEnqueueOutcome, JobQueueError>> {
        Box::pin(async move {
            if submission.correlation.workflow_instance_id.is_some()
                || submission.correlation.workflow_step_id.is_some()
                || submission.correlation.integration_provider.is_some()
                || submission.correlation.trace_id.is_some()
            {
                return Err(JobQueueError::InvalidInput(
                    "job correlation fields are not yet persisted in facai.background_jobs"
                        .to_string(),
                ));
            }
            let res = self
                .enqueue(
                    &submission.kind,
                    &submission.subject_ref,
                    &submission.dedupe_key,
                    submission.run_at,
                    submission.max_attempts,
                )
                .await
                .map_err(map_db_err)?;
            Ok(JobEnqueueOutcome {
                created: res.created,
                job: res.job.into(),
            })
        })
    }

    fn claim<'a>(
        &'a self,
        kinds: &'a [&'a str],
        lease_ms: i64,
    ) -> BoxFuture<'a, Result<Option<JobDescriptor>, JobQueueError>> {
        Box::pin(async move {
            let claimed = self.claim(kinds, lease_ms).await.map_err(map_db_err)?;
            Ok(claimed.map(Into::into))
        })
    }

    fn renew<'a>(
        &'a self,
        id: Uuid,
        lease_token: Uuid,
        lease_ms: i64,
    ) -> BoxFuture<'a, Result<bool, JobQueueError>> {
        Box::pin(async move {
            self.renew(id, lease_token, lease_ms)
                .await
                .map_err(map_db_err)
        })
    }

    fn finish<'a>(
        &'a self,
        id: Uuid,
        lease_token: Uuid,
        outcome: &'a JobOutcome,
    ) -> BoxFuture<'a, Result<Option<JobDescriptor>, JobQueueError>> {
        Box::pin(async move {
            let (status, error_code, retry_at) = match outcome {
                JobOutcome::Succeeded => ("succeeded", None, None),
                JobOutcome::Retry {
                    delay_secs,
                    error_code,
                } => {
                    let delay = i64::try_from(*delay_secs).unwrap_or(3600).clamp(1, 86_400);
                    (
                        "failed",
                        Some(error_code.as_str()),
                        Some(Utc::now() + Duration::seconds(delay)),
                    )
                }
                JobOutcome::Failed { error_code } => ("failed", Some(error_code.as_str()), None),
                JobOutcome::Blocked { error_code } => ("blocked", Some(error_code.as_str()), None),
            };
            let finished = self
                .finish(id, lease_token, status, error_code, retry_at)
                .await
                .map_err(map_db_err)?;
            Ok(finished.map(Into::into))
        })
    }

    fn cancel<'a>(
        &'a self,
        id: Uuid,
    ) -> BoxFuture<'a, Result<Option<JobDescriptor>, JobQueueError>> {
        Box::pin(async move {
            let cancelled = self.cancel(id).await.map_err(map_db_err)?;
            Ok(cancelled.map(Into::into))
        })
    }
}

fn row_to_job(row: &sqlx::postgres::PgRow) -> BackgroundJob {
    BackgroundJob {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        queue: row.get("queue"),
        kind: row.get("job_type"),
        subject_ref: row.get("subject_ref"),
        status: row.get("status"),
        attempts: row.get("attempts"),
        max_attempts: row.get("max_attempts"),
        run_at: row.get("next_run_at"),
        lease_token: row.try_get("lease_token").ok().flatten(),
        lease_until: row.try_get("lease_until").ok().flatten(),
        payload: row.try_get("payload").ok().flatten(),
    }
}
