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

pub mod scheduled;

static NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9_.-]{0,63}$").unwrap());
static REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z\d_.:/-]{1,180}$").unwrap());

pub const SYSTEM_WORKSPACE_ID: Uuid = Uuid::from_u128(1);

/// External deadlines are absolute. Relative waits (including zero) must
/// start on the same database clock that decides whether a job is due.
pub enum JobTime {
    At(DateTime<Utc>),
    AfterSeconds(u32),
}

impl From<DateTime<Utc>> for JobTime {
    fn from(value: DateTime<Utc>) -> Self {
        Self::At(value)
    }
}

pub(crate) fn insert_job<'q>(
    time: impl Into<JobTime>,
) -> sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments> {
    let (at, seconds) = match time.into() {
        JobTime::At(at) => (Some(at), 0),
        JobTime::AfterSeconds(seconds) => (None, seconds),
    };
    sqlx::query("INSERT INTO facai.background_jobs (workspace_id, queue, job_type, subject_ref, dedupe_key, next_run_at, max_attempts, payload)
             VALUES ($3, $4, $5, $6, $7, COALESCE($1, statement_timestamp() + make_interval(secs => $2)), $8, $9)
             ON CONFLICT (workspace_id, queue, job_type, dedupe_key) DO NOTHING
             RETURNING id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until, payload,
                       next_run_at > clock_timestamp() AS run_at_in_future")
        .bind(at)
        .bind(f64::from(seconds))
}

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
    /// Database observation for send receipts only. Never authorizes cancellation.
    pub run_at_in_future: bool,
    pub lease_token: Option<Uuid>,
    pub lease_until: Option<DateTime<Utc>>,
    pub mail_submission_started: Option<bool>,
    pub payload: Option<serde_json::Value>,
}

/// The durable scheduling metadata Redis needs to restore a wakeup hint.
#[derive(Debug, Clone)]
pub struct PendingJobSchedule {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub queue: String,
    pub kind: String,
    pub run_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct EnqueueResult {
    pub created: bool,
    pub job: BackgroundJob,
}

#[derive(Debug, Clone)]
pub struct MailDraftSendSource {
    pub owner_scope: String,
    pub app_id: String,
    pub region: String,
    pub grant_ref: String,
    pub local_draft_id: Uuid,
    pub provider_draft_id: Option<String>,
    pub provider_revision: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MailDraftStagedBinding {
    pub workspace_id: Uuid,
    pub account_id: Uuid,
    pub auth_generation: i64,
    pub staged_ids: Vec<Uuid>,
}

#[derive(Debug, Clone)]
pub struct MailDraftSendState {
    pub local_draft_id: Uuid,
    pub provider_draft_id: Option<String>,
    pub provider_revision: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone)]
pub struct MailSendHistoryRow {
    pub id: Uuid,
    pub status: String,
    pub attempts: i32,
    pub run_at: DateTime<Utc>,
    pub run_at_in_future: bool,
    pub lease_until: Option<DateTime<Utc>>,
    pub mail_submission_started: Option<bool>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub error_code: Option<String>,
    pub sent_copy_confirmed_at: Option<String>,
    pub provider_accepted: bool,
    pub bounce_smtp_code: Option<i16>,
    pub bounce_reported_at: Option<DateTime<Utc>>,
    pub bounce_conversation_id: Option<Uuid>,
    pub bounce_thread_id: Option<Uuid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GmailSubmissionFence {
    Started,
    IdentityChanged,
    NotAcquired,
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
        run_at: impl Into<JobTime>,
        max_attempts: i16,
        payload: Option<&serde_json::Value>,
    ) -> Result<EnqueueResult, DbError> {
        let mut connection = self.pool.acquire().await?;
        self.enqueue_on(
            &mut connection,
            kind,
            subject_ref,
            dedupe_key,
            run_at,
            max_attempts,
            payload,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn enqueue_on(
        &self,
        conn: &mut sqlx::PgConnection,
        kind: &str,
        subject_ref: &str,
        dedupe_key: &str,
        run_at: impl Into<JobTime>,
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

        let created = insert_job(run_at)
            .bind(self.workspace_id)
            .bind(&self.queue)
            .bind(kind)
            .bind(subject_ref)
            .bind(dedupe_key)
            .bind(max_attempts)
            .bind(payload)
            .fetch_optional(&mut *conn)
            .await?;

        if let Some(row) = created {
            return Ok(EnqueueResult {
                created: true,
                job: row_to_job(&row),
            });
        }

        let existing = sqlx::query(
            "SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, NULL::uuid AS lease_token, NULL::timestamptz AS lease_until, payload,
                    next_run_at > clock_timestamp() AS run_at_in_future
             FROM facai.background_jobs
             WHERE workspace_id = $1 AND queue = $2 AND job_type = $3 AND dedupe_key = $4",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(kind)
        .bind(dedupe_key)
        .fetch_optional(&mut *conn)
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

    /// Claim a draft and admit its send atomically. A failed or cancelled
    /// attempt can be replaced with a new intent; uncertainty and acceptance
    /// keep the exact source draft bound across tabs, sessions and devices.
    pub async fn enqueue_mail_from_draft(
        &self,
        source: &MailDraftSendSource,
        subject_ref: &str,
        dedupe_key: &str,
        run_at: DateTime<Utc>,
        payload: &serde_json::Value,
    ) -> Result<Option<EnqueueResult>, DbError> {
        self.enqueue_mail_from_draft_with_staged(
            source,
            subject_ref,
            dedupe_key,
            run_at,
            payload,
            None,
        )
        .await
    }

    /// Publish the immutable outbox job, draft claim and attachment binding in one transaction.
    pub async fn enqueue_mail_from_draft_with_staged(
        &self,
        source: &MailDraftSendSource,
        subject_ref: &str,
        dedupe_key: &str,
        run_at: impl Into<JobTime>,
        payload: &serde_json::Value,
        staged: Option<&MailDraftStagedBinding>,
    ) -> Result<Option<EnqueueResult>, DbError> {
        if self.queue != "mail_send"
            || !REF_RE.is_match(subject_ref)
            || !REF_RE.is_match(dedupe_key)
        {
            return Err(DbError::InvalidInput("mail send reference".to_owned()));
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "SELECT pg_advisory_xact_lock(hashtextextended(
               jsonb_build_array($1::uuid,$2::text,$3::text,$4::text)::text, 2350826))",
        )
        .bind(self.workspace_id)
        .bind(&source.app_id)
        .bind(&source.region)
        .bind(&source.grant_ref)
        .execute(&mut *tx)
        .await?;
        // Serialize both provider-ID and local-ID claims with the same mailbox lock.
        let held: bool = sqlx::query_scalar(
            "SELECT EXISTS (
               SELECT 1 FROM facai.mail_draft_send_claims c
               JOIN facai.background_jobs j ON (j.workspace_id,j.id)=(c.workspace_id,c.job_id)
               WHERE c.workspace_id=$1 AND c.app_id=$2 AND c.region=$3 AND c.grant_ref=$4
                 AND ((c.owner_scope=$5 AND c.local_draft_id=$6) OR c.provider_draft_id=$7)
                 AND j.status IN ('pending','running','blocked','succeeded') AND j.dedupe_key<>$8
             )",
        )
        .bind(self.workspace_id)
        .bind(&source.app_id)
        .bind(&source.region)
        .bind(&source.grant_ref)
        .bind(&source.owner_scope)
        .bind(source.local_draft_id)
        .bind(&source.provider_draft_id)
        .bind(dedupe_key)
        .fetch_one(&mut *tx)
        .await?;
        if held {
            return Ok(None);
        }
        let row = insert_job(run_at)
            .bind(self.workspace_id)
            .bind(&self.queue)
            .bind("mail.send")
            .bind(subject_ref)
            .bind(dedupe_key)
            .bind(12_i16)
            .bind(payload)
            .fetch_optional(&mut *tx)
            .await?;
        if let Some(row) = row {
            let job = row_to_job(&row);
            sqlx::query(
                "INSERT INTO facai.mail_draft_send_claims
                   (workspace_id, job_id, owner_scope, app_id, region, grant_ref,
                    local_draft_id, provider_draft_id, provider_revision)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
            )
            .bind(self.workspace_id)
            .bind(job.id)
            .bind(&source.owner_scope)
            .bind(&source.app_id)
            .bind(&source.region)
            .bind(&source.grant_ref)
            .bind(source.local_draft_id)
            .bind(&source.provider_draft_id)
            .bind(&source.provider_revision)
            .execute(&mut *tx)
            .await?;
            if let Some(staged) = staged {
                let count: i32 = sqlx::query_scalar(
                    "SELECT facai.bind_mail_staged_attachments_to_send($1,$2,$3,$4,$5,$6,$7)",
                )
                .bind(staged.workspace_id)
                .bind(staged.account_id)
                .bind(staged.auth_generation)
                .bind(&source.owner_scope)
                .bind(source.local_draft_id)
                .bind(&staged.staged_ids)
                .bind(job.id)
                .fetch_one(&mut *tx)
                .await?;
                if usize::try_from(count).ok() != Some(staged.staged_ids.len()) {
                    return Err(DbError::InvalidInput(
                        "staged attachment conflict".to_owned(),
                    ));
                }
            }
            tx.commit().await?;
            return Ok(Some(EnqueueResult { created: true, job }));
        }
        tx.commit().await?;
        let Some(job) = self.find_mail_send(None, Some(dedupe_key)).await? else {
            return Err(DbError::DedupeConflict);
        };
        if subject_ref != job.subject_ref {
            return Err(DbError::DedupeConflict);
        }
        Ok(Some(EnqueueResult {
            created: false,
            job,
        }))
    }

    pub async fn mail_draft_send_states(
        &self,
        owner_scope: &str,
        app_id: &str,
        region: &str,
        grant_ref: &str,
        local_ids: &[Uuid],
        provider_ids: &[String],
    ) -> Result<Vec<MailDraftSendState>, DbError> {
        if self.queue != "mail_send" {
            return Err(DbError::InvalidInput("mail send queue".to_owned()));
        }
        let rows = sqlx::query(
            "SELECT c.local_draft_id, c.provider_draft_id, c.provider_revision, j.status
               FROM facai.mail_draft_send_claims c
               JOIN facai.background_jobs j ON (j.workspace_id,j.id)=(c.workspace_id,c.job_id)
              WHERE c.workspace_id=$1 AND c.app_id=$2 AND c.region=$3 AND c.grant_ref=$4
                AND ((c.owner_scope=$5 AND c.local_draft_id=ANY($6)) OR c.provider_draft_id=ANY($7))
                AND j.status IN ('pending','running','blocked','succeeded')",
        )
        .bind(self.workspace_id)
        .bind(app_id)
        .bind(region)
        .bind(grant_ref)
        .bind(owner_scope)
        .bind(local_ids)
        .bind(provider_ids)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| MailDraftSendState {
                local_draft_id: row.get("local_draft_id"),
                provider_draft_id: row.get("provider_draft_id"),
                provider_revision: row.get("provider_revision"),
                status: row.get("status"),
            })
            .collect())
    }

    pub async fn draft_source_for_mail_job(
        &self,
        job: Uuid,
    ) -> Result<Option<MailDraftSendSource>, DbError> {
        if self.queue != "mail_send" {
            return Err(DbError::InvalidInput("mail send queue".to_owned()));
        }
        let row = sqlx::query(
            "SELECT owner_scope, app_id, region, grant_ref, local_draft_id,
                    provider_draft_id, provider_revision
               FROM facai.mail_draft_send_claims WHERE workspace_id=$1 AND job_id=$2",
        )
        .bind(self.workspace_id)
        .bind(job)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|row| MailDraftSendSource {
            owner_scope: row.get("owner_scope"),
            app_id: row.get("app_id"),
            region: row.get("region"),
            grant_ref: row.get("grant_ref"),
            local_draft_id: row.get("local_draft_id"),
            provider_draft_id: row.get("provider_draft_id"),
            provider_revision: row.get("provider_revision"),
        }))
    }

    /// Atomically block a key if its original POST never entered the outbox.
    /// The unique key is shared with admission, including in other processes.
    pub async fn release_unadmitted_mail_send(
        &self,
        subject_ref: &str,
        dedupe_key: &str,
        scope: &serde_json::Value,
    ) -> Result<BackgroundJob, DbError> {
        if self.queue != "mail_send"
            || !REF_RE.is_match(subject_ref)
            || !REF_RE.is_match(dedupe_key)
        {
            return Err(DbError::InvalidInput("mail send reference".to_owned()));
        }
        sqlx::query(
            "INSERT INTO facai.background_jobs
                 (workspace_id, queue, job_type, subject_ref, dedupe_key, status, payload)
             VALUES ($1, 'mail_send', 'mail.send', $2, $3, 'cancelled',
                     $4::jsonb || jsonb_build_object('not_admitted', true))
             ON CONFLICT (workspace_id, queue, job_type, dedupe_key) DO NOTHING",
        )
        .bind(self.workspace_id)
        .bind(subject_ref)
        .bind(dedupe_key)
        .bind(scope)
        .execute(&self.pool)
        .await?;
        self.find_mail_send(None, Some(dedupe_key))
            .await?
            .ok_or(DbError::DedupeConflict)
    }

    pub async fn claim(
        &self,
        kinds: &[&str],
        lease_ms: i64,
    ) -> Result<Option<BackgroundJob>, DbError> {
        if self.queue == "mail_send" {
            if kinds == ["mail.send"] {
                return self.claim_mail_send(lease_ms).await;
            }
            if kinds == ["mail.send_followup"] {
                return self.claim_mail_followup(lease_ms).await;
            }
            return Err(DbError::InvalidInput("mail send queue kind".to_owned()));
        }
        self.claim_inner(kinds, lease_ms, true, None, None).await
    }

    pub async fn claim_notification(
        &self,
        lease_ms: i64,
        critical: bool,
    ) -> Result<Option<BackgroundJob>, DbError> {
        if self.queue != crate::notifications::NOTIFICATION_QUEUE {
            return Err(DbError::InvalidInput("notification queue".to_owned()));
        }
        self.claim_inner(
            &[crate::notifications::NOTIFICATION_JOB_TYPE],
            lease_ms,
            true,
            Some(critical),
            None,
        )
        .await
    }

    pub async fn claim_mail_followup(
        &self,
        lease_ms: i64,
    ) -> Result<Option<BackgroundJob>, DbError> {
        self.claim_mail_followup_excluding(lease_ms, &[]).await
    }

    pub async fn claim_mail_followup_excluding(
        &self,
        lease_ms: i64,
        excluded_accounts: &[String],
    ) -> Result<Option<BackgroundJob>, DbError> {
        if self.queue != "mail_send" {
            return Err(DbError::InvalidInput("mail send queue".to_owned()));
        }
        let excluded = (!excluded_accounts.is_empty()).then_some(excluded_accounts);
        self.claim_inner(
            &["mail.send_followup", "mail.send_projection"],
            lease_ms,
            true,
            None,
            excluded,
        )
        .await
    }

    /// Resume an expired claim only when the durable submission fence proves no
    /// provider send started. Unknown (legacy) claims remain conservative.
    pub async fn claim_mail_send(&self, lease_ms: i64) -> Result<Option<BackgroundJob>, DbError> {
        self.claim_mail_send_excluding(lease_ms, &[]).await
    }

    pub async fn claim_mail_send_excluding(
        &self,
        lease_ms: i64,
        excluded_accounts: &[String],
    ) -> Result<Option<BackgroundJob>, DbError> {
        if self.queue != "mail_send" {
            return Err(DbError::InvalidInput("mail send queue".to_owned()));
        }
        sqlx::query(
            "WITH expired AS (
                UPDATE facai.background_jobs SET
                  status = CASE
                    WHEN mail_submission_started IS TRUE AND payload->>'receiptReconcilePending'='true' THEN 'pending'
                    WHEN mail_submission_started IS TRUE AND mail_evidence_next_at IS NOT NULL AND mail_evidence_attempt < 4 THEN 'pending'
                    WHEN mail_submission_started IS NOT FALSE THEN 'blocked'
                    WHEN attempts < max_attempts THEN 'pending'
                    ELSE 'failed' END,
                  next_run_at = CASE
                    WHEN mail_submission_started IS TRUE AND payload->>'receiptReconcilePending'='true' THEN statement_timestamp()
                    WHEN mail_submission_started IS TRUE AND mail_evidence_next_at IS NOT NULL AND mail_evidence_attempt < 4
                      THEN mail_evidence_next_at
                    WHEN mail_submission_started IS FALSE AND attempts < max_attempts
                      THEN statement_timestamp()
                    ELSE next_run_at END,
                  mail_evidence_attempt = CASE
                    WHEN mail_submission_started IS TRUE AND mail_evidence_next_at IS NOT NULL AND mail_evidence_attempt < 4
                      THEN mail_evidence_attempt + 1
                    ELSE mail_evidence_attempt END,
                  payload = CASE
                    WHEN mail_submission_started IS TRUE AND payload->>'receiptReconcilePending'='true'
                      THEN (payload - 'rawMimeB64') || jsonb_build_object('receiptReconcilePending', true, 'reconcileAttempt', 0, 'queryErrorCount', 0)
                    WHEN (mail_submission_started IS TRUE AND mail_evidence_next_at IS NOT NULL AND mail_evidence_attempt < 4)
                      OR (mail_submission_started IS FALSE AND attempts < max_attempts)
                      THEN payload
                    ELSE payload - 'rawMimeB64' - 'payload' - 'archive_snapshot' END,
                  mail_evidence_next_at = CASE WHEN mail_submission_started IS NOT FALSE
                    THEN mail_evidence_next_at END,
                  mail_submission_started = CASE WHEN mail_submission_started IS NOT FALSE
                    THEN mail_submission_started END,
                  lease_token = NULL, lease_until = NULL, updated_at = clock_timestamp()
                WHERE workspace_id = $1 AND queue = $2 AND job_type = 'mail.send'
                  AND status = 'running' AND (lease_until IS NULL OR lease_until <= statement_timestamp())
                RETURNING id, attempts, status
              )
              UPDATE facai.background_job_runs r
              SET status = CASE
                    WHEN expired.status = 'blocked' THEN 'blocked'
                    WHEN expired.status = 'pending' THEN 'failed'
                    ELSE 'failed' END,
                  finished_at = clock_timestamp(),
                  error_code = CASE
                    WHEN expired.status = 'blocked' THEN 'send_unconfirmed'
                    WHEN expired.status = 'pending' THEN 'lease_expired_reconciling'
                    ELSE 'send_preflight_interrupted' END
              FROM expired WHERE r.workspace_id = $1 AND r.job_id = expired.id
                AND r.attempt = expired.attempts AND r.status = 'running'",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .execute(&self.pool)
        .await?;
        let excluded = (!excluded_accounts.is_empty()).then_some(excluded_accounts);
        self.claim_inner(&["mail.send"], lease_ms, false, None, excluded)
            .await
    }

    /// The external POST may only start after this commit succeeds. Arm Sent
    /// read-back in the same statement for providers that support exact evidence.
    pub async fn begin_mail_submission(
        &self,
        id: Uuid,
        lease_token: Uuid,
        sent_evidence_supported: bool,
    ) -> Result<bool, DbError> {
        if self.queue != "mail_send" {
            return Err(DbError::InvalidInput("mail send queue".to_owned()));
        }
        let row = sqlx::query_scalar::<_, Uuid>(
            "UPDATE facai.background_jobs
             SET mail_submission_started = true, mail_evidence_attempt = 0,
                 mail_evidence_next_at = CASE WHEN $4 THEN clock_timestamp() + interval '15 seconds' END,
                 payload = CASE WHEN payload->>'provider' = 'gmail'
                   THEN jsonb_set(payload, '{submissionPhase}', to_jsonb('submitting'::text))
                   ELSE payload END,
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1 AND queue = 'mail_send' AND job_type = 'mail.send'
               AND id = $2 AND lease_token = $3 AND status = 'running'
               AND lease_until > clock_timestamp() AND mail_submission_started IS FALSE
             RETURNING id",
        )
        .bind(self.workspace_id)
        .bind(id)
        .bind(lease_token)
        .bind(sent_evidence_supported)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.is_some())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn begin_gmail_submission(
        &self,
        id: Uuid,
        lease: Uuid,
        mailbox_ws: Uuid,
        mailbox: Uuid,
        generation: i32,
        grant: &str,
        client_id: &str,
    ) -> Result<GmailSubmissionFence, DbError> {
        if self.queue != "mail_send" {
            return Err(DbError::InvalidInput("mail send queue".to_owned()));
        }
        let result: String =
            sqlx::query_scalar("SELECT facai.gmail_begin_send_submission($1,$2,$3,$4,$5,$6,$7,$8)")
                .bind(self.workspace_id)
                .bind(id)
                .bind(lease)
                .bind(mailbox_ws)
                .bind(mailbox)
                .bind(generation)
                .bind(grant)
                .bind(client_id)
                .fetch_one(&self.pool)
                .await?;
        match result.as_str() {
            "started" => Ok(GmailSubmissionFence::Started),
            "identity_changed" => Ok(GmailSubmissionFence::IdentityChanged),
            "not_acquired" => Ok(GmailSubmissionFence::NotAcquired),
            _ => Err(DbError::InvalidInput("invalid Gmail fence outcome".into())),
        }
    }

    /// Read the committed send fence under the worker's live lease. A legacy
    /// unknown fence is conservative; no caller may treat absence as preflight.
    pub async fn mail_submission_may_have_started(
        &self,
        id: Uuid,
        lease_token: Uuid,
    ) -> Result<Option<bool>, DbError> {
        let row = sqlx::query_scalar::<_, bool>(
            "SELECT mail_submission_started IS NOT FALSE FROM facai.background_jobs
             WHERE workspace_id = $1 AND queue = $2 AND job_type = 'mail.send'
               AND id = $3 AND lease_token = $4 AND status = 'running'
               AND lease_until > clock_timestamp()",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(id)
        .bind(lease_token)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    /// Reset a Gmail fence only after an explicit provider rejection proving
    /// this submission did not commit. Persist the rejection, next phase, and
    /// scheduling together; a crash cannot reopen an ambiguous submission.
    pub async fn finish_gmail_rejection(
        &self,
        id: Uuid,
        lease_token: Uuid,
        error_code: &str,
        retry_at: Option<DateTime<Utc>>,
    ) -> Result<bool, DbError> {
        if self.queue != "mail_send" || !NAME_RE.is_match(error_code) {
            return Err(DbError::InvalidInput("mail send rejection".to_owned()));
        }
        let row = sqlx::query_scalar::<_, Uuid>(
            "WITH rejected AS (
               UPDATE facai.background_jobs SET
                 status = CASE WHEN $5::timestamptz IS NOT NULL AND attempts < max_attempts
                               THEN 'pending' ELSE 'failed' END,
                 next_run_at = COALESCE($5::timestamptz, next_run_at),
                 payload = CASE WHEN $5::timestamptz IS NOT NULL AND attempts < max_attempts
                   THEN jsonb_set(
                     CASE WHEN $4 = 'provider_auth_retry'
                          THEN jsonb_set(payload, '{authRetryUsed}', 'true'::jsonb)
                          ELSE payload END,
                     '{submissionPhase}', to_jsonb('pending'::text))
                   ELSE jsonb_set(payload - 'rawMimeB64' - 'payload' - 'archive_snapshot',
                                  '{submissionPhase}', to_jsonb('failed'::text)) END,
                 mail_submission_started = false, mail_evidence_attempt = 0,
                 mail_evidence_next_at = NULL, lease_token = NULL, lease_until = NULL,
                 updated_at = clock_timestamp()
               WHERE workspace_id = $1 AND queue = 'mail_send' AND id = $2
                 AND job_type = 'mail.send' AND payload->>'provider' = 'gmail'
                 AND payload->>'submissionPhase' = 'submitting'
                 AND status = 'running' AND lease_token = $3 AND lease_until > clock_timestamp()
                 AND mail_submission_started IS TRUE
               RETURNING id, attempts
             ), finished AS (
               UPDATE facai.background_job_runs r
                 SET status = 'failed', finished_at = clock_timestamp(), error_code = $4
               FROM rejected WHERE r.workspace_id = $1 AND r.job_id = rejected.id
                 AND r.attempt = rejected.attempts AND r.status = 'running'
             )
             SELECT id FROM rejected",
        )
        .bind(self.workspace_id)
        .bind(id)
        .bind(lease_token)
        .bind(error_code)
        .bind(retry_at)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.is_some())
    }

    async fn claim_inner(
        &self,
        kinds: &[&str],
        lease_ms: i64,
        recover_expired: bool,
        notification_critical: Option<bool>,
        excluded_mail_accounts: Option<&[String]>,
    ) -> Result<Option<BackgroundJob>, DbError> {
        if kinds.is_empty() || kinds.iter().any(|k| !NAME_RE.is_match(k)) {
            return Err(DbError::InvalidInput("kinds".to_string()));
        }
        if !(1000..=3_600_000).contains(&lease_ms) {
            return Err(DbError::InvalidInput("lease_ms".to_string()));
        }
        let kinds_vec: Vec<String> = kinds.iter().map(|s| (*s).to_string()).collect();
        let excluded_vec: Option<Vec<String>> = excluded_mail_accounts.map(|s| s.to_vec());
        let lease_token = Uuid::new_v4();
        // Serialize only the claim transaction across processes. No external
        // request runs under this lock. The subsequent SQL snapshot sees all
        // committed running rows, including rows claimed by another instance.
        let mut tx = self.pool.begin().await?;
        if matches!(self.queue.as_str(), "mail_send" | "mail_mutations") {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 62487))")
                .bind(format!("{}:{}", self.queue, self.workspace_id))
                .execute(&mut *tx)
                .await?;
        }

        let row = sqlx::query(
            "WITH next AS (
               SELECT j.id, j.status, j.attempts,
                 CASE WHEN j.job_type = 'mail.send' AND j.payload->>'provider'='gmail' AND j.mail_submission_started IS TRUE
                   AND j.payload->>'receiptReconcilePending'='true' THEN GREATEST(64,j.attempts+1)
                   WHEN j.job_type = 'mail.send' AND j.payload->>'provider' = 'gmail'
                   AND j.payload ? 'queryErrorCount' AND j.mail_submission_started IS TRUE
                   THEN 64 ELSE j.max_attempts END AS max_attempts
                 FROM facai.background_jobs j
               WHERE j.workspace_id = $1 AND j.queue = $2 AND j.job_type = ANY($3::text[])
                 AND ($2 <> 'mail_mutations' OR NOT EXISTS (
                   SELECT 1 FROM facai.background_jobs older
                   WHERE older.workspace_id=j.workspace_id AND older.queue=j.queue
                     AND older.subject_ref=j.subject_ref AND older.id<>j.id
                     AND (
                       (older.status='running' AND older.lease_until>statement_timestamp())
                       OR (older.status IN ('pending','running')
                           AND (older.created_at, older.id) < (j.created_at, j.id)
                           AND (
                             older.status='running' OR older.next_run_at<=statement_timestamp()
                             OR (older.payload->>'threadRef' IS NOT NULL AND
                                 older.payload->>'threadRef'=j.payload->>'threadRef')
                             OR EXISTS (
                               SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(older.payload->'steps')='array' THEN older.payload->'steps' ELSE '[]'::jsonb END) a
                               CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.payload->'steps')='array' THEN j.payload->'steps' ELSE '[]'::jsonb END) b
                               WHERE a->>'id'=b->>'id'
                                  OR (a->'ids') ? (b->>'id')
                                  OR (b->'ids') ? (a->>'id')
                                  OR EXISTS (
                                    SELECT 1 FROM jsonb_array_elements_text(
                                      CASE WHEN jsonb_typeof(a->'ids')='array'
                                        THEN a->'ids' ELSE '[]'::jsonb END) x
                                    WHERE (b->'ids') ? x
                                  )
                             )
                           )
                       )
                     )
                 ))
                 AND ($2 <> 'mail_send' OR NOT EXISTS (
                   SELECT 1 FROM facai.background_jobs older
                   WHERE older.workspace_id = j.workspace_id
                     AND older.queue = 'mail_send'
                     AND older.id <> j.id
                     AND older.status = 'running'
                     AND older.lease_until > statement_timestamp()
                     AND COALESCE(NULLIF(older.payload->>'accountGrant', ''), NULLIF(older.payload->>'account_id', ''), older.payload->'archive_target'->>'grant', '')
                       = COALESCE(NULLIF(j.payload->>'accountGrant', ''), NULLIF(j.payload->>'account_id', ''), j.payload->'archive_target'->>'grant', '')
                 ))
                 AND ($8::text[] IS NULL OR NOT (
                   COALESCE(
                     NULLIF(j.payload->>'accountGrant', ''),
                     NULLIF(j.payload->>'account_id', ''),
                     j.payload->'archive_target'->>'grant',
                     ''
                   ) = ANY($8::text[])
                 ))
                 AND ($7::boolean IS NULL OR (
                       dedupe_key LIKE 'mail_health:send_failed:%'
                       OR dedupe_key LIKE 'mail_health:send_issue:%'
                       OR dedupe_key LIKE 'mail_health:mutation_failed:%'
                     ) = $7)
                 AND ((status = 'pending' AND next_run_at <= statement_timestamp())
                   OR ($6 AND status = 'running' AND (lease_until IS NULL OR lease_until <= statement_timestamp())))
               ORDER BY CASE WHEN status = 'running' THEN lease_until ELSE next_run_at END NULLS FIRST, id
               LIMIT 1 FOR UPDATE SKIP LOCKED
             ), expired AS (
               UPDATE facai.background_job_runs r SET status = 'failed', finished_at = clock_timestamp(), error_code = 'lease_expired'
               FROM next WHERE next.status = 'running' AND r.workspace_id = $1 AND r.job_id = next.id
                 AND r.attempt = next.attempts AND r.status = 'running'
             ), changed AS (
               UPDATE facai.background_jobs j SET
                 status = CASE WHEN next.attempts < next.max_attempts THEN 'running'
                   WHEN j.job_type = 'mail.send' AND (j.mail_submission_started IS TRUE
                     OR COALESCE(NULLIF(j.payload->>'submissionPhase', ''), j.payload->>'submission_phase', 'pending')
                       IN ('submitting', 'submitted_uncertain', 'accepted')) THEN 'blocked'
                   ELSE 'failed' END,
                 payload = CASE WHEN j.job_type='mail.send' AND j.payload->>'provider'='gmail' AND j.mail_submission_started IS TRUE
                   AND j.payload->>'receiptReconcilePending'='true' AND next.attempts < next.max_attempts
                   THEN jsonb_set(j.payload, '{receiptReconcilePending}', 'false'::jsonb)
                   WHEN j.job_type = 'mail.send' AND next.attempts >= next.max_attempts
                   THEN j.payload - 'rawMimeB64' - 'payload' - 'archive_snapshot'
                   ELSE j.payload END,
                 mail_evidence_next_at = CASE WHEN j.job_type = 'mail.send' AND next.attempts >= next.max_attempts
                   THEN NULL ELSE j.mail_evidence_next_at END,
                 attempts = CASE WHEN next.attempts < next.max_attempts THEN next.attempts + 1 ELSE next.attempts END,
                 lease_token = CASE WHEN next.attempts < next.max_attempts THEN $4::uuid END,
                 lease_until = CASE WHEN next.attempts < next.max_attempts THEN clock_timestamp() + ($5::bigint * interval '1 millisecond') END,
                 mail_submission_started = CASE WHEN j.job_type = 'mail.send'
                   AND COALESCE(NULLIF(j.payload->>'submissionPhase', ''), j.payload->>'submission_phase', 'pending') NOT IN ('submitting', 'submitted_uncertain', 'accepted')
                   AND j.mail_submission_started IS NOT TRUE
                   AND next.attempts < next.max_attempts
                   THEN false ELSE j.mail_submission_started END,
                 updated_at = clock_timestamp()
               FROM next WHERE j.workspace_id = $1 AND j.queue = $2 AND j.id = next.id
               RETURNING j.*
             ), exhausted_mail AS (
               UPDATE facai.background_job_runs r SET status = 'blocked',
                 finished_at = clock_timestamp(), error_code = 'send_unconfirmed'
               FROM changed j
               WHERE j.job_type = 'mail.send' AND j.status = 'blocked'
                 AND r.workspace_id = j.workspace_id AND r.job_id = j.id AND r.attempt = j.attempts
             ), expired_archive AS (
               UPDATE facai.background_job_runs r SET error_code = 'mail_sent_archive_failed'
               FROM changed f JOIN facai.background_jobs parent ON parent.workspace_id=f.workspace_id
                 AND parent.id::text=f.payload->>'send_job_id'
               WHERE f.job_type='mail.send_followup' AND f.status='failed'
                 AND jsonb_typeof(f.payload->'archive_target')='object'
                 AND parent.queue=f.queue AND parent.job_type='mail.send' AND parent.status='succeeded'
                 AND r.workspace_id=parent.workspace_id AND r.job_id=parent.id
                 AND r.attempt=parent.attempts AND r.error_code='mail_sent_archive_pending'
             ), started AS (
               INSERT INTO facai.background_job_runs (workspace_id, job_id, attempt, status)
               SELECT workspace_id, id, attempts, 'running' FROM changed WHERE status = 'running'
             )
             SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts, next_run_at, lease_token, lease_until, mail_submission_started, payload
             FROM changed WHERE status = 'running'",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(&kinds_vec)
        .bind(lease_token)
        .bind(lease_ms)
        .bind(recover_expired)
        .bind(notification_critical)
        .bind(excluded_vec)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(row.map(|r| row_to_job(&r)))
    }

    /// Reuse an identical unresolved operation, even after its progress
    /// cursor advances; completed operations may legitimately be repeated.
    pub async fn enqueue_mail_mutation(
        &self,
        subject: &str,
        key: &str,
        payload: &serde_json::Value,
    ) -> Result<BackgroundJob, DbError> {
        if self.queue != "mail_mutations" || !REF_RE.is_match(subject) || !REF_RE.is_match(key) {
            return Err(DbError::InvalidInput("mail mutation reference".to_owned()));
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 62488))")
            .bind(format!("mail_mutation:{}:{subject}", self.workspace_id))
            .execute(&mut *tx)
            .await?;
        let existing = sqlx::query(
            "SELECT id,workspace_id,queue,job_type,subject_ref,status,attempts,max_attempts,
                next_run_at,lease_token,lease_until,mail_submission_started,payload
             FROM facai.background_jobs WHERE workspace_id=$1 AND queue=$2 AND job_type='mail.mutate'
                AND subject_ref=$3 AND status IN ('pending','running')
                AND payload-'nextStep'-'failedSteps' = $4::jsonb-'nextStep'-'failedSteps'
             ORDER BY created_at,id LIMIT 1",
        ).bind(self.workspace_id).bind(&self.queue).bind(subject).bind(payload)
         .fetch_optional(&mut *tx).await?;
        let job = if let Some(row) = existing {
            row_to_job(&row)
        } else {
            let row = insert_job(JobTime::AfterSeconds(0))
                .bind(self.workspace_id)
                .bind(&self.queue)
                .bind("mail.mutate")
                .bind(subject)
                .bind(key)
                .bind(8_i16)
                .bind(payload)
                .fetch_one(&mut *tx)
                .await?;
            row_to_job(&row)
        };
        tx.commit().await?;
        Ok(job)
    }

    /// A pending action fences only overlapping messages in the same label
    /// domain. Independent threads/labels may be admitted without waiting for
    /// a previous provider attempt or its backoff.
    pub async fn has_pending_mail_mutation_targets(
        &self,
        subject: &str,
        thread_ref: &str,
        message_ids: &[String],
        domain: &str,
        started_at: chrono::DateTime<Utc>,
    ) -> Result<bool, DbError> {
        let found: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM facai.background_jobs j
             CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.payload->'steps')='array' THEN j.payload->'steps' ELSE '[]'::jsonb END) step
             WHERE j.workspace_id=$1 AND j.queue='mail_mutations' AND j.job_type='mail.mutate' AND j.subject_ref=$2
               AND (j.status IN ('pending','running') OR j.updated_at >= $6)
               AND (
                  j.payload->>'threadRef' = $3
                  OR step->>'id' = ANY($4::text[])
                  OR (step->'ids') ?| $4::text[]
               )
               AND CASE $5
                 WHEN 'read' THEN step->>'kind'='labels'
                   AND ((step->'add') ? 'UNREAD' OR (step->'remove') ? 'UNREAD')
                 WHEN 'star' THEN step->>'kind'='labels'
                   AND ((step->'add') ? 'STARRED' OR (step->'remove') ? 'STARRED')
                 ELSE step->>'kind'='trash' OR (step->>'kind'='labels'
                   AND ((step->'add') ?| ARRAY['INBOX','TRASH','SPAM']
                     OR (step->'remove') ?| ARRAY['INBOX','TRASH','SPAM']))
               END)",
        )
        .bind(self.workspace_id)
        .bind(subject)
        .bind(thread_ref)
        .bind(message_ids)
        .bind(domain)
        .bind(started_at)
        .fetch_one(&self.pool)
        .await?;
        Ok(found)
    }

    /// Receipt lookup is scoped by both the authenticated owner and resolved
    /// mailbox identity. Never return job payload or provider credentials.
    pub async fn mail_mutation_status_for_owner(
        &self,
        id: Uuid,
        owner: &str,
        workspace: Uuid,
        account: Uuid,
    ) -> Result<Option<(String, Option<String>)>, DbError> {
        let row = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT j.status, CASE WHEN j.status IN ('failed','blocked','cancelled') THEN
                 (SELECT r.error_code FROM facai.background_job_runs r
                  WHERE r.workspace_id=j.workspace_id AND r.job_id=j.id
                  ORDER BY r.attempt DESC LIMIT 1)
                 ELSE NULL END
             FROM facai.background_jobs j
             WHERE j.workspace_id=$1 AND j.queue='mail_mutations' AND j.job_type='mail.mutate'
               AND j.id=$2 AND j.subject_ref=$3 AND j.payload->>'ownerScope'=$4
               AND j.payload->>'workspaceId'=$5 AND j.payload->>'accountId'=$3",
        )
        .bind(self.workspace_id)
        .bind(id)
        .bind(account.to_string())
        .bind(owner)
        .bind(workspace.to_string())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    /// Persist the exact resumable mutation cursor only with the current lease.
    /// A crash before this checkpoint merely replays an idempotent label change.
    pub async fn checkpoint_mail_mutation(
        &self,
        id: Uuid,
        lease_token: Uuid,
        next_step: usize,
        failed_steps: usize,
    ) -> Result<bool, DbError> {
        if self.queue != "mail_mutations" {
            return Err(DbError::InvalidInput("mutation queue".to_owned()));
        }
        let progress = i64::try_from(next_step)
            .map_err(|_| DbError::InvalidInput("mutation cursor".to_owned()))?;
        let failures = i64::try_from(failed_steps)
            .map_err(|_| DbError::InvalidInput("mutation failures".to_owned()))?;
        let result = sqlx::query(
            "UPDATE facai.background_jobs SET payload=jsonb_set(jsonb_set(payload,'{nextStep}',to_jsonb($4::bigint),true),'{failedSteps}',to_jsonb($5::bigint),true),
               updated_at=clock_timestamp() WHERE workspace_id=$1 AND queue='mail_mutations'
               AND id=$2 AND lease_token=$3 AND status='running' AND lease_until>clock_timestamp()"
        ).bind(self.workspace_id).bind(id).bind(lease_token).bind(progress).bind(failures).execute(&self.pool).await?;
        Ok(result.rows_affected() == 1)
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
                 status = CASE
                   WHEN job_type='mail.send' AND payload->>'provider'='gmail' AND mail_submission_started IS TRUE AND payload->>'receiptReconcilePending'='true' AND $5 IN ('blocked','failed') THEN 'pending'
                   WHEN $5 = 'failed' AND $7::timestamptz IS NOT NULL AND attempts <
                     CASE WHEN job_type='mail.send' AND payload->>'provider'='gmail'
                       AND payload ? 'queryErrorCount' AND mail_submission_started IS TRUE
                       THEN 64 ELSE max_attempts END THEN 'pending'
                   WHEN job_type = 'mail.send' AND (
                     mail_submission_started IS TRUE
                     OR COALESCE(NULLIF(payload->>'submissionPhase', ''), payload->>'submission_phase', 'pending') IN ('submitting', 'submitted_uncertain', 'accepted')
                   ) AND $5 = 'failed' THEN 'blocked'
                   ELSE $5 END,
                 next_run_at = CASE WHEN job_type='mail.send' AND payload->>'provider'='gmail' AND mail_submission_started IS TRUE AND payload->>'receiptReconcilePending'='true' AND $5 IN ('blocked','failed') THEN clock_timestamp() ELSE COALESCE($7::timestamptz, next_run_at) END,
                 payload = CASE WHEN job_type='mail.send' AND payload->>'provider'='gmail' AND mail_submission_started IS TRUE AND payload->>'receiptReconcilePending'='true' AND $5 IN ('blocked','failed')
                   THEN (payload - 'rawMimeB64') || jsonb_build_object('receiptReconcilePending', true, 'reconcileAttempt', 0, 'queryErrorCount', 0)
                   ELSE CASE WHEN job_type = 'mail.send' AND NOT
                   ($5 = 'failed' AND $7::timestamptz IS NOT NULL AND attempts <
                     CASE WHEN payload->>'provider'='gmail' AND payload ? 'queryErrorCount'
                       AND mail_submission_started IS TRUE THEN 64 ELSE max_attempts END)
                   THEN payload - 'rawMimeB64' - 'payload' - 'archive_snapshot' ELSE payload END END,
                 mail_submission_started = CASE WHEN job_type = 'mail.send'
                   AND (payload->>'provider' IS DISTINCT FROM 'gmail' OR mail_submission_started IS NOT TRUE)
                   AND COALESCE(NULLIF(payload->>'submissionPhase', ''), payload->>'submission_phase', 'pending') NOT IN ('submitting', 'submitted_uncertain', 'accepted')
                   AND $5 = 'failed' AND $7::timestamptz IS NOT NULL AND attempts < max_attempts
                   THEN NULL ELSE mail_submission_started END,
                 mail_evidence_next_at = CASE
                   WHEN job_type = 'mail.send' AND $5 = 'failed' AND $7::timestamptz IS NOT NULL AND attempts <
                     CASE WHEN payload->>'provider'='gmail' AND payload ? 'queryErrorCount'
                       AND mail_submission_started IS TRUE THEN 64 ELSE max_attempts END
                     AND ((payload->>'provider' = 'gmail' AND mail_submission_started IS TRUE)
                       OR COALESCE(NULLIF(payload->>'submissionPhase', ''), payload->>'submission_phase', 'pending') IN ('submitting', 'submitted_uncertain', 'accepted'))
                     THEN $7::timestamptz
                   WHEN job_type = 'mail.send' AND $5 <> 'blocked'
                     THEN NULL
                   ELSE mail_evidence_next_at END,
                 lease_token = NULL, lease_until = NULL, updated_at = clock_timestamp()
               WHERE workspace_id = $1 AND queue = $2 AND id = $3 AND lease_token = $4
                 AND status = 'running' AND lease_until > clock_timestamp()
               RETURNING *
             ), finished AS (
               UPDATE facai.background_job_runs r SET
                 status = CASE WHEN changed.status = 'blocked' THEN 'blocked' WHEN changed.status='pending' THEN 'failed' ELSE $5 END,
                 finished_at = clock_timestamp(),
                 error_code = CASE WHEN changed.status = 'blocked' AND $5 = 'failed'
                                   THEN 'send_unconfirmed' ELSE $6 END
               FROM changed WHERE r.workspace_id = changed.workspace_id AND r.job_id = changed.id
                 AND r.attempt = changed.attempts AND r.status = 'running'
             ), archive_result AS (
               UPDATE facai.background_job_runs r
                 SET error_code=CASE WHEN f.status='failed' THEN 'mail_sent_archive_failed' END
               FROM changed f JOIN facai.background_jobs parent ON parent.workspace_id=f.workspace_id
                 AND parent.id::text=f.payload->>'send_job_id'
               WHERE f.job_type='mail.send_followup' AND f.status IN ('succeeded','failed')
                 AND jsonb_typeof(f.payload->'archive_target')='object'
                 AND parent.queue=f.queue AND parent.job_type='mail.send' AND parent.status='succeeded'
                 AND r.workspace_id=parent.workspace_id AND r.job_id=parent.id
                 AND r.attempt=parent.attempts AND r.error_code='mail_sent_archive_pending'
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

    /// Record positive provider evidence before touching tracking, local threads,
    /// or folders. That proof must never regress to a sendable state.
    pub async fn record_mail_accept(
        &self,
        id: Uuid,
        lease_token: Uuid,
        message_id: &str,
        thread_id: Option<&str>,
        followup_warning: Option<&str>,
    ) -> Result<bool, DbError> {
        self.record_mail_accept_with_followup(
            id,
            lease_token,
            message_id,
            thread_id,
            followup_warning,
            None,
        )
        .await
    }

    /// Atomically persist provider send acceptance and (optionally) enqueue a
    /// decoupled `mail.send_followup` job in the same SQL statement so no crash
    /// window exists between acceptance and folder archive/restore.
    pub async fn record_mail_accept_with_followup(
        &self,
        id: Uuid,
        lease_token: Uuid,
        message_id: &str,
        thread_id: Option<&str>,
        followup_warning: Option<&str>,
        followup_payload: Option<&serde_json::Value>,
    ) -> Result<bool, DbError> {
        self.record_mail_accept_with_followups(
            id,
            lease_token,
            message_id,
            thread_id,
            followup_warning,
            followup_payload,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record_mail_accept_with_followups(
        &self,
        id: Uuid,
        lease_token: Uuid,
        message_id: &str,
        thread_id: Option<&str>,
        followup_warning: Option<&str>,
        followup_payload: Option<&serde_json::Value>,
        projection_payload: Option<&serde_json::Value>,
    ) -> Result<bool, DbError> {
        let recorded = sqlx::query_scalar::<_, Uuid>(
            "WITH accepted AS (
                UPDATE facai.background_jobs SET
                  status = 'succeeded', lease_token = NULL, lease_until = NULL,
                  payload = (payload - 'rawMimeB64' - 'payload' - 'archive_snapshot') || jsonb_build_object(
                    'provider_message_id', $5::text, 'provider_thread_id', $6::text,
                    'accepted_at', clock_timestamp()
                  ), updated_at = clock_timestamp()
                WHERE workspace_id = $1 AND queue = $2 AND id = $3 AND lease_token = $4
                  AND job_type = 'mail.send' AND status = 'running' AND lease_until > clock_timestamp()
                  AND (payload->>'provider' IS DISTINCT FROM 'gmail'
                    OR coalesce(nullif(payload->>'gmailMessageId',''), $5::text) = $5::text)
                RETURNING id, attempts, subject_ref
              ), finished AS (
                UPDATE facai.background_job_runs r
                SET status = 'succeeded', finished_at = clock_timestamp(), error_code = $7
                FROM accepted WHERE r.workspace_id = $1 AND r.job_id = accepted.id
                  AND r.attempt = accepted.attempts AND r.status = 'running'
              ), enqueued_followup AS (
                INSERT INTO facai.background_jobs
                  (workspace_id, queue, job_type, subject_ref, dedupe_key, status, max_attempts, payload)
                SELECT
                  $1, $2, 'mail.send_followup', accepted.subject_ref,
                  'followup:' || accepted.id::text, 'pending', 5, $8::jsonb
                FROM accepted
                WHERE $8::jsonb IS NOT NULL
                ON CONFLICT (workspace_id, queue, job_type, dedupe_key) DO NOTHING
              ), enqueued_projection AS (
                INSERT INTO facai.background_jobs
                  (workspace_id, queue, job_type, subject_ref, dedupe_key, status, max_attempts, payload)
                SELECT $1, $2, 'mail.send_projection', accepted.subject_ref,
                  'projection:' || accepted.id::text, 'pending', 12, $9::jsonb
                FROM accepted WHERE $9::jsonb IS NOT NULL
                ON CONFLICT (workspace_id, queue, job_type, dedupe_key) DO NOTHING
              ) SELECT id FROM accepted",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(id)
        .bind(lease_token)
        .bind(message_id)
        .bind(thread_id)
        .bind(followup_warning)
        .bind(followup_payload)
        .bind(projection_payload)
        .fetch_optional(&self.pool)
        .await?;
        Ok(recorded.is_some())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record_gmail_send_receipt_fenced(
        &self,
        job_id: Uuid,
        mailbox_ws: Uuid,
        mailbox_id: Uuid,
        expected_generation: i32,
        grant_ref: &str,
        expected_content_digest: &str,
        gmail_message_id: &str,
        gmail_thread_id: Option<&str>,
        gmail_rfc_message_id: Option<&str>,
    ) -> Result<bool, DbError> {
        let recorded = sqlx::query_scalar::<_, bool>(
            "SELECT facai.record_gmail_send_receipt_fenced($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        )
        .bind(self.workspace_id)
        .bind(job_id)
        .bind(mailbox_ws)
        .bind(mailbox_id)
        .bind(expected_generation)
        .bind(grant_ref)
        .bind(expected_content_digest)
        .bind(gmail_message_id)
        .bind(gmail_thread_id)
        .bind(gmail_rfc_message_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(recorded)
    }

    pub async fn read_gmail_send_receipt(
        &self,
        job_id: Uuid,
    ) -> Result<Option<(String, Option<String>, Option<String>)>, DbError> {
        let row = sqlx::query_as::<_, (String, Option<String>, Option<String>)>(
            "SELECT gmail_message_id, gmail_thread_id, gmail_rfc_message_id
             FROM facai.read_gmail_send_receipt($1, $2)",
        )
        .bind(self.workspace_id)
        .bind(job_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    pub async fn persist_gmail_send_job_payload(
        &self,
        job_id: Uuid,
        lease_token: Uuid,
        new_payload: &serde_json::Value,
    ) -> Result<bool, DbError> {
        let saved = sqlx::query_scalar::<_, bool>(
            "SELECT facai.persist_gmail_send_job_payload($1, $2, $3, $4)",
        )
        .bind(self.workspace_id)
        .bind(job_id)
        .bind(lease_token)
        .bind(new_payload)
        .fetch_one(&self.pool)
        .await?;
        Ok(saved)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record_gmail_send_rfc_id(
        &self,
        job_id: Uuid,
        gmail_message_id: &str,
        gmail_rfc_message_id: &str,
        mailbox_ws: Uuid,
        mailbox_id: Uuid,
        auth_generation: i32,
        grant_ref: &str,
    ) -> Result<bool, DbError> {
        let recorded = sqlx::query_scalar::<_, bool>(
            "SELECT facai.record_gmail_send_rfc_id($1,$2,$3,$4,$5,$6,$7,$8)",
        )
        .bind(self.workspace_id)
        .bind(job_id)
        .bind(gmail_message_id)
        .bind(gmail_rfc_message_id)
        .bind(mailbox_ws)
        .bind(mailbox_id)
        .bind(auth_generation)
        .bind(grant_ref)
        .fetch_one(&self.pool)
        .await?;
        Ok(recorded)
    }

    pub async fn find_mail_send(
        &self,
        id: Option<Uuid>,
        intent: Option<&str>,
    ) -> Result<Option<BackgroundJob>, DbError> {
        let row = sqlx::query(
            "SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts,
                 next_run_at, lease_token, lease_until, mail_submission_started,
                 next_run_at > clock_timestamp() AS run_at_in_future,
                 CASE WHEN scheduled_send IS NOT NULL THEN
                    (payload - 'payload' - 'rawMimeB64') || jsonb_build_object('scheduledSend', true)
                    ELSE payload - 'payload' END AS payload
             FROM facai.background_jobs
             WHERE workspace_id = $1 AND queue = $2 AND job_type = 'mail.send'
               AND (id = $3 OR dedupe_key = $4)",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(id)
        .bind(intent)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| row_to_job(&r)))
    }

    pub async fn list_mail_send_history(
        &self,
        owner_scope: &str,
        app_id: &str,
        region: &str,
        grant_id: &str,
        include_thread_refs: bool,
    ) -> Result<(Vec<MailSendHistoryRow>, bool), DbError> {
        if self.queue != "mail_send" {
            return Err(DbError::InvalidInput("mail send queue".to_owned()));
        }
        const LIMIT: usize = 40;
        let rows = sqlx::query(
            "WITH recent_bounces AS MATERIALIZED (
               SELECT * FROM facai.recent_mail_outbox_bounces($3, $4, $5, $2)
             ), candidates AS (
               SELECT j.id, j.workspace_id, j.status, j.attempts, j.next_run_at, j.lease_until,
                      j.mail_submission_started,
                      j.created_at, j.updated_at, j.payload->>'sent_copy_confirmed_at' AS sent_copy_confirmed_at,
                      j.payload->>'provider_thread_id' AS provider_thread_id,
                      COALESCE(j.payload->>'provider'='gmail' AND j.payload->>'submissionPhase'='accepted'
                          AND nullif(j.payload->>'gmailMessageId','') IS NOT NULL, false) AS provider_accepted,
                      GREATEST(j.updated_at,b.reported_at) AS activity_at,
                      CASE WHEN j.status IN ('pending', 'running') THEN 0
                           WHEN j.status IN ('blocked', 'failed') OR b.job_id IS NOT NULL THEN 1
                           ELSE 2 END AS priority
               FROM facai.background_jobs j
               LEFT JOIN recent_bounces b ON b.job_id=j.id
               WHERE j.workspace_id = $1 AND j.queue = 'mail_send' AND j.job_type = 'mail.send'
                 AND j.payload ? 'owner_scope' AND j.payload->>'owner_scope' = $2
                 AND COALESCE(j.payload->>'not_admitted','false') <> 'true'
                 AND NOT (j.attempts=0 AND j.status='pending' AND j.next_run_at>statement_timestamp()
                          AND j.scheduled_send IS NOT NULL)
                 AND j.payload->>'app_id' = $3 AND j.payload->>'region' = $4
                 AND j.payload->>'account_id' = $5
                 AND (j.status IN ('pending','running','blocked','failed')
                      OR j.updated_at >= statement_timestamp() - interval '7 days'
                      OR b.job_id IS NOT NULL)
             ), ranked AS (
               SELECT *, row_number() OVER (PARTITION BY priority ORDER BY activity_at DESC,id DESC) AS bucket_row
               FROM candidates
             ), visible AS MATERIALIZED (
               SELECT * FROM ranked
               ORDER BY CASE WHEN bucket_row <= CASE priority WHEN 0 THEN 8 ELSE 12 END
                             THEN 0 ELSE 1 END,priority,activity_at DESC,id DESC
               LIMIT $6
             )
             SELECT v.*, v.next_run_at > clock_timestamp() AS run_at_in_future,
                    r.error_code, failure.smtp_code, failure.reported_at,
                    target.conversation_id AS bounce_conversation_id, target.thread_id AS bounce_thread_id
             FROM visible v
             LEFT JOIN facai.background_job_runs r
               ON r.workspace_id = v.workspace_id AND r.job_id = v.id AND r.attempt = v.attempts
             LEFT JOIN LATERAL facai.get_mail_delivery_failure($3,$4,$5,v.id) failure
               ON v.status = 'succeeded'
             LEFT JOIN LATERAL facai.resolve_local_mail_conversation_target($3,$4,$5,
               CASE WHEN $7::boolean AND failure.smtp_code BETWEEN 500 AND 599
                    THEN v.provider_thread_id END) target
               ON target.provider_thread_id=v.provider_thread_id
             ORDER BY v.priority,v.activity_at DESC,v.id DESC",
        )
        .bind(self.workspace_id)
        .bind(owner_scope)
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind((LIMIT + 1) as i64)
        .bind(include_thread_refs)
        .fetch_all(&self.pool)
        .await?;
        let truncated = rows.len() > LIMIT;
        let items = rows
            .into_iter()
            .take(LIMIT)
            .map(|row| MailSendHistoryRow {
                id: row.get("id"),
                status: row.get("status"),
                attempts: row.get("attempts"),
                run_at: row.get("next_run_at"),
                run_at_in_future: row.get("run_at_in_future"),
                lease_until: row.get("lease_until"),
                mail_submission_started: row.get("mail_submission_started"),
                created_at: row.get("created_at"),
                updated_at: row.get("updated_at"),
                error_code: row.get("error_code"),
                sent_copy_confirmed_at: row.get("sent_copy_confirmed_at"),
                provider_accepted: row.get("provider_accepted"),
                bounce_smtp_code: row.get("smtp_code"),
                bounce_reported_at: row.get("reported_at"),
                bounce_conversation_id: row.get("bounce_conversation_id"),
                bounce_thread_id: row.get("bounce_thread_id"),
            })
            .collect();
        Ok((items, truncated))
    }

    pub async fn cancel_unsent_mail(&self, id: Uuid) -> Result<Option<BackgroundJob>, DbError> {
        let row = sqlx::query(
            "WITH owned AS MATERIALIZED (
               SELECT id, next_run_at FROM facai.background_jobs
               WHERE workspace_id = $1 AND queue = $2 AND id = $3 AND job_type = 'mail.send'
                 AND status = 'pending' AND attempts = 0 AND scheduled_send IS NULL FOR UPDATE
             ), checked AS MATERIALIZED (
               SELECT id, next_run_at, clock_timestamp() AS checked_at FROM owned
             ), cancelled AS (
               UPDATE facai.background_jobs j SET status = 'cancelled',
                 payload = j.payload - 'rawMimeB64' - 'payload' - 'archive_snapshot',
                 updated_at = checked.checked_at
               FROM checked WHERE j.id = checked.id AND j.workspace_id = $1
                 AND checked.next_run_at > checked.checked_at
               RETURNING j.*
             ), unlinked AS (
               SELECT facai.cancel_mail_send_intent(payload->>'app_id', payload->>'region',
                 payload->>'account_id', payload->>'request_key')
               FROM cancelled WHERE payload->>'source_thread' IS NOT NULL
             )
             SELECT id, workspace_id, queue, job_type, subject_ref, status, attempts, max_attempts,
               next_run_at, lease_token, lease_until, payload FROM cancelled
             CROSS JOIN (SELECT count(*) FROM unlinked) applied",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| row_to_job(&r)))
    }

    pub async fn cancel(&self, id: Uuid) -> Result<Option<BackgroundJob>, DbError> {
        let row = sqlx::query(
            "UPDATE facai.background_jobs SET status = 'cancelled', updated_at = clock_timestamp()
             WHERE workspace_id = $1 AND queue = $2 AND id = $3 AND status = 'pending'
               AND scheduled_send IS NULL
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
        match row {
            Some(row) => Ok(row.try_get("error_code")?),
            None => Ok(None),
        }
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

    /// Return the earliest pending job timestamp for this workspace & queue so workers
    /// can schedule adaptive wakeups without constant 1s polling.
    pub async fn next_pending_run_at(&self) -> Result<Option<DateTime<Utc>>, DbError> {
        let row: (Option<DateTime<Utc>>,) = sqlx::query_as(
            "SELECT MIN(next_run_at)
             FROM facai.background_jobs
             WHERE workspace_id = $1 AND queue = $2 AND status = 'pending'",
        )
        .bind(self.workspace_id)
        .bind(&self.queue)
        .fetch_one(&self.pool)
        .await?;
        Ok(row.0)
    }

    /// Recover pending jobs due soon (within `window_secs`) from PostgreSQL so a
    /// restarted or wiped Redis ZSET can re-index active schedules without reviving
    /// cancelled, succeeded, failed, or blocked jobs.
    pub async fn list_upcoming_pending(
        pool: &PgPool,
        window_secs: i64,
        limit: i64,
    ) -> Result<Vec<PendingJobSchedule>, DbError> {
        // Subject references and payloads are not part of wakeup recovery.
        // In particular, schema-compatible legacy jobs may have no subject.
        let rows: Vec<(Uuid, Uuid, String, String, DateTime<Utc>)> = sqlx::query_as(
            "SELECT id, workspace_id, queue, job_type, next_run_at
             FROM facai.background_jobs
             WHERE status = 'pending'
               AND next_run_at <= now() + make_interval(secs => $1::integer)
             ORDER BY next_run_at, id
             LIMIT $2",
        )
        .bind(window_secs.clamp(1, 86_400) as i32)
        .bind(limit.clamp(1, 512))
        .fetch_all(pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(id, workspace_id, queue, kind, run_at)| PendingJobSchedule {
                    id,
                    workspace_id,
                    queue,
                    kind,
                    run_at,
                },
            )
            .collect())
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
        run_at_in_future: row.try_get("run_at_in_future").unwrap_or(false),
        lease_token: row.try_get("lease_token").ok().flatten(),
        lease_until: row.try_get("lease_until").ok().flatten(),
        mail_submission_started: row.try_get("mail_submission_started").ok().flatten(),
        payload: row.try_get("payload").ok().flatten(),
    }
}
