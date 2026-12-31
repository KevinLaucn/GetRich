use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use uuid::Uuid;

use getrich_core::contracts::job_queue::{JobOutcome, JobQueueStore};
use getrich_db::gmail::PostgresGmailStore;
use getrich_db::jobs::{BackgroundJobQueue, GmailSubmissionFence, SYSTEM_WORKSPACE_ID};
use getrich_integrations::gmail::types::{GmailError, GmailErrorKind, GmailSettings};
use getrich_integrations::gmail::{GmailClient, RequestPriority};

use crate::gmail_auth::GmailTokenManager;
use crate::integration_settings::SavedGmailSettings;

const RECONCILE_DELAYS_SECS: &[u64] = &[3, 5, 15, 60, 300, 900, 1800, 3600, 21600, 86400];
const SEND_CONCURRENCY: usize = 4;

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
    /// Hash of the immutable client intent, before any remote preflight.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub intent_digest: String,
    pub rfc_message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_rfc_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_email: Option<String>,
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
    #[serde(default)]
    pub query_error_count: usize,
}

#[derive(Clone)]
pub struct GmailSendProcessor {
    pub pool: PgPool,
    pub store: PostgresGmailStore,
    pub client: GmailClient,
    pub token_manager: GmailTokenManager,
    pub infra: Option<Arc<getrich_infra::InfraRuntime>>,
    // Bound at runtime boot. Queued work can outlive an administrator change.
    sender_scope: Option<String>,
    // Same lock as OAuth callback, settings writes, Watch and unlink.
    // None is for isolated processors/fixtures without integration admin.
    archive_configuration_lifecycle: Option<Arc<tokio::sync::Mutex<()>>>,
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
            infra: None,
            sender_scope: None,
            archive_configuration_lifecycle: None,
        }
    }

    pub fn with_infra(mut self, infra: Arc<getrich_infra::InfraRuntime>) -> Self {
        self.infra = Some(infra);
        self
    }

    pub fn with_sender_authority(
        mut self,
        crypto: &getrich_core::crypto::CredentialCrypto,
        admin: Option<&str>,
    ) -> Self {
        self.sender_scope = Some(crate::notifications::mail_send_owner_scope(
            crypto,
            &admin.unwrap_or_default().trim().to_ascii_lowercase(),
        ));
        self
    }

    pub fn with_archive_lifecycle(mut self, lock: Arc<tokio::sync::Mutex<()>>) -> Self {
        self.archive_configuration_lifecycle = Some(lock);
        self
    }

    /// Match unlink's lock order. Watch gets credentials before taking the
    /// configuration lock; OAuth callback commits under configuration alone.
    /// No caller may refresh a token while these guards are held.
    async fn lock_archive_lifecycle(
        &self,
        workspace: Uuid,
        account: Uuid,
    ) -> (
        tokio::sync::OwnedMutexGuard<()>,
        Option<tokio::sync::OwnedMutexGuard<()>>,
    ) {
        let mailbox = self
            .token_manager
            .lock_account_lifecycle(workspace, account)
            .await;
        let configuration = match &self.archive_configuration_lifecycle {
            Some(lock) => Some(lock.clone().lock_owned().await),
            None => None,
        };
        (mailbox, configuration)
    }

    /// Executes one claimed `mail_send` job.
    /// Non-Gmail or malformed legacy jobs (`provider != "gmail"`) are immediately blocked without sending.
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

        match queue.read_gmail_send_receipt(job_id).await {
            Ok(Some((msg_id, tid, rfc_id))) => {
                payload.submission_phase = "accepted".to_string();
                payload.gmail_message_id = Some(msg_id.clone());
                payload.provider_message_id = Some(msg_id);
                if let Some(tid) = tid {
                    payload.gmail_thread_id.get_or_insert(tid.clone());
                    payload.provider_thread_id.get_or_insert(tid);
                }
                if let Some(rfc_id) = rfc_id {
                    payload.gmail_rfc_message_id.get_or_insert(rfc_id);
                }
                payload.raw_mime_b64.clear();
            }
            Ok(None) => {}
            Err(err) => {
                tracing::warn!(%job_id, error = %err, "Failed to read immutable Gmail send receipt; deferring job");
                return;
            }
        }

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
        // Never turn an already submitted job into a definite rejection.
        // After admission the only allowed operation is receipt reconciliation.
        if !post_submission
            && !payload.owner_scope.is_empty()
            && self
                .sender_scope
                .as_ref()
                .is_some_and(|owner| owner != &payload.owner_scope)
        {
            finish_send_job(queue, job_id, lease_token, &identity_changed_outcome(false)).await;
            return;
        }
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

        let identity = match self
            .store
            .resolve_account_identity(&payload.account_grant)
            .await
        {
            Ok(identity) => identity,
            Err(err) => {
                tracing::warn!(%job_id, error = %err, post_submission, "Gmail send identity lookup unavailable");
                finish_send_job(queue, job_id, lease_token, &database_lookup_retry()).await;
                return;
            }
        };
        let Some((ws, acct, _, auth_status, _sub, auth_gen)) = identity else {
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
            finish_send_job(
                queue,
                job_id,
                lease_token,
                &identity_changed_outcome(post_submission),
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
        let mut credentials = match self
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
                &identity_changed_outcome(post_submission),
            )
            .await;
            return;
        }
        // If submission was already started, uncertain, or accepted, NEVER re-submit.
        // Only perform read-only reconciliation via known ID / rfc822msgid in SENT.
        if post_submission {
            self.run_reconciliation(
                queue,
                job_id,
                lease_token,
                &mut payload,
                &settings,
                &credentials,
            )
            .await;
            return;
        }

        // Older queued Gmail jobs may lack the intent content digest. Freeze a
        // domain-separated digest of the exact immutable submission parameters
        // *before* the irreversible POST, under this job's live lease. Already
        // submitted jobs above remain read-only, even if a legacy digest is absent.
        // Never infer an authorization generation for an incomplete legacy job.
        if payload.account_uuid != Some(acct)
            || payload.auth_generation != Some(auth_gen)
            || payload.raw_mime_b64.is_empty()
        {
            payload.raw_mime_b64.clear();
            let _ = self
                .persist_job_payload(job_id, lease_token, &payload)
                .await;
            finish_send_job(
                queue,
                job_id,
                lease_token,
                &JobOutcome::Failed {
                    error_code: "invalid_mail_input".to_string(),
                },
            )
            .await;
            return;
        }
        if payload.content_digest.is_empty() {
            use sha2::{Digest, Sha256};
            let frozen = serde_json::json!([
                "getrich-gmail-legacy-frozen-mime-v1",
                payload.account_grant,
                payload.account_uuid,
                payload.auth_generation,
                payload.request_key,
                payload.rfc_message_id,
                payload.raw_mime_b64,
                payload.thread_id,
                payload.draft_id,
                payload.draft_revision
            ]);
            payload.content_digest = hex::encode(Sha256::digest(frozen.to_string().as_bytes()));
            if self
                .persist_job_payload(job_id, lease_token, &payload)
                .await
                .is_err()
            {
                return;
            }
        }

        // Validate the cloud draft before arming the fence. Sending itself will
        // carry the full frozen MIME in the same request that consumes the draft.
        // A revision check alone is not an atomic compare-and-send guarantee.
        if let Some(ref draft_id) = payload.draft_id {
            let remote = read_send_draft_preflight(
                &self.token_manager,
                &self.store,
                &self.client,
                &settings,
                &payload.account_grant,
                draft_id,
                &mut credentials,
            )
            .await;
            match remote {
                Ok(remote) => {
                    if let Some(ref expected_rev) = payload.draft_revision {
                        let actual_rev = crate::routes::mail_drafts::gmail_draft_revision(&remote);
                        if actual_rev.as_deref() != Some(expected_rev.as_str()) {
                            let error_code = if actual_rev.is_some() {
                                "mail_draft_conflict"
                            } else {
                                "invalid_response"
                            };
                            payload.raw_mime_b64.clear();
                            let _ = self
                                .persist_job_payload(job_id, lease_token, &payload)
                                .await;
                            finish_send_job(
                                queue,
                                job_id,
                                lease_token,
                                &JobOutcome::Failed {
                                    error_code: error_code.to_string(),
                                },
                            )
                            .await;
                            return;
                        }
                    }
                }
                Err(err) => {
                    let outcome = draft_preflight_outcome(&err);
                    if matches!(&outcome, JobOutcome::Failed { .. }) {
                        payload.raw_mime_b64.clear();
                        let _ = self
                            .persist_job_payload(job_id, lease_token, &payload)
                            .await;
                    }
                    finish_send_job(queue, job_id, lease_token, &outcome).await;
                    return;
                }
            }
        }

        let access_token = credentials.tokens.access_token.as_str();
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
        match queue
            .begin_gmail_submission(
                job_id,
                lease_token,
                ws,
                acct,
                auth_gen,
                &payload.account_grant,
                &settings.client_id,
            )
            .await
        {
            Ok(GmailSubmissionFence::Started) => {}
            Ok(GmailSubmissionFence::IdentityChanged) => {
                // A rebind during quota wait is a definite pre-submission failure.
                payload.raw_mime_b64.clear();
                let _ = self
                    .persist_job_payload(job_id, lease_token, &payload)
                    .await;
                finish_send_job(queue, job_id, lease_token, &identity_changed_outcome(false)).await;
                return;
            }
            Ok(GmailSubmissionFence::NotAcquired) => {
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
                let actual_rfc = msg
                    .payload
                    .as_ref()
                    .and_then(|p| {
                        p.headers
                            .iter()
                            .find(|h| h.name.eq_ignore_ascii_case("Message-ID"))
                    })
                    .and_then(|h| {
                        getrich_integrations::gmail::mime::normalize_rfc_message_id(&h.value)
                    });
                match queue
                    .record_gmail_send_receipt_fenced(
                        job_id,
                        ws,
                        acct,
                        auth_gen,
                        &payload.account_grant,
                        &payload.content_digest,
                        &msg.id,
                        msg.thread_id.as_deref(),
                        actual_rfc.as_deref(),
                    )
                    .await
                {
                    Ok(true) => {}
                    Ok(false) => {
                        tracing::warn!(%job_id, "Fenced Gmail send receipt rejected due to identity or digest mismatch");
                        return;
                    }
                    Err(err) => {
                        tracing::warn!(%job_id, error = %err, "Failed fenced Gmail send receipt persistence; falling back to lease persist");
                    }
                }
                payload.submission_phase = "accepted".to_string();
                payload.gmail_message_id = Some(msg.id.clone());
                payload.gmail_thread_id = msg.thread_id.clone();
                payload.provider_message_id = Some(msg.id.clone());
                payload.provider_thread_id = msg.thread_id.clone();
                if let Some(rfc) = actual_rfc {
                    payload.gmail_rfc_message_id = Some(rfc);
                }
                payload.raw_mime_b64.clear();
                if self
                    .persist_job_payload(job_id, lease_token, &payload)
                    .await
                    .is_err()
                {
                    // Fenced receipt already persisted gmail_message_id; safe for takeover worker to reconcile.
                    return;
                }

                self.run_reconciliation(
                    queue,
                    job_id,
                    lease_token,
                    &mut payload,
                    &settings,
                    &credentials,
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
        credentials: &getrich_db::gmail::StoredGmailCredentials,
    ) {
        let mut result = self
            .reconcile_sent(payload, settings, &credentials.tokens.access_token)
            .await;
        if matches!(&result, Err(err) if err.status == Some(401)) {
            result = match self
                .token_manager
                .refresh_after_unauthorized(&self.store, &self.client, settings, credentials)
                .await
            {
                Ok(refreshed) if refreshed.auth_generation == credentials.auth_generation => {
                    self.reconcile_sent(payload, settings, &refreshed.tokens.access_token)
                        .await
                }
                Ok(_) => Err(GmailError::new(
                    GmailErrorKind::AuthRevoked,
                    "provider_auth",
                    "Reconciliation authorization changed",
                )),
                Err(err) => Err(err),
            };
        }
        match result {
            Ok(Some(sent)) => {
                let msg_id = sent.id.clone();
                let thread_id = sent.thread_id.clone();
                if let Some(actual_rfc) = sent
                    .payload
                    .as_ref()
                    .and_then(|p| {
                        p.headers
                            .iter()
                            .find(|h| h.name.eq_ignore_ascii_case("Message-ID"))
                    })
                    .and_then(|h| {
                        getrich_integrations::gmail::mime::normalize_rfc_message_id(&h.value)
                    })
                {
                    payload.gmail_rfc_message_id = Some(actual_rfc);
                }
                let followup = payload.auto_archive_thread_id.as_ref()
                    .filter(|_| !payload.frozen_inbox_message_ids.is_empty())
                    .map(|tid| serde_json::json!({
                        "send_job_id": job_id, "archive_target": {
                            "grant": payload.account_grant, "account_uuid": payload.account_uuid,
                            "auth_generation": payload.auth_generation, "app_id": payload.app_id,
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
                let projection = serde_json::json!({
                    "send_job_id": job_id,
                    "account_id": payload.account_grant,
                    "account_uuid": payload.account_uuid,
                    "auth_generation": payload.auth_generation,
                    "app_id": payload.app_id,
                    "region": payload.region,
                    "message_id": payload.gmail_message_id,
                    "thread_id": payload.gmail_thread_id,
                    "tracking_digest": payload.tracking_token_digest,
                });
                if !matches!(
                    queue
                        .record_mail_accept_with_followups(
                            job_id,
                            lease_token,
                            payload.gmail_message_id.as_deref().unwrap_or(""),
                            payload.gmail_thread_id.as_deref(),
                            followup.as_ref().map(|_| "mail_sent_archive_pending"),
                            followup.as_ref(),
                            Some(&projection),
                        )
                        .await,
                    Ok(true)
                ) {
                    tracing::warn!(%job_id, "Gmail SENT confirmation could not finalize under current lease; durable reconciliation will recover");
                }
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
                // Transient query failures (429 / 5xx / network timeout) must NOT consume
                // normal SENT reconciliation attempts; track them separately with a generous cap.
                const MAX_QUERY_ERRORS: usize = 24;
                if payload.query_error_count < MAX_QUERY_ERRORS {
                    payload.query_error_count += 1;
                    if self
                        .persist_job_payload(job_id, lease_token, payload)
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let backoff = 15_u64
                        .saturating_mul(1_u64 << (payload.query_error_count - 1).min(8))
                        .min(3600);
                    let secs = err
                        .retry_after
                        .map(|d| d.as_secs().saturating_add(1))
                        .unwrap_or(0)
                        .max(backoff);
                    // An extremely long provider cooling period is not a
                    // license to schedule unbounded recovery or to resend.
                    if secs > 86_400 {
                        finish_send_job(
                            queue,
                            job_id,
                            lease_token,
                            &JobOutcome::Blocked {
                                error_code: "send_unconfirmed".to_string(),
                            },
                        )
                        .await;
                        return;
                    }
                    tracing::warn!(%job_id, code = err.code, query_errors = payload.query_error_count, retry_after_secs = secs, "Gmail send reconciliation query failed; retrying without consuming send confirmation window");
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
                    let from_matches = match payload.from_email.as_deref() {
                        Some(expected_from) => {
                            let from_header = msg.payload.as_ref().and_then(|p| {
                                p.headers
                                    .iter()
                                    .find(|h| h.name.eq_ignore_ascii_case("From"))
                                    .map(|h| h.value.as_str())
                            });
                            from_header.is_none_or(|raw| {
                                let parsed =
                                    getrich_integrations::gmail::mime::parse_address_list(raw);
                                parsed.is_empty()
                                    || parsed
                                        .iter()
                                        .any(|a| a.email.eq_ignore_ascii_case(expected_from))
                            })
                        }
                        None => true,
                    };
                    // When Gmail already returned a trusted message ID and it is present in SENT
                    // under the same authorized mailbox, accept it even if Google rewrote Message-ID.
                    if msg.id == *known_id && has_sent && from_matches {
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

    /// All post-send projection work is retriable without any send endpoint.
    async fn process_projection_followup(
        &self,
        queue: &BackgroundJobQueue,
        job_id: Uuid,
        lease_token: Uuid,
        raw: Option<serde_json::Value>,
        saved: &SavedGmailSettings,
        override_origin: Option<&str>,
    ) {
        #[derive(Deserialize)]
        struct Target {
            #[serde(default)]
            send_job_id: Option<Uuid>,
            account_id: String,
            account_uuid: Option<Uuid>,
            auth_generation: Option<i32>,
            app_id: String,
            region: String,
            message_id: String,
            thread_id: Option<String>,
            tracking_digest: Option<String>,
        }
        let target = raw.and_then(|v| serde_json::from_value::<Target>(v).ok());
        let result = async {
            let Some(target) = target else {
                return Err(None);
            };
            let identity = self
                .store
                .resolve_account_identity(&target.account_id)
                .await
                .map_err(|_| Some(15))?;
            let Some((ws, acct, account_email, status, _, generation)) = identity else {
                return Err(None);
            };
            if status != "active"
                || target.account_uuid != Some(acct)
                || target.auth_generation != Some(generation)
                || target.app_id != saved.client_id
                || target.region != "google"
            {
                return Err(None);
            }
            let settings = saved.settings(override_origin.map(str::to_owned));
            if let Some(delay) = self
                .client
                .quota()
                .cooldown_remaining(&target.account_id)
                .await
            {
                return Err(Some(delay.as_secs().saturating_add(1)));
            }
            let credentials = self
                .token_manager
                .get_valid_credentials(&self.store, &self.client, &settings, ws, acct, false)
                .await
                .map_err(|e| {
                    e.is_retryable_read().then(|| {
                        e.retry_after
                            .map(|d| d.as_secs().saturating_add(1))
                            .unwrap_or(15)
                    })
                })?;
            if credentials.auth_generation != generation {
                return Err(None);
            }
            let token = &credentials.tokens.access_token;
            let archive = getrich_db::mail_archive::MailArchiveStore::new(self.pool.clone());
            // DSN and receipt association have independent idempotent DB writes.
            // A failed body read does not roll either back or affect accepted send.
            if let Some(digest) = target.tracking_digest.as_deref() {
                archive
                    .confirm_receipt(
                        &target.app_id,
                        &target.region,
                        &target.account_id,
                        digest,
                        &target.message_id,
                        target.thread_id.as_deref(),
                    )
                    .await
                    .map_err(|_| Some(15))?;
            }
            sqlx::query_scalar::<_, i32>("SELECT facai.correlate_pending_gmail_dsns($1, $2, $3)")
                .bind(&target.app_id)
                .bind(&target.region)
                .bind(&target.account_id)
                .fetch_one(&self.pool)
                .await
                .map_err(|_| Some(15))?;
            let read_full = |token: String| {
                let settings = &settings;
                let target = &target;
                async move {
                    let mut full = self
                        .client
                        .get_message(
                            settings,
                            &target.account_id,
                            &token,
                            &target.message_id,
                            "full",
                            RequestPriority::Interactive,
                        )
                        .await?;
                    if full.id != target.message_id {
                        return Err(GmailError::new(
                            GmailErrorKind::InvalidResponse,
                            "invalid_response",
                            "Projection message mismatch",
                        ));
                    }
                    self.client
                        .hydrate_external_body(
                            settings,
                            &target.account_id,
                            &token,
                            &mut full,
                            RequestPriority::Interactive,
                        )
                        .await?;
                    Ok(full)
                }
            };
            let mut full = read_full(token.clone()).await;
            if matches!(&full, Err(err) if err.status == Some(401)) {
                let refreshed = self
                    .token_manager
                    .refresh_after_unauthorized(&self.store, &self.client, &settings, &credentials)
                    .await
                    .map_err(followup_retry_delay)?;
                if refreshed.auth_generation != generation {
                    return Err(None);
                }
                full = read_full(refreshed.tokens.access_token).await;
            }
            let full = full.map_err(followup_retry_delay)?;
            let current = self
                .store
                .resolve_account_identity(&target.account_id)
                .await
                .map_err(|_| Some(15))?;
            if !current
                .is_some_and(|v| v.0 == ws && v.1 == acct && v.3 == "active" && v.5 == generation)
                || !matches!(queue.renew(job_id, lease_token, 120_000).await, Ok(true))
            {
                return Err(None);
            }
            if let Some(send_job_id) = target.send_job_id
                && let Some(actual_rfc) = full
                    .payload
                    .as_ref()
                    .and_then(|p| {
                        p.headers
                            .iter()
                            .find(|h| h.name.eq_ignore_ascii_case("Message-ID"))
                    })
                    .and_then(|h| {
                        getrich_integrations::gmail::mime::normalize_rfc_message_id(&h.value)
                    })
            {
                if !queue
                    .record_gmail_send_rfc_id(
                        send_job_id,
                        &target.message_id,
                        &actual_rfc,
                        ws,
                        acct,
                        generation,
                        &target.account_id,
                    )
                    .await
                    .map_err(|_| Some(15))?
                {
                    return Err(None);
                }
                sqlx::query_scalar::<_, i32>(
                    "SELECT facai.correlate_pending_gmail_dsns($1, $2, $3)",
                )
                .bind(&target.app_id)
                .bind(&target.region)
                .bind(&target.account_id)
                .fetch_one(&self.pool)
                .await
                .map_err(|_| Some(15))?;
            }
            let sync_engine = crate::gmail_sync::GmailSyncEngine::new(
                self.store.clone(),
                self.client.clone(),
                self.token_manager.clone(),
            );
            let changed = sync_engine
                .persist_message_resource(ws, acct, &account_email, &full)
                .await
                .map_err(|_| Some(15))?;
            if is_sent_cid_warmup_enabled() {
                warmup_sent_inline_cids(ws, acct, i64::from(generation), &full);
            }
            if changed && let Some(infra) = self.infra.as_ref() {
                crate::state::invalidate_mail_scope_durable(
                    infra,
                    &self.pool,
                    &target.app_id,
                    &target.region,
                    &target.account_id,
                )
                .await;
            }
            Ok(())
        };
        let outcome = match tokio::time::timeout(Duration::from_secs(90), result).await {
            Ok(Ok(())) => JobOutcome::Succeeded,
            Ok(Err(None)) => JobOutcome::Failed {
                error_code: "mail_sent_projection_failed".into(),
            },
            Ok(Err(Some(delay))) => JobOutcome::Retry {
                delay_secs: delay,
                error_code: "mail_sent_projection_failed".into(),
            },
            Err(_) => JobOutcome::Retry {
                delay_secs: 15,
                error_code: "mail_sent_projection_failed".into(),
            },
        };
        finish_send_job(queue, job_id, lease_token, &outcome).await;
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
            #[serde(default)]
            app_id: Option<String>,
            account_uuid: Option<Uuid>,
            auth_generation: Option<i32>,
            message_ids: Vec<String>,
        }
        let target = raw
            .as_ref()
            .and_then(|v| v.get("archive_target").cloned())
            .and_then(|v| serde_json::from_value::<ArchiveTarget>(v).ok());
        let parent = raw
            .as_ref()
            .and_then(|v| v.get("send_job_id"))
            .and_then(|v| v.as_str())
            .and_then(|v| Uuid::parse_str(v).ok());
        let (Some(target), Some(parent)) = (target, parent) else {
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
                .map_err(|_| Some(15))?
            else {
                return Err(None);
            };
            let settings = saved.settings(override_origin.map(str::to_string));
            if status != "active"
                || target.account_uuid != Some(acct)
                || target.auth_generation != Some(generation)
                || target
                    .app_id
                    .as_ref()
                    .is_some_and(|id| id != &settings.client_id)
            {
                return Err(None);
            }
            let (mailbox_guard, configuration_guard) = self.lock_archive_lifecycle(ws, acct).await;
            self.token_manager
                .ensure_current_configuration(&settings)
                .map_err(followup_retry_delay)?;
            if !matches!(queue.renew(job_id, lease_token, 120_000).await, Ok(true)) {
                return Err(Some(15));
            }
            // Exact frozen members only. A later inbound mail or manual workflow
            // action is preserved. No Gmail writes or reads are needed here.
            let changed = getrich_db::mail_archive::MailArchiveStore::new(self.pool.clone())
                .set_gmail_workflow_archive_after_send(
                    &settings.client_id,
                    &target.grant,
                    &target.message_ids,
                    generation,
                    parent,
                )
                .await
                .map_err(|_| Some(15))?;
            if !changed {
                return Err(None);
            }
            drop(configuration_guard);
            drop(mailbox_guard);
            if let Some(ref infra) = self.infra {
                crate::state::invalidate_mail_scope_durable(
                    infra,
                    &self.pool,
                    &settings.client_id,
                    "google",
                    &target.grant,
                )
                .await;
            }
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
        let queue = BackgroundJobQueue::new(self.pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send")
            .map_err(|_| "database_unavailable")?;
        let saved = queue
            .persist_gmail_send_job_payload(job_id, lease_token, &val)
            .await
            .map_err(|_| "database_unavailable")?;
        if !saved {
            return Err("lost_lease");
        }
        Ok(())
    }
}

/// Read-only preflight admits exactly one 401 refresh against the failed credential.
pub(crate) async fn read_send_draft_preflight(
    token_manager: &GmailTokenManager,
    store: &PostgresGmailStore,
    client: &GmailClient,
    settings: &GmailSettings,
    grant: &str,
    draft_id: &str,
    credentials: &mut getrich_db::gmail::StoredGmailCredentials,
) -> Result<getrich_integrations::gmail::types::DraftResource, GmailError> {
    let remote = client
        .get_draft(settings, grant, &credentials.tokens.access_token, draft_id)
        .await;
    let remote = match remote {
        Err(err) if err.status == Some(401) => {
            let refreshed = token_manager
                .refresh_after_unauthorized(store, client, settings, credentials)
                .await?;
            if refreshed.auth_generation != credentials.auth_generation {
                return Err(GmailError::new(
                    GmailErrorKind::AuthRevoked,
                    "identity_changed_reauth_required",
                    "Draft authorization changed during validation",
                ));
            }
            *credentials = refreshed;
            client
                .get_draft(settings, grant, &credentials.tokens.access_token, draft_id)
                .await?
        }
        other => other?,
    };
    if remote.id != draft_id || remote.message.is_none() {
        return Err(GmailError::new(
            GmailErrorKind::InvalidResponse,
            "invalid_response",
            "Draft preflight returned an invalid resource",
        ));
    }
    Ok(remote)
}

pub(crate) fn draft_preflight_error_code(err: &GmailError) -> &'static str {
    if err.code == "identity_changed_reauth_required" {
        return err.code;
    }
    match err.kind {
        GmailErrorKind::AuthRevoked | GmailErrorKind::InsufficientScope => "provider_auth",
        GmailErrorKind::NotFound => "mail_draft_not_found",
        _ => err.code,
    }
}

fn is_sent_cid_warmup_enabled() -> bool {
    !matches!(
        std::env::var("MAIL_SENT_CID_WARMUP")
            .ok()
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("0" | "false" | "no")
    )
}

/// Best-effort async warmup of already-present inline CID image bytes after SENT confirmation.
/// Never fetches attachments by ID, never blocks projection, and never alters send state.
fn warmup_sent_inline_cids(
    workspace_id: Uuid,
    account_id: Uuid,
    auth_generation: i64,
    message: &getrich_integrations::gmail::types::MessageResource,
) {
    if !crate::mail_r2_cache::is_mail_r2_enabled() {
        return;
    }
    let Some(payload) = message.payload.as_ref() else {
        return;
    };
    let mut stack = vec![payload];
    let cache = crate::mail_asset_reader::mail_asset_cache();
    while let Some(part) = stack.pop() {
        let raw_mime = part.mime_type.as_deref().unwrap_or("");
        if raw_mime.eq_ignore_ascii_case("message/rfc822") {
            continue;
        }
        for child in part.parts.iter().rev() {
            stack.push(child);
        }
        let mime = raw_mime
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !matches!(
            mime.as_str(),
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        ) {
            continue;
        }
        let is_explicit_attachment = part.headers.iter().any(|h| {
            h.name.eq_ignore_ascii_case("Content-Disposition")
                && h.value.to_ascii_lowercase().starts_with("attachment")
        });
        if is_explicit_attachment {
            continue;
        }
        let cid_value = part
            .headers
            .iter()
            .find(|h| h.name.eq_ignore_ascii_case("Content-ID"))
            .map(|h| crate::mail_asset_reader::normalize_header_cid(&h.value))
            .filter(|c| !c.is_empty());
        let Some(cid) = cid_value else {
            continue;
        };
        let Some(data_b64) = part.body.as_ref().and_then(|b| b.data.as_deref()) else {
            // Only warm up already-present inline body.data; never issue extra attachments.get calls.
            continue;
        };
        let Some(bytes) = getrich_integrations::gmail::mime::decode_base64url(data_b64) else {
            continue;
        };
        if !crate::mail_asset_reader::validate_image_magic_bytes(&mime, &bytes) {
            continue;
        }
        // Use the same immutable part identity as the archive parser. Falling
        // back to the exact provider token only when Gmail supplies no partId.
        let stable_ref = getrich_integrations::gmail::mime::stable_message_part_ref(part);
        let part_ref = stable_ref.as_deref().or_else(|| {
            part.body
                .as_ref()
                .and_then(|b| b.attachment_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
        let Some(part_ref) = part_ref else {
            continue;
        };
        let source_revision = crate::mail_asset_reader::compute_part_source_revision(
            part_ref,
            &mime,
            part.body
                .as_ref()
                .and_then(|body| body.size)
                .and_then(|size| u64::try_from(size).ok()),
            Some(&cid),
        );
        let key = crate::mail_asset_reader::MailAssetCacheKey {
            workspace_id,
            account_id,
            auth_generation,
            asset_id: None,
            external_message_id: message.id.clone(),
            part_ref: part_ref.to_string(),
            cid: Some(cid),
            source_revision,
            is_inline_only: true,
        };
        let cache_clone = Arc::clone(&cache);
        let shared = Arc::new(bytes);
        tokio::spawn(async move {
            cache_clone.put_original_async(key, mime, shared).await;
        });
    }
}

fn followup_retry_delay(err: GmailError) -> Option<u64> {
    err.is_retryable_read().then(|| {
        err.retry_after
            .map(|d| d.as_secs().saturating_add(1))
            .unwrap_or(15)
    })
}

fn database_lookup_retry() -> JobOutcome {
    JobOutcome::Retry {
        delay_secs: 15,
        error_code: "database_unavailable".into(),
    }
}

fn identity_changed_outcome(post_submission: bool) -> JobOutcome {
    if post_submission {
        JobOutcome::Blocked {
            error_code: "send_unconfirmed".into(),
        }
    } else {
        JobOutcome::Failed {
            error_code: "identity_changed_reauth_required".into(),
        }
    }
}

fn draft_preflight_outcome(err: &GmailError) -> JobOutcome {
    if err.is_retryable_read() {
        JobOutcome::Retry {
            delay_secs: err
                .retry_after
                .map(|d| d.as_secs().saturating_add(1))
                .unwrap_or(15),
            error_code: err.code.into(),
        }
    } else {
        JobOutcome::Failed {
            error_code: draft_preflight_error_code(err).into(),
        }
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
    let mut tasks = tokio::task::JoinSet::new();
    let mut active_accounts = std::collections::HashSet::<String>::new();
    let mut task_accounts = std::collections::HashMap::<tokio::task::Id, String>::new();

    let drain_completed =
        |tasks: &mut tokio::task::JoinSet<()>,
         active_accounts: &mut std::collections::HashSet<String>,
         task_accounts: &mut std::collections::HashMap<tokio::task::Id, String>| {
            while let Some(res) = tasks.try_join_next_with_id() {
                let tid = match res {
                    Ok((id, ())) => id,
                    Err(err) => err.id(),
                };
                if let Some(acct) = task_accounts.remove(&tid) {
                    active_accounts.remove(&acct);
                }
            }
        };

    loop {
        drain_completed(&mut tasks, &mut active_accounts, &mut task_accounts);
        if *stopping.borrow() {
            while tasks.join_next().await.is_some() {}
            return;
        }
        let snapshot = settings_rx.borrow_and_update().clone();
        let Some(saved) = snapshot.filter(|s| s.enabled) else {
            let mut stop_now = false;
            tokio::select! {
                _ = stopping.wait_for(|v| *v) => { stop_now = true; }
                res = settings_rx.changed() => if res.is_err() { stop_now = true; },
                Some(res) = tasks.join_next_with_id(), if !tasks.is_empty() => {
                    let tid = match res { Ok((id, ())) => id, Err(err) => err.id() };
                    if let Some(acct) = task_accounts.remove(&tid) {
                        active_accounts.remove(&acct);
                    }
                }
            }
            if stop_now {
                while tasks.join_next().await.is_some() {}
                return;
            }
            continue;
        };

        if tasks.len() >= SEND_CONCURRENCY {
            let mut stop_now = false;
            tokio::select! {
                _ = stopping.wait_for(|v| *v) => { stop_now = true; }
                Some(res) = tasks.join_next_with_id() => {
                    let tid = match res { Ok((id, ())) => id, Err(err) => err.id() };
                    if let Some(acct) = task_accounts.remove(&tid) {
                        active_accounts.remove(&acct);
                    }
                }
            }
            if stop_now {
                while tasks.join_next().await.is_some() {}
                return;
            }
            continue;
        }

        let excluded: Vec<String> = active_accounts.iter().cloned().collect();
        let claimed = if prefer_followup {
            match queue
                .claim_mail_followup_excluding(120_000, &excluded)
                .await
            {
                Ok(None) => queue.claim_mail_send_excluding(120_000, &excluded).await,
                other => other,
            }
        } else {
            match queue.claim_mail_send_excluding(120_000, &excluded).await {
                Ok(None) => {
                    queue
                        .claim_mail_followup_excluding(120_000, &excluded)
                        .await
                }
                other => other,
            }
        };
        prefer_followup = !prefer_followup;

        match claimed {
            Ok(Some(job)) => {
                let Some(lease_token) = job.lease_token else {
                    continue;
                };
                let account_key = job
                    .payload
                    .as_ref()
                    .and_then(|p| {
                        p.get("accountGrant")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                p.get("account_id")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.is_empty())
                            })
                            .or_else(|| {
                                p.get("archive_target")
                                    .and_then(|t| t.get("grant"))
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.is_empty())
                            })
                    })
                    .unwrap_or(&job.subject_ref)
                    .to_string();
                active_accounts.insert(account_key.clone());
                let processor = Arc::clone(&processor);
                let queue = queue.clone();
                let saved = saved.clone();
                let override_origin = override_origin.clone();
                let handle = tasks.spawn(async move {
                    let raw_payload = job.payload.clone();
                    if job.kind == "mail.send_projection" {
                        processor
                            .process_projection_followup(
                                &queue,
                                job.id,
                                lease_token,
                                raw_payload,
                                &saved,
                                override_origin.as_deref(),
                            )
                            .await;
                    } else if job.kind == "mail.send_followup" {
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
                    } else if tokio::time::timeout(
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
                });
                task_accounts.insert(handle.id(), account_key);
            }
            Ok(None) => {
                let mut stop_now = false;
                tokio::select! {
                    biased;
                    _ = stopping.wait_for(|v| *v) => { stop_now = true; }
                    _ = settings_rx.changed() => {}
                    Some(res) = tasks.join_next_with_id(), if !tasks.is_empty() => {
                        let tid = match res { Ok((id, ())) => id, Err(err) => err.id() };
                        if let Some(acct) = task_accounts.remove(&tid) {
                            active_accounts.remove(&acct);
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
                if stop_now {
                    while tasks.join_next().await.is_some() {}
                    return;
                }
            }
            Err(err) => {
                let should_warn =
                    last_claim_warn.is_none_or(|t| t.elapsed() >= Duration::from_secs(30));
                if should_warn {
                    tracing::warn!(error = %err, "Gmail send supervisor failed to claim job");
                    last_claim_warn = Some(std::time::Instant::now());
                }
                let mut stop_now = false;
                tokio::select! {
                    biased;
                    _ = stopping.wait_for(|v| *v) => { stop_now = true; }
                    Some(res) = tasks.join_next_with_id(), if !tasks.is_empty() => {
                        let tid = match res { Ok((id, ())) => id, Err(err) => err.id() };
                        if let Some(acct) = task_accounts.remove(&tid) {
                            active_accounts.remove(&acct);
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
                if stop_now {
                    while tasks.join_next().await.is_some() {}
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod preflight_tests {
    use super::*;

    #[tokio::test]
    async fn archive_waits_for_oauth_commit_with_mailbox_first_lock_order() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1/unused")
            .unwrap();
        let store = PostgresGmailStore::new(
            pool.clone(),
            getrich_core::crypto::CredentialCrypto::from_encoded(
                "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            )
            .unwrap(),
        );
        let manager = GmailTokenManager::new();
        let configuration = Arc::new(tokio::sync::Mutex::new(()));
        let processor = GmailSendProcessor::new(pool, store, GmailClient::new(), manager.clone())
            .with_archive_lifecycle(configuration.clone());
        let (workspace, account) = (Uuid::new_v4(), Uuid::new_v4());
        let commit = configuration.lock().await;
        let acquire = processor.lock_archive_lifecycle(workspace, account);
        tokio::pin!(acquire);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), &mut acquire)
                .await
                .is_err()
        );
        // While a configuration commit is in progress, archive holds the
        // mailbox lock but cannot enter the mutation critical section.
        assert!(
            tokio::time::timeout(
                Duration::from_millis(10),
                manager.lock_account_lifecycle(workspace, account)
            )
            .await
            .is_err()
        );
        drop(commit);
        let (mailbox, config) = tokio::time::timeout(Duration::from_secs(1), &mut acquire)
            .await
            .unwrap();
        assert!(config.is_some());
        assert!(configuration.try_lock().is_err());
        drop(config);
        drop(mailbox);
        assert!(configuration.try_lock().is_ok());
        assert!(
            tokio::time::timeout(
                Duration::from_secs(1),
                manager.lock_account_lifecycle(workspace, account)
            )
            .await
            .is_ok()
        );
    }

    #[test]
    fn identity_change_distinguishes_pre_submit_from_uncertain() {
        assert!(
            matches!(identity_changed_outcome(false), JobOutcome::Failed { error_code } if error_code == "identity_changed_reauth_required")
        );
        assert!(
            matches!(identity_changed_outcome(true), JobOutcome::Blocked { error_code } if error_code == "send_unconfirmed")
        );
        assert!(
            matches!(database_lookup_retry(), JobOutcome::Retry { error_code, .. } if error_code == "database_unavailable")
        );
    }

    #[test]
    fn draft_preflight_errors_are_not_revision_conflicts() {
        for (kind, code) in [
            (GmailErrorKind::AuthRevoked, "provider_auth"),
            (GmailErrorKind::InsufficientScope, "provider_auth"),
            (GmailErrorKind::NotFound, "mail_draft_not_found"),
            (GmailErrorKind::InvalidResponse, "invalid_response"),
        ] {
            assert!(
                matches!(draft_preflight_outcome(&GmailError::new(kind, code, "fixture")),
                JobOutcome::Failed { error_code } if error_code == code)
            );
        }
        let mut limited = GmailError::new(GmailErrorKind::RateLimited, "provider_limit", "fixture");
        limited.retry_after = Some(Duration::from_secs(1200));
        assert!(matches!(
            draft_preflight_outcome(&limited),
            JobOutcome::Retry {
                delay_secs: 1201,
                ..
            }
        ));
    }
}
