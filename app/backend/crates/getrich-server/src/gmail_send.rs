use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use uuid::Uuid;

use getrich_core::contracts::job_queue::{JobOutcome, JobQueueStore};
use getrich_db::gmail::PostgresGmailStore;
use getrich_db::jobs::{BackgroundJobQueue, SYSTEM_WORKSPACE_ID};
use getrich_integrations::gmail::types::{GmailError, GmailErrorKind, GmailSettings};
use getrich_integrations::gmail::{GmailClient, RequestPriority};

use crate::gmail_auth::GmailTokenManager;
use crate::integration_settings::SavedGmailSettings;

const RECONCILE_DELAYS_SECS: &[u64] = &[3, 5, 15, 60];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GmailSendJobPayload {
    pub provider: String,
    #[serde(default, rename = "owner_scope")]
    pub owner_scope: String,
    #[serde(default, rename = "app_id")]
    pub app_id: String,
    #[serde(default)]
    pub region: String,
    #[serde(default, rename = "account_id")]
    pub account_id: String,
    pub account_grant: String,
    pub request_key: String,
    #[serde(default)]
    pub content_digest: String,
    pub rfc_message_id: String,
    #[serde(default)]
    pub recipient_emails: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub raw_mime_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_uuid: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_generation: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracking_token_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_archive_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub frozen_inbox_message_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_last_message_id: Option<String>,
    #[serde(default)]
    pub submission_phase: String,
    /// Durable one-time retry after Google definitively rejected a send with HTTP 401.
    #[serde(default)]
    pub auth_retry_used: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_thread_id: Option<String>,
    #[serde(
        default,
        rename = "provider_message_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub provider_message_id: Option<String>,
    #[serde(
        default,
        rename = "provider_thread_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub provider_thread_id: Option<String>,
    #[serde(
        default,
        rename = "sent_copy_confirmed_at",
        skip_serializing_if = "Option::is_none"
    )]
    pub sent_copy_confirmed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_error: Option<String>,
    #[serde(default)]
    pub reconcile_attempt: usize,
}

#[derive(Clone)]
pub struct GmailSendProcessor {
    pub pool: PgPool,
    pub store: PostgresGmailStore,
    pub client: GmailClient,
    pub token_manager: GmailTokenManager,
}

impl GmailSendProcessor {
    pub fn new(
        pool: PgPool,
        store: PostgresGmailStore,
        client: GmailClient,
        token_manager: GmailTokenManager,
    ) -> Self {
        Self {
            pool,
            store,
            client,
            token_manager,
        }
    }

    /// Executes one claimed `mail_send` job.
    /// Legacy Nylas jobs (`provider != "gmail"`) are immediately blocked without sending.
    pub async fn process_job(
        &self,
        queue: &BackgroundJobQueue,
        job_id: Uuid,
        lease_token: Uuid,
        raw_payload: Option<serde_json::Value>,
        saved: &SavedGmailSettings,
        override_origin: Option<&str>,
    ) {
        let Some(raw_val) = raw_payload else {
            let _ = JobQueueStore::finish(
                queue,
                job_id,
                lease_token,
                &JobOutcome::Blocked {
                    error_code: "nylas_migrated_blocked".to_string(),
                },
            )
            .await;
            return;
        };

        let provider_tag = raw_val
            .get("provider")
            .and_then(|v| v.as_str())
            .unwrap_or("nylas");
        if provider_tag != "gmail" {
            let _ = JobQueueStore::finish(
                queue,
                job_id,
                lease_token,
                &JobOutcome::Blocked {
                    error_code: "nylas_migrated_blocked".to_string(),
                },
            )
            .await;
            return;
        }

        let Ok(mut payload) = serde_json::from_value::<GmailSendJobPayload>(raw_val) else {
            let _ = JobQueueStore::finish(
                queue,
                job_id,
                lease_token,
                &JobOutcome::Failed {
                    error_code: "invalid_mail_input".to_string(),
                },
            )
            .await;
            return;
        };

        // The durable fence, not an in-memory or historical JSON phase, is
        // authoritative. Older builds could crash between the two writes.
        let fence_started = match queue
            .mail_submission_may_have_started(job_id, lease_token)
            .await
        {
            Ok(Some(started)) => started,
            Ok(None) => return, // claim lost; never issue an external request
            Err(err) => {
                tracing::warn!(%job_id, error = %err, "Failed to read durable Gmail submission fence");
                return;
            }
        };
        let post_submission = fence_started
            || matches!(
                payload.submission_phase.as_str(),
                "submitting" | "submitted_uncertain" | "accepted"
            );
        if post_submission
            && !matches!(
                payload.submission_phase.as_str(),
                "submitting" | "submitted_uncertain" | "accepted"
            )
        {
            payload.submission_phase = "submitted_uncertain".to_string();
            payload.raw_mime_b64.clear();
            if self
                .persist_job_payload(job_id, lease_token, &payload)
                .await
                .is_err()
            {
                return;
            }
        }

        let Some((ws, acct, _, auth_status, _sub, auth_gen)) = self
            .store
            .resolve_account_identity(&payload.account_grant)
            .await
            .ok()
            .flatten()
        else {
            let outcome = if post_submission {
                payload.raw_mime_b64.clear();
                let _ = self
                    .persist_job_payload(job_id, lease_token, &payload)
                    .await;
                JobOutcome::Blocked {
                    error_code: "send_unconfirmed".to_string(),
                }
            } else {
                JobOutcome::Failed {
                    error_code: "mail_not_connected".to_string(),
                }
            };
            finish_send_job(queue, job_id, lease_token, &outcome).await;
            return;
        };

        if payload.account_uuid.is_some_and(|u| u != acct)
            || payload.auth_generation.is_some_and(|g| g != auth_gen)
        {
            payload.raw_mime_b64.clear();
            let _ = self
                .persist_job_payload(job_id, lease_token, &payload)
                .await;
            let code = if post_submission {
                "send_unconfirmed"
            } else {
                "identity_changed_reauth_required"
            };
            finish_send_job(
                queue,
                job_id,
                lease_token,
                &JobOutcome::Blocked {
                    error_code: code.to_string(),
                },
            )
            .await;
            return;
        }

        if auth_status != "active" {
            let outcome = if post_submission {
                payload.raw_mime_b64.clear();
                let _ = self
                    .persist_job_payload(job_id, lease_token, &payload)
                    .await;
                JobOutcome::Blocked {
                    error_code: "send_unconfirmed".to_string(),
                }
            } else {
                JobOutcome::Failed {
                    error_code: "provider_auth".to_string(),
                }
            };
            finish_send_job(queue, job_id, lease_token, &outcome).await;
            return;
        }

        // A cooldown belongs to this mailbox only. Yield the worker rather than
        // waiting behind a slow mailbox's Retry-After.
        if let Some(delay) = self
            .client
            .quota()
            .cooldown_remaining(&payload.account_grant)
            .await
        {
            finish_send_job(
                queue,
                job_id,
                lease_token,
                &JobOutcome::Retry {
                    delay_secs: delay.as_secs().saturating_add(1),
                    error_code: "provider_limit".to_string(),
                },
            )
            .await;
            return;
        }

        let settings = saved.settings(override_origin.map(str::to_string));
        let credentials = match self
            .token_manager
            .get_valid_credentials(&self.store, &self.client, &settings, ws, acct, false)
            .await
        {
            Ok(tok) => tok,
            Err(err) => {
                tracing::warn!(%job_id, code = err.code, kind = ?err.kind, post_submission, "Gmail send token acquisition failed");
                let outcome = if post_submission {
                    if err.is_retryable_read() {
                        JobOutcome::Retry {
                            delay_secs: 15,
                            error_code: "send_uncertain_reconciling".to_string(),
                        }
                    } else {
                        payload.raw_mime_b64.clear();
                        let _ = self
                            .persist_job_payload(job_id, lease_token, &payload)
                            .await;
                        JobOutcome::Blocked {
                            error_code: "send_unconfirmed".to_string(),
                        }
                    }
                } else if err.is_retryable_read() {
                    JobOutcome::Retry {
                        delay_secs: 15,
                        error_code: err.code.to_string(),
                    }
                } else {
                    JobOutcome::Failed {
                        error_code: err.code.to_string(),
                    }
                };
                finish_send_job(queue, job_id, lease_token, &outcome).await;
                return;
            }
        };

        // Reauthorization may have raced the identity lookup while obtaining credentials.
        // Never send or reconcile with a token from a different authorization generation.
        if credentials.auth_generation != auth_gen {
            payload.raw_mime_b64.clear();
            let _ = self
                .persist_job_payload(job_id, lease_token, &payload)
                .await;
            finish_send_job(
                queue,
                job_id,
                lease_token,
                &JobOutcome::Blocked {
                    error_code: if post_submission {
                        "send_unconfirmed"
                    } else {
                        "identity_changed_reauth_required"
                    }
                    .to_string(),
                },
            )
            .await;
            return;
        }
        let access_token = credentials.tokens.access_token.as_str();

        // If submission was already started, uncertain, or accepted, NEVER re-submit.
        // Only perform read-only reconciliation via known ID / rfc822msgid in SENT.
        if post_submission {
            self.run_reconciliation(
                queue,
                job_id,
                lease_token,
                &mut payload,
                &settings,
                access_token,
            )
            .await;
            return;
        }

        // Validate the cloud draft before arming the fence. Sending itself will
        // carry the full frozen MIME in the same request that consumes the draft.
        // A revision check alone is not an atomic compare-and-send guarantee.
        if let Some(ref draft_id) = payload.draft_id {
            match self
                .client
                .get_draft(&settings, &payload.account_grant, access_token, draft_id)
                .await
            {
                Ok(remote) => {
                    if let Some(ref expected_rev) = payload.draft_revision {
                        let actual_rev = crate::routes::mail_drafts::gmail_draft_revision(&remote);
                        if actual_rev.as_deref() != Some(expected_rev.as_str()) {
                            payload.raw_mime_b64.clear();
                            let _ = self
                                .persist_job_payload(job_id, lease_token, &payload)
                                .await;
                            finish_send_job(
                                queue,
                                job_id,
                                lease_token,
                                &JobOutcome::Failed {
                                    error_code: "mail_draft_conflict".to_string(),
                                },
                            )
                            .await;
                            return;
                        }
                    }
                }
                Err(err) => {
                    let outcome = if err.is_retryable_read() {
                        JobOutcome::Retry {
                            delay_secs: err.retry_after.map(|d| d.as_secs()).unwrap_or(15),
                            error_code: err.code.to_string(),
                        }
                    } else {
                        payload.raw_mime_b64.clear();
                        let _ = self
                            .persist_job_payload(job_id, lease_token, &payload)
                            .await;
                        JobOutcome::Failed {
                            error_code: "mail_draft_conflict".to_string(),
                        }
                    };
                    finish_send_job(queue, job_id, lease_token, &outcome).await;
                    return;
                }
            }
        }

        // Reserve quota BEFORE the irreversible boundary and renew the lease
        // so a request can never start after waiting out its claim.
        let generation = match self.client.admit_send(&payload.account_grant).await {
            Ok(generation) => generation,
            Err(delay) => {
                finish_send_job(
                    queue,
                    job_id,
                    lease_token,
                    &JobOutcome::Retry {
                        delay_secs: delay.as_secs().saturating_add(1),
                        error_code: "provider_limit".to_string(),
                    },
                )
                .await;
                return;
            }
        };
        if !matches!(queue.renew(job_id, lease_token, 120_000).await, Ok(true)) {
            return;
        }
        // Persist durable DB submit fence AND lease-checked payload fence before issuing POST.
        match queue.begin_mail_submission(job_id, lease_token, true).await {
            Ok(true) => {}
            Ok(false) => {
                // Fence already tripped or lease lost: do not POST.
                return;
            }
            Err(err) => {
                tracing::warn!(%job_id, error = %err, "Gmail send failed to acquire durable submission fence");
                finish_send_job(
                    queue,
                    job_id,
                    lease_token,
                    &JobOutcome::Retry {
                        delay_secs: 10,
                        error_code: "database_unavailable".to_string(),
                    },
                )
                .await;
                return;
            }
        }
        // begin_mail_submission atomically recorded both the durable fence
        // and the JSON phase. This assignment is purely the local copy.
        payload.submission_phase = "submitting".to_string();

        // Gmail documents drafts.send with id + message.raw. It consumes the
        // selected draft and submits these exact approved bytes in one request,
        // instead of updating mutable state and later sending/deleting by ID.
        let send_res = self
            .client
            .send_admitted(
                &settings,
                &payload.account_grant,
                access_token,
                payload.draft_id.as_deref(),
                &payload.raw_mime_b64,
                payload.thread_id.as_deref(),
                generation,
            )
            .await;

        match send_res {
            Ok(msg) => {
                payload.submission_phase = "accepted".to_string();
                payload.gmail_message_id = Some(msg.id.clone());
                payload.gmail_thread_id = msg.thread_id.clone();
                payload.provider_message_id = Some(msg.id.clone());
                payload.provider_thread_id = msg.thread_id.clone();
                payload.raw_mime_b64.clear();
                if self
                    .persist_job_payload(job_id, lease_token, &payload)
                    .await
                    .is_err()
                {
                    return;
                }

                self.run_reconciliation(
                    queue,
                    job_id,
                    lease_token,
                    &mut payload,
                    &settings,
                    access_token,
                )
                .await;
            }
            Err(err) if err.uncertain_submission => {
                // Timeout / 5xx / network drop: mark uncertain and schedule read-only reconciliation.
                payload.submission_phase = "submitted_uncertain".to_string();
                if self
                    .persist_job_payload(job_id, lease_token, &payload)
                    .await
                    .is_err()
                {
                    return;
                }
                let delay = RECONCILE_DELAYS_SECS.first().copied().unwrap_or(3);
                tracing::warn!(%job_id, delay_secs = delay, "Gmail send submission uncertain; entering read-only reconciliation");
                finish_send_job(
                    queue,
                    job_id,
                    lease_token,
                    &JobOutcome::Retry {
                        delay_secs: delay,
                        error_code: "send_uncertain_reconciling".to_string(),
                    },
                )
                .await;
            }
            Err(err) if err.status == Some(401) && !payload.auth_retry_used => {
                // A definitive HTTP 401 is a rejection, not an ambiguous transport failure.
                // Refresh only the exact failed authorization; persist the one-time retry
                // flag atomically with the cleared fence and preserved approved MIME.
                let refresh = self
                    .token_manager
                    .refresh_after_unauthorized(&self.store, &self.client, &settings, &credentials)
                    .await;
                let (code, retry_at) = match refresh {
                    Ok(_) => ("provider_auth_retry", Some(chrono::Utc::now())),
                    Err(refresh_error) => {
                        tracing::warn!(%job_id, code = refresh_error.code, "Gmail rejected send and token refresh failed");
                        (refresh_error.code, None)
                    }
                };
                if let Err(db_err) = queue
                    .finish_gmail_rejection(job_id, lease_token, code, retry_at)
                    .await
                {
                    tracing::warn!(%job_id, error = %db_err, "Failed to persist definite Gmail 401 rejection");
                }
            }
            Err(err)
                if matches!(
                    err.kind,
                    GmailErrorKind::RateLimited | GmailErrorKind::QuotaExceeded
                ) =>
            {
                // Only a definite provider rejection may reset the fence.
                // Finish the rejection and requeue in one durable transaction.
                let secs = err.retry_after.map(|d| d.as_secs()).unwrap_or(15);
                let delay = i64::try_from(secs).unwrap_or(86_400).clamp(1, 86_400);
                let retry_at = chrono::Utc::now() + chrono::Duration::seconds(delay);
                tracing::warn!(%job_id, code = err.code, retry_after_secs = secs, "Gmail send rate-limited before commit; scheduling retry");
                if let Err(db_err) = queue
                    .finish_gmail_rejection(job_id, lease_token, err.code, Some(retry_at))
                    .await
                {
                    tracing::warn!(%job_id, error = %db_err, "Failed to persist definite Gmail send rejection");
                }
            }
            Err(err) => {
                // Definitive 4xx rejection, no send. Persist terminal state,
                // strip sensitive MIME, and clear the fence atomically.
                tracing::warn!(%job_id, code = err.code, kind = ?err.kind, "Gmail send rejected before commit");
                if let Err(db_err) = queue
                    .finish_gmail_rejection(job_id, lease_token, err.code, None)
                    .await
                {
                    tracing::warn!(%job_id, error = %db_err, "Failed to persist definite Gmail send rejection");
                }
            }
        }
    }

    async fn run_reconciliation(
        &self,
        queue: &BackgroundJobQueue,
        job_id: Uuid,
        lease_token: Uuid,
        payload: &mut GmailSendJobPayload,
        settings: &GmailSettings,
        access_token: &str,
    ) {
        match self.reconcile_sent(payload, settings, access_token).await {
            Ok(Some(sent)) => {
                let msg_id = sent.id.clone();
                let thread_id = sent.thread_id.clone();
                let followup = payload.auto_archive_thread_id.as_ref()
                    .filter(|_| !payload.frozen_inbox_message_ids.is_empty())
                    .map(|tid| serde_json::json!({
                        "send_job_id": job_id, "archive_target": {
                            "grant": payload.account_grant, "account_uuid": payload.account_uuid,
                            "auth_generation": payload.auth_generation,
                            "thread_id": tid, "message_ids":payload.frozen_inbox_message_ids,
                            "sent_id": sent.id, "sent_date":sent.internal_date,
                        }
                    }));
                payload.gmail_message_id.get_or_insert(msg_id.clone());
                payload.provider_message_id.get_or_insert(msg_id);
                if let Some(tid) = thread_id {
                    payload.gmail_thread_id.get_or_insert(tid.clone());
                    payload.provider_thread_id.get_or_insert(tid);
                }
                payload.sent_copy_confirmed_at = Some(chrono::Utc::now().to_rfc3339());
                // Followup state belongs to its durable run result, not a
                // stale copy of a warning in the send payload.
                payload.archive_error = None;
                payload.raw_mime_b64.clear();
                if self
                    .persist_job_payload(job_id, lease_token, payload)
                    .await
                    .is_err()
                {
                    return;
                }
                if !matches!(
                    queue
                        .record_mail_accept_with_followup(
                            job_id,
                            lease_token,
                            payload.gmail_message_id.as_deref().unwrap_or(""),
                            payload.gmail_thread_id.as_deref(),
                            followup.as_ref().map(|_| "mail_sent_archive_pending"),
                            followup.as_ref(),
                        )
                        .await,
                    Ok(true)
                ) {
                    return;
                }
                if let Some(ref digest) = payload.tracking_token_digest {
                    let archive =
                        getrich_db::mail_archive::MailArchiveStore::new(self.pool.clone());
                    let _ = archive
                        .confirm_receipt(
                            &payload.app_id,
                            &payload.region,
                            &payload.account_grant,
                            digest,
                            payload.gmail_message_id.as_deref().unwrap_or(""),
                            payload.gmail_thread_id.as_deref(),
                        )
                        .await;
                }
                if let Ok(Some((ws, acct, account_email, _))) = self
                    .store
                    .resolve_account_scope(&payload.account_grant)
                    .await
                    && let Ok(full_msg) = self
                        .client
                        .get_message(
                            settings,
                            &payload.account_grant,
                            access_token,
                            payload.gmail_message_id.as_deref().unwrap_or(""),
                            "full",
                            RequestPriority::Interactive,
                        )
                        .await
                {
                    let sync_engine = crate::gmail_sync::GmailSyncEngine::new(
                        self.store.clone(),
                        self.client.clone(),
                        self.token_manager.clone(),
                    );
                    let _ = sync_engine
                        .persist_message_resource(ws, acct, &account_email, &full_msg)
                        .await;
                }
                let _ = sqlx::query_scalar::<_, i32>(
                    "SELECT facai.correlate_pending_gmail_dsns($1, $2, $3)",
                )
                .bind(&payload.app_id)
                .bind(&payload.region)
                .bind(&payload.account_grant)
                .fetch_one(&self.pool)
                .await;
            }
            Ok(None) => {
                if payload.reconcile_attempt < RECONCILE_DELAYS_SECS.len() {
                    let delay = RECONCILE_DELAYS_SECS[payload.reconcile_attempt];
                    payload.reconcile_attempt += 1;
                    if self
                        .persist_job_payload(job_id, lease_token, payload)
                        .await
                        .is_err()
                    {
                        return;
                    }
                    finish_send_job(
                        queue,
                        job_id,
                        lease_token,
                        &JobOutcome::Retry {
                            delay_secs: delay,
                            error_code: "send_uncertain_reconciling".to_string(),
                        },
                    )
                    .await;
                } else {
                    tracing::error!(%job_id, attempts = payload.reconcile_attempt, "Gmail send unconfirmed after bounded reconciliation attempts");
                    payload.raw_mime_b64.clear();
                    if let Err(persist_err) =
                        self.persist_job_payload(job_id, lease_token, payload).await
                    {
                        tracing::warn!(%job_id, reason = persist_err, "Failed to strip MIME payload on unconfirmed send");
                    }
                    finish_send_job(
                        queue,
                        job_id,
                        lease_token,
                        &JobOutcome::Blocked {
                            error_code: "send_unconfirmed".to_string(),
                        },
                    )
                    .await;
                }
            }
            Err(err) => {
                if payload.reconcile_attempt < RECONCILE_DELAYS_SECS.len() {
                    payload.reconcile_attempt += 1;
                    let _ = self.persist_job_payload(job_id, lease_token, payload).await;
                    let secs = err.retry_after.map(|d| d.as_secs()).unwrap_or(15);
                    tracing::warn!(%job_id, code = err.code, retry_after_secs = secs, "Gmail send reconciliation query failed; retrying");
                    finish_send_job(
                        queue,
                        job_id,
                        lease_token,
                        &JobOutcome::Retry {
                            delay_secs: secs,
                            error_code: err.code.to_string(),
                        },
                    )
                    .await;
                } else {
                    tracing::error!(%job_id, code = err.code, "Gmail send reconciliation exhausted on query errors; blocking resend");
                    payload.raw_mime_b64.clear();
                    let _ = self.persist_job_payload(job_id, lease_token, payload).await;
                    finish_send_job(
                        queue,
                        job_id,
                        lease_token,
                        &JobOutcome::Blocked {
                            error_code: "send_unconfirmed".to_string(),
                        },
                    )
                    .await;
                }
            }
        }
    }

    async fn reconcile_sent(
        &self,
        payload: &GmailSendJobPayload,
        settings: &GmailSettings,
        access_token: &str,
    ) -> Result<Option<getrich_integrations::gmail::types::MessageResource>, GmailError> {
        let clean_rfc = payload
            .rfc_message_id
            .trim()
            .trim_matches(|c| c == '<' || c == '>');
        let mut sent_msg: Option<getrich_integrations::gmail::types::MessageResource> = None;

        if let Some(ref known_id) = payload.gmail_message_id {
            match self
                .client
                .get_message(
                    settings,
                    &payload.account_grant,
                    access_token,
                    known_id,
                    "metadata",
                    RequestPriority::Interactive,
                )
                .await
            {
                Ok(msg) => {
                    let has_sent = msg.label_ids.iter().any(|l| l == "SENT");
                    let header_matches = msg
                        .payload
                        .as_ref()
                        .and_then(|p| {
                            p.headers
                                .iter()
                                .find(|h| h.name.eq_ignore_ascii_case("Message-ID"))
                        })
                        .map(|h| h.value.trim().trim_matches(|c| c == '<' || c == '>'))
                        == Some(clean_rfc);
                    if has_sent && header_matches {
                        sent_msg = Some(msg);
                    }
                }
                Err(err) if err.kind == GmailErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
        }

        if sent_msg.is_none() {
            let found = self
                .client
                .find_sent_message_by_rfc_msgid(
                    settings,
                    &payload.account_grant,
                    access_token,
                    &payload.rfc_message_id,
                )
                .await?;
            if let Some(msg) = found {
                if let Some(ref known_id) = payload.gmail_message_id
                    && msg.id != *known_id
                {
                    return Err(GmailError::new(
                        GmailErrorKind::InvalidResponse,
                        "invalid_response",
                        "Gmail SENT reconciliation matched a different message ID",
                    ));
                }
                sent_msg = Some(msg);
            }
        }

        Ok(sent_msg)
    }

    /// Archive followup is separate from delivery. It may retry only the
    /// frozen eligible message IDs, and never calls a send endpoint.
    async fn process_archive_followup(
        &self,
        queue: &BackgroundJobQueue,
        job_id: Uuid,
        lease_token: Uuid,
        raw: Option<serde_json::Value>,
        saved: &SavedGmailSettings,
        override_origin: Option<&str>,
    ) {
        #[derive(Deserialize)]
        struct ArchiveTarget {
            grant: String,
            account_uuid: Option<Uuid>,
            auth_generation: Option<i32>,
            thread_id: String,
            message_ids: Vec<String>,
            sent_id: String,
            sent_date: Option<i64>,
        }
        let target = raw
            .and_then(|v| v.get("archive_target").cloned())
            .and_then(|v| serde_json::from_value::<ArchiveTarget>(v).ok());
        let Some(target) = target else {
            finish_send_job(
                queue,
                job_id,
                lease_token,
                &JobOutcome::Failed {
                    error_code: "mail_sent_archive_failed".into(),
                },
            )
            .await;
            return;
        };
        let result = async {
            let Some((ws, acct, _, status, _, generation)) = self
                .store
                .resolve_account_identity(&target.grant)
                .await
                .ok()
                .flatten()
            else {
                return Err(None);
            };
            if status != "active"
                || target.account_uuid != Some(acct)
                || target.auth_generation != Some(generation)
            {
                return Err(None);
            }
            if let Some(delay) = self.client.quota().cooldown_remaining(&target.grant).await {
                return Err(Some(delay.as_secs().saturating_add(1)));
            }
            let settings = saved.settings(override_origin.map(str::to_string));
            let token = self
                .token_manager
                .get_valid_access_token(&self.store, &self.client, &settings, ws, acct, false)
                .await
                .map_err(|e| {
                    e.is_retryable_read().then(|| {
                        e.retry_after
                            .map(|v| v.as_secs().saturating_add(1))
                            .unwrap_or(15)
                    })
                })?;
            let thread = self
                .client
                .get_thread(
                    &settings,
                    &target.grant,
                    &token,
                    &target.thread_id,
                    "metadata",
                    RequestPriority::Interactive,
                )
                .await
                .map_err(|e| {
                    e.is_retryable_read().then(|| {
                        e.retry_after
                            .map(|v| v.as_secs().saturating_add(1))
                            .unwrap_or(15)
                    })
                })?;
            // A late inbound message or missing sent date must not archive a
            // newly active conversation. The frozen IDs additionally bound every mutation.
            if target.sent_date.is_none()
                || thread.messages.iter().any(|m| {
                    m.id != target.sent_id
                        && !target.message_ids.contains(&m.id)
                        && !m.label_ids.iter().any(|l| l == "SENT")
                        && m.internal_date
                            .is_none_or(|d| d >= target.sent_date.unwrap_or(0))
                })
            {
                return Ok(());
            }
            for mid in &target.message_ids {
                if !matches!(queue.renew(job_id, lease_token, 120_000).await, Ok(true)) {
                    return Err(Some(15));
                }
                if thread
                    .messages
                    .iter()
                    .any(|m| m.id == *mid && m.label_ids.iter().any(|l| l == "INBOX"))
                {
                    self.client
                        .modify_message_labels(
                            &settings,
                            &target.grant,
                            &token,
                            mid,
                            &[],
                            &["INBOX"],
                        )
                        .await
                        .map_err(|e| {
                            e.is_retryable_read().then(|| {
                                e.retry_after
                                    .map(|v| v.as_secs().saturating_add(1))
                                    .unwrap_or(15)
                            })
                        })?;
                }
            }
            let confirmed_ids = target
                .message_ids
                .iter()
                .filter(|mid| thread.messages.iter().any(|m| m.id == **mid))
                .cloned()
                .collect::<Vec<_>>();
            getrich_db::mail_archive::MailArchiveStore::new(self.pool.clone())
                .patch_gmail_message_labels(
                    &settings.client_id,
                    "google",
                    &target.grant,
                    &confirmed_ids,
                    &[],
                    &["INBOX"],
                )
                .await
                .map_err(|_| Some(15))?;
            Ok(())
        };
        let outcome = match tokio::time::timeout(Duration::from_secs(90), result).await {
            Ok(Ok(())) => JobOutcome::Succeeded,
            Ok(Err(None)) => JobOutcome::Failed {
                error_code: "mail_sent_archive_failed".into(),
            },
            Ok(Err(Some(delay))) => JobOutcome::Retry {
                delay_secs: delay,
                error_code: "mail_sent_archive_failed".into(),
            },
            Err(_) => JobOutcome::Retry {
                delay_secs: 15,
                error_code: "mail_sent_archive_failed".into(),
            },
        };
        finish_send_job(queue, job_id, lease_token, &outcome).await;
    }

    async fn persist_job_payload(
        &self,
        job_id: Uuid,
        lease_token: Uuid,
        payload: &GmailSendJobPayload,
    ) -> Result<(), &'static str> {
        let val = serde_json::to_value(payload).unwrap_or(serde_json::Value::Null);
        let res = sqlx::query(
            "UPDATE facai.background_jobs
             SET payload = $2, updated_at = clock_timestamp()
             WHERE workspace_id = $1 AND id = $3 AND status = 'running' AND lease_token = $4
               AND lease_until > clock_timestamp()",
        )
        .bind(SYSTEM_WORKSPACE_ID)
        .bind(val)
        .bind(job_id)
        .bind(lease_token)
        .execute(&self.pool)
        .await
        .map_err(|_| "database_unavailable")?;
        if res.rows_affected() != 1 {
            return Err("lost_lease");
        }
        Ok(())
    }
}

async fn finish_send_job(
    queue: &BackgroundJobQueue,
    job_id: Uuid,
    lease_token: Uuid,
    outcome: &JobOutcome,
) {
    if let Err(err) = JobQueueStore::finish(queue, job_id, lease_token, outcome).await {
        tracing::warn!(%job_id, error = %err, "Failed to finish Gmail send job outcome");
    }
}

pub async fn supervise_gmail_send(
    processor: Arc<GmailSendProcessor>,
    mut settings_rx: watch::Receiver<Option<SavedGmailSettings>>,
    override_origin: Option<String>,
    mut stopping: watch::Receiver<bool>,
) {
    let queue =
        match BackgroundJobQueue::new(processor.pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send") {
            Ok(q) => q,
            Err(err) => {
                tracing::error!(error = %err, "Failed to initialize Gmail send job queue");
                return;
            }
        };
    let mut last_claim_warn: Option<std::time::Instant> = None;
    let mut prefer_followup = false;

    loop {
        if *stopping.borrow() {
            return;
        }
        let snapshot = settings_rx.borrow_and_update().clone();
        let Some(saved) = snapshot.filter(|s| s.enabled) else {
            tokio::select! {
                _ = stopping.wait_for(|v| *v) => return,
                res = settings_rx.changed() => if res.is_err() { return; },
            }
            continue;
        };

        let claimed = if prefer_followup {
            match queue.claim_mail_followup(120_000).await {
                Ok(None) => queue.claim(&["mail.send"], 120_000).await,
                other => other,
            }
        } else {
            match queue.claim(&["mail.send"], 120_000).await {
                Ok(None) => queue.claim_mail_followup(120_000).await,
                other => other,
            }
        };
        prefer_followup = !prefer_followup;

        match claimed {
            Ok(Some(job)) => {
                let Some(lease_token) = job.lease_token else {
                    continue;
                };
                let raw_payload = job.payload.clone();
                if job.kind == "mail.send_followup" {
                    processor
                        .process_archive_followup(
                            &queue,
                            job.id,
                            lease_token,
                            raw_payload,
                            &saved,
                            override_origin.as_deref(),
                        )
                        .await;
                } else {
                    // Bound preflight/read wait even when another request starts
                    // a long provider cooldown after the initial admission check.
                    if tokio::time::timeout(
                        Duration::from_secs(100),
                        processor.process_job(
                            &queue,
                            job.id,
                            lease_token,
                            raw_payload,
                            &saved,
                            override_origin.as_deref(),
                        ),
                    )
                    .await
                    .is_err()
                    {
                        finish_send_job(
                            &queue,
                            job.id,
                            lease_token,
                            &JobOutcome::Retry {
                                delay_secs: 15,
                                error_code: "provider_unavailable".into(),
                            },
                        )
                        .await;
                    }
                }
            }
            Ok(None) => {
                tokio::select! {
                    biased;
                    _ = stopping.wait_for(|v| *v) => return,
                    _ = settings_rx.changed() => {}
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
            }
            Err(err) => {
                let should_warn =
                    last_claim_warn.is_none_or(|t| t.elapsed() >= Duration::from_secs(30));
                if should_warn {
                    tracing::warn!(error = %err, "Gmail send supervisor failed to claim job");
                    last_claim_warn = Some(std::time::Instant::now());
                }
                tokio::select! {
                    biased;
                    _ = stopping.wait_for(|v| *v) => return,
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
            }
        }
    }
}
