use chrono::{DateTime, Utc};
use regex::Regex;
use sqlx::{PgPool, Row};
use std::sync::LazyLock;
use uuid::Uuid;

use crate::pool::DbError;

static NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9_.-]{0,63}$").unwrap());
static REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z\d_.:/-]{1,180}$").unwrap());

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
        if !NAME_RE.is_match(kind) {
            return Err(DbError::InvalidInput("kind".to_string()));
        }
        if !REF_RE.is_match(subject_ref) || !REF_RE.is_match(dedupe_key) {
            return Err(DbError::InvalidInput("reference".to_string()));
        }
        if !(1..=20).contains(&max_attempts) {
            return Err(DbError::InvalidInput("max_attempts".to_string()));
        }

        let created = sqlx::query(
            "INSERT INTO facai.background_jobs (workspace_id, queue, job_type, subject_ref, dedupe_key, next_run_at, max_attempts)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (workspace_id, queue, job_type, dedupe_key) DO NOTHING
             RETURNING id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(kind)
        .bind(subject_ref)
        .bind(dedupe_key)
        .bind(run_at)
        .bind(max_attempts)
        .fetch_optional(&self.pool)
        .await?;

        if let Some(row) = created {
            return Ok(EnqueueResult {
                created: true,
                job: row_to_job(&row),
            });
        }

        let existing = sqlx::query(
            "SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until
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
             SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, lease_token, lease_until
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
    }
}
