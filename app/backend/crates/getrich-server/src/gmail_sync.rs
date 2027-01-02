use chrono::{DateTime, Duration as ChronoDuration, Utc};
use futures::{StreamExt, stream::FuturesUnordered};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use uuid::Uuid;

use getrich_db::gmail::{
    ClaimedPubSubNotification, GmailArchiveEvent, PostgresGmailStore, StoredGmailAccount,
};
use getrich_db::notifications::NewNotificationEvent;
use getrich_integrations::gmail::types::{
    GmailError, GmailErrorKind, GmailSettings, HistoryRecord, MessageResource,
};
use getrich_integrations::gmail::{
    DsnFailureKind, GmailClient, ListHistoryParams, ListMessagesParams, RequestPriority,
    parse_dsn_message, parse_gmail_message,
};
use sha2::{Digest, Sha256};

use crate::gmail_auth::GmailTokenManager;
use crate::integration_settings::SavedGmailSettings;

// Bound each backfill slice so live history and other mailboxes can run
// even when one mailbox is large or quota-paced.
const BOOTSTRAP_PAGE_SIZE: u32 = 25;
const BOOTSTRAP_SLICE_PAGES: usize = 1;
const BOOTSTRAP_LIVE_HISTORY_PAGE_SIZE: u32 = 25;
const BOOTSTRAP_FETCH_CONCURRENCY: usize = 3;
const HISTORY_SLICE_PAGES: usize = 4;
const SYNC_ITEM_LIMIT: usize = 25;
const SYNC_SLICE_TIME: Duration = Duration::from_secs(20);
const FALLBACK_POLL_INTERVAL: Duration = Duration::from_secs(300);
const PUBSUB_POLL_INTERVAL: Duration = Duration::from_secs(2);
const WATCH_RENEW_BEFORE_SECS: i64 = 24 * 3600;
const SYNC_LEASE_SECS: i64 = 180;
const PUBSUB_DRAIN_BATCH: usize = 32;
const FALLBACK_CONCURRENCY: usize = 4;
// A separate, low-cost repair lane: even a huge mailbox can yield after a
// bounded ID-only page slice without touching its normal History cursor.
const ABSENCE_REPAIR_PAGES_PER_SLICE: usize = 16;
const ABSENCE_REPAIR_SLICE: Duration = Duration::from_secs(8);
const ABSENCE_REPAIR_HARD_LIMIT: Duration = Duration::from_secs(12);
const ABSENCE_REPAIR_MAX_PAGES: usize = 1024;
const ABSENCE_REPAIR_MAX_AGE: ChronoDuration = ChronoDuration::hours(2);

#[derive(serde::Serialize, serde::Deserialize)]
struct AbsenceRepairScan {
    baseline: u64,
    auth_generation: i32,
    started_at: DateTime<Utc>,
    candidates: Vec<String>,
    absent: Vec<String>,
    page_token: Option<String>,
    pages: usize,
    complete: bool,
    checked_count: usize,
    confirmed: Vec<String>,
}

#[derive(Clone, PartialEq, Eq)]
enum HistoryOp {
    FullFetch { added: bool },
    LabelSnapshot,
    Delete,
}

#[derive(Clone, Copy)]
enum ArrivalEvidence {
    MessagesAdded,
    Repair,
}

/// The generic History messages array can duplicate the specific change
/// lists, but omitting an ID which occurs only there silently loses coverage.
/// Pick the strongest evidence for each ID at a particular history version,
/// then fold in chronological order. Only messagesAdded proves a new arrival;
/// a generic change must re-read the full resource without inventing a notice.
fn plan_history_page(
    mut records: Vec<HistoryRecord>,
) -> Result<HashMap<String, (u64, HistoryOp)>, GmailError> {
    #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    enum Evidence {
        Generic,
        Label,
        Added,
        Deleted,
    }

    // Sorting keeps an older actual addition's notice intent when a later
    // generic/label change appears, even if the provider records are unordered.
    records.sort_unstable_by_key(|record| record.id);
    let mut records = records.into_iter().peekable();
    let mut page_ops = HashMap::new();
    while let Some(first) = records.next() {
        let event_id = first.id.filter(|id| *id > 0).ok_or_else(|| {
            GmailError::new(
                GmailErrorKind::InvalidResponse,
                "gmail_missing_history_record_id",
                "Gmail history record did not include a positive history ID",
            )
        })?;
        let mut evidence = HashMap::<String, Evidence>::new();
        let mut record = Some(first);
        // Gmail normally returns one record for an ID. Coalesce duplicate
        // records at the same version as well: an explicit deletion wins over
        // generic and other specific fields regardless of serialization order.
        while let Some(rec) = record.take() {
            let mut observe = |id: String, kind: Evidence| {
                evidence
                    .entry(id)
                    .and_modify(|current| *current = (*current).max(kind))
                    .or_insert(kind);
            };
            for message in rec.messages {
                observe(message.id, Evidence::Generic);
            }
            for change in rec.labels_added.into_iter().chain(rec.labels_removed) {
                observe(change.message.id, Evidence::Label);
            }
            for added in rec.messages_added {
                observe(added.message.id, Evidence::Added);
            }
            for deleted in rec.messages_deleted {
                observe(deleted.message.id, Evidence::Deleted);
            }
            if records.peek().is_some_and(|next| next.id == Some(event_id)) {
                record = records.next();
            }
        }
        for (id, kind) in evidence {
            let previous = page_ops.get(&id).map(|(_, op)| op);
            let op = match kind {
                Evidence::Deleted => HistoryOp::Delete,
                Evidence::Added => HistoryOp::FullFetch { added: true },
                Evidence::Generic => HistoryOp::FullFetch {
                    added: matches!(previous, Some(HistoryOp::FullFetch { added: true })),
                },
                Evidence::Label => match previous {
                    // Preserve an actual addition or an earlier general
                    // change that still requires authoritative MIME retrieval.
                    Some(HistoryOp::FullFetch { added }) => HistoryOp::FullFetch { added: *added },
                    Some(HistoryOp::Delete) => HistoryOp::FullFetch { added: false },
                    _ => HistoryOp::LabelSnapshot,
                },
            };
            page_ops.insert(id, (event_id, op));
        }
    }
    Ok(page_ops)
}

#[derive(Clone, Copy)]
struct SyncLeaseTarget {
    ws: Uuid,
    acct: Uuid,
    lease_token: Uuid,
}

#[derive(Debug, Clone)]
pub enum SyncAttemptOutcome {
    Completed,
    SliceYielded,
    Cooldown(DateTime<Utc>),
    Busy,
}

type WatchLifecycle = (
    Arc<tokio::sync::Mutex<()>>,
    watch::Receiver<Option<SavedGmailSettings>>,
);

#[derive(Clone)]
pub struct GmailSyncEngine {
    pub store: PostgresGmailStore,
    pub client: GmailClient,
    pub token_manager: GmailTokenManager,
    pub infra: Option<Arc<getrich_infra::InfraRuntime>>,
    notice_context: Option<(String, String)>,
    watch_lifecycle: Option<WatchLifecycle>,
}

fn watch_action_required(
    state: &getrich_db::gmail::GmailMailboxSyncState,
    desired: Option<&str>,
    client_id: &str,
    retry_key: &str,
    now: DateTime<Utc>,
) -> bool {
    if let Some(topic) = desired {
        if state.watch_last_error.is_some()
            && state.watch_retry_key.as_deref() == Some(retry_key)
            && state.watch_retry_generation == Some(state.watch_generation)
            && state.watch_retry_at.is_some_and(|retry_at| retry_at > now)
        {
            return false;
        }
        state.watch_topic.as_deref() != Some(topic)
            || state.watch_client_id.as_deref() != Some(client_id)
            || state.watch_last_error.is_some()
            || state
                .watch_renewed_at
                .is_none_or(|when| now - when >= ChronoDuration::days(1))
            || state
                .watch_expiration
                .is_none_or(|exp| exp - now <= ChronoDuration::seconds(WATCH_RENEW_BEFORE_SECS))
    } else {
        (state.watch_expiration.is_some() || state.watch_last_error.is_some())
            && state.watch_last_error.as_deref() != Some("watch_disabled")
    }
}

impl GmailSyncEngine {
    pub fn new(
        store: PostgresGmailStore,
        client: GmailClient,
        token_manager: GmailTokenManager,
    ) -> Self {
        Self {
            store,
            client,
            token_manager,
            infra: None,
            notice_context: None,
            watch_lifecycle: None,
        }
    }

    pub fn with_infra(mut self, infra: Arc<getrich_infra::InfraRuntime>) -> Self {
        self.infra = Some(infra);
        self
    }

    pub fn with_watch_lifecycle(
        mut self,
        lock: Arc<tokio::sync::Mutex<()>>,
        settings: watch::Receiver<Option<SavedGmailSettings>>,
    ) -> Self {
        self.watch_lifecycle = Some((lock, settings));
        self
    }

    // Remote users.watch is serialized with OAuth replacement and
    // configuration commits in this single-app runtime, not with History I/O.
    async fn maintain_watch(
        &self,
        saved: &SavedGmailSettings,
        settings: &GmailSettings,
        account: &StoredGmailAccount,
        lease: SyncLeaseTarget,
        access_token: &str,
    ) -> Result<(), GmailError> {
        let desired = if saved.enabled
            && saved.sync_enabled
            && saved.pubsub_enabled
            && saved.pubsub_push_config_complete()
        {
            saved.full_topic_name()
        } else {
            None
        };

        let retry_key = self.store.watch_retry_key(
            &serde_json::to_string(saved).map_err(|_| db_err("watch_configuration_key"))?,
        );

        // History polling must not wait behind another mailbox's remote Watch.
        // Read live lease/state before the lock; a fresh/disabled Watch requires
        // no database or provider side effect. Changed config is not a no-op.
        let st = self.read_watch_state(lease).await?;
        self.check_watch_configuration(saved)?;
        if !watch_action_required(
            &st,
            desired.as_deref(),
            &settings.client_id,
            &retry_key,
            Utc::now(),
        ) {
            return Ok(());
        }

        let _guard = if let Some((lock, _)) = &self.watch_lifecycle {
            Some(lock.lock().await)
        } else {
            None
        };
        // The preflight is only a fast path. Re-read under the lifecycle lock:
        // a rebind, configuration commit, lease expiry or another Watch
        // renewal may have won while waiting. Never register based on it.
        self.check_watch_configuration(saved)?;
        let st = self.read_watch_state(lease).await?;
        if !watch_action_required(
            &st,
            desired.as_deref(),
            &settings.client_id,
            &retry_key,
            Utc::now(),
        ) {
            return Ok(());
        }
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        if let Some(topic) = desired {
            // Persist attempt before the remote side effect: a lost response or
            // crash still leaves a stop/renew obligation. Preserve last proof.
            if !self
                .store
                .set_watch_error_cas(
                    ws,
                    acct,
                    lease_token,
                    "watch_renewing",
                    Some(&retry_key),
                    Some(Utc::now() + ChronoDuration::minutes(2)),
                )
                .await
                .map_err(|_| db_err("mark_watch_attempt"))?
            {
                return Err(stale_lease_err());
            }
            let result = self
                .client
                .watch(settings, &account.grant_id, access_token, &topic)
                .await;
            let (error, retry_delay) = match result {
                Ok(watch) => match (
                    watch.expiration.and_then(DateTime::from_timestamp_millis),
                    watch.history_id.filter(|hid| *hid > 0),
                ) {
                    (Some(exp), Some(hid)) if exp > Utc::now() => {
                        if !self
                            .store
                            .update_watch_state_with_client_cas(
                                ws,
                                acct,
                                lease_token,
                                exp,
                                &topic,
                                &settings.client_id,
                                hid,
                            )
                            .await
                            .map_err(|_| db_err("commit_watch_state"))?
                        {
                            return Err(stale_lease_err());
                        }
                        return Ok(());
                    }
                    _ => ("invalid_watch_response", ChronoDuration::minutes(5)),
                },
                Err(err) => {
                    tracing::warn!(code=err.code, kind=?err.kind, "Gmail watch renewal failed; History polling continues");
                    let floor = match err.kind {
                        GmailErrorKind::AuthRevoked
                        | GmailErrorKind::InsufficientScope
                        | GmailErrorKind::BadRequest
                        | GmailErrorKind::NotFound => ChronoDuration::minutes(30),
                        _ => ChronoDuration::minutes(5),
                    };
                    let retry_after = err
                        .retry_after
                        .and_then(|delay| ChronoDuration::from_std(delay).ok())
                        .unwrap_or(floor);
                    (err.code, floor.max(retry_after))
                }
            };
            if !self
                .store
                .set_watch_error_cas(
                    ws,
                    acct,
                    lease_token,
                    error,
                    Some(&retry_key),
                    Some(
                        Utc::now()
                            .checked_add_signed(retry_delay)
                            .unwrap_or(DateTime::<Utc>::MAX_UTC),
                    ),
                )
                .await
                .map_err(|_| db_err("mark_watch_error"))?
            {
                return Err(stale_lease_err());
            }
        } else {
            // Locally disable immediately; no grant-wide remote stop whose
            // ambiguous timeout could cancel a subsequently rebound Watch.
            // Existing provider registration expires naturally, and signed
            // disabled notifications are acknowledged without enqueue.
            if !self
                .store
                .set_watch_error_cas(ws, acct, lease_token, "watch_disabled", None, None)
                .await
                .map_err(|_| db_err("mark_watch_disabled"))?
            {
                return Err(stale_lease_err());
            }
        }
        Ok(())
    }

    fn check_watch_configuration(&self, saved: &SavedGmailSettings) -> Result<(), GmailError> {
        if self
            .watch_lifecycle
            .as_ref()
            .is_some_and(|(_, current)| current.borrow().as_ref() != Some(saved))
        {
            return Err(GmailError::new(
                GmailErrorKind::Unavailable,
                "stale_gmail_configuration",
                "Gmail configuration changed",
            ));
        }
        Ok(())
    }

    async fn read_watch_state(
        &self,
        lease: SyncLeaseTarget,
    ) -> Result<getrich_db::gmail::GmailMailboxSyncState, GmailError> {
        let st = self
            .store
            .get_sync_state(lease.ws, lease.acct)
            .await
            .map_err(|_| db_err("get_watch_state"))?
            .ok_or_else(stale_lease_err)?;
        if st.sync_lease_token != Some(lease.lease_token)
            || st.sync_lease_until.is_none_or(|until| until <= Utc::now())
        {
            return Err(stale_lease_err());
        }
        Ok(st)
    }

    pub fn with_notification_context(
        mut self,
        workspace_scope: &str,
        recipient_subject: &str,
    ) -> Self {
        self.notice_context = Some((workspace_scope.to_owned(), recipient_subject.to_owned()));
        self
    }

    pub fn with_notification_config(self, config: &crate::config::AppConfig) -> Self {
        if let Some(admin) = config.admin_email.as_deref() {
            self.with_notification_context(
                crate::state::push_encryption_workspace(config),
                &crate::state::notification_subject(config, admin),
            )
        } else {
            self
        }
    }

    /// Runs incremental or initial bounded bootstrap sync for a single Gmail account
    /// under a per-mailbox DB lease to prevent stale workers from clobbering cursors.
    pub async fn sync_account(
        &self,
        saved: &SavedGmailSettings,
        override_origin: Option<&str>,
        account: &StoredGmailAccount,
    ) -> Result<(), GmailError> {
        let _ = self
            .sync_account_outcome(saved, override_origin, account)
            .await?;
        Ok(())
    }

    pub async fn sync_account_outcome(
        &self,
        saved: &SavedGmailSettings,
        override_origin: Option<&str>,
        account: &StoredGmailAccount,
    ) -> Result<SyncAttemptOutcome, GmailError> {
        if account.auth_status != "active" {
            return Ok(SyncAttemptOutcome::Completed);
        }

        let Some((ws, acct, _, _)) = self
            .store
            .resolve_account_scope(&account.grant_id)
            .await
            .map_err(|_| db_err("resolve_account_scope"))?
        else {
            return Ok(SyncAttemptOutcome::Completed);
        };

        let sync_state = self
            .store
            .get_sync_state(ws, acct)
            .await
            .map_err(|_| db_err("get_sync_state"))?;

        if (!saved.enabled || !saved.sync_enabled)
            && sync_state.as_ref().is_none_or(|s| {
                (s.watch_expiration.is_none() && s.watch_last_error.is_none())
                    || s.watch_last_error.as_deref() == Some("watch_disabled")
            })
        {
            return Ok(SyncAttemptOutcome::Completed);
        }

        if let Some(ref st) = sync_state
            && let Some(cooldown) = st.cooldown_until
            && cooldown > Utc::now()
        {
            return Ok(SyncAttemptOutcome::Cooldown(cooldown));
        }

        let lease_token = Uuid::new_v4();
        let acquired = self
            .store
            .try_acquire_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
            .await
            .map_err(|_| db_err("try_acquire_sync_lease"))?;
        if !acquired {
            return Ok(SyncAttemptOutcome::Busy);
        }

        let lease = SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        };
        let mut targeted_request = None;
        let result = {
            let work = async {
                let latest = self
                    .store
                    .get_sync_state(ws, acct)
                    .await
                    .map_err(|_| db_err("get_sync_state"))?;
                if saved.enabled && saved.sync_enabled {
                    targeted_request = latest.as_ref().and_then(|s| s.sync_requested_at);
                }
                self.sync_account_with_lease(saved, override_origin, account, lease, latest)
                    .await
            };
            tokio::pin!(work);
            loop {
                tokio::select! {
                    result = &mut work => break result,
                    _ = tokio::time::sleep(Duration::from_secs(30)) => {
                        // Provider calls and quota waits can take longer than a
                        // row-count renewal. Cancel I/O on loss of ownership.
                        match self.store.renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS).await {
                            Ok(true) => {},
                            Ok(false) => break Err(stale_lease_err()),
                            Err(_) => break Err(db_err("renew_sync_lease")),
                        }
                    }
                }
            }
        };

        if !matches!(&result, Ok(false))
            && let Some(requested_at) = targeted_request
            && let Err(error) = self
                .store
                .finish_targeted_sync(
                    ws,
                    acct,
                    lease_token,
                    requested_at,
                    matches!(&result, Ok(true)),
                )
                .await
        {
            tracing::warn!(%error, %acct, "Failed to acknowledge durable Gmail sync request");
        }
        let _ = self.store.release_sync_lease(ws, acct, lease_token).await;
        match result {
            Ok(true) => Ok(SyncAttemptOutcome::Completed),
            Ok(false) => Ok(SyncAttemptOutcome::SliceYielded),
            Err(err) => Err(err),
        }
    }

    async fn invalidate_scope(&self, settings: &GmailSettings, account: &StoredGmailAccount) {
        if let Some(ref infra) = self.infra {
            crate::state::invalidate_mail_scope_durable(
                infra,
                self.store.pool(),
                &settings.client_id,
                "google",
                &account.grant_id,
            )
            .await;
        }
    }

    async fn sync_account_with_lease(
        &self,
        saved: &SavedGmailSettings,
        override_origin: Option<&str>,
        account: &StoredGmailAccount,
        lease: SyncLeaseTarget,
        sync_state: Option<getrich_db::gmail::GmailMailboxSyncState>,
    ) -> Result<bool, GmailError> {
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        let settings = saved.settings(override_origin.map(str::to_string));
        if !saved.enabled || !saved.sync_enabled {
            return self
                .maintain_watch(saved, &settings, account, lease, "")
                .await
                .map(|()| true);
        }
        let credentials = match self
            .token_manager
            .get_valid_credentials(&self.store, &self.client, &settings, ws, acct, false)
            .await
        {
            Ok(tok) => tok,
            Err(err) => {
                if !err.is_auth_failure() {
                    let _ = self
                        .store
                        .set_sync_status_cas(ws, acct, lease_token, "error", Some(err.code), None)
                        .await;
                }
                return Err(err);
            }
        };

        let access_token = credentials.tokens.access_token.as_str();
        if !self
            .store
            .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
            .await
            .map_err(|_| db_err("renew_sync_lease"))?
        {
            return Err(stale_lease_err());
        }

        self.maintain_watch(saved, &settings, account, lease, access_token)
            .await?;
        // Independent DB reconciliation: a worker may crash after marking
        // an email sent but before correlating a previously persisted DSN.
        let correlated =
            sqlx::query_scalar::<_, i32>("SELECT facai.correlate_pending_gmail_dsns($1, $2, $3)")
                .bind(&settings.client_id)
                .bind("google")
                .bind(&account.grant_id)
                .fetch_one(self.store.pool())
                .await
                .map_err(|_| db_err("correlate_pending_gmail_dsns"))?;
        if correlated > 0 {
            self.invalidate_scope(&settings, account).await;
        }
        let cursor = sync_state
            .filter(|s| s.baseline_history_id.is_none() && !s.manual_resync_requested)
            .and_then(|s| s.history_id);
        let mut result = match cursor {
            None => {
                self.bootstrap_mailbox(ws, acct, lease_token, account, &settings, access_token)
                    .await
            }
            Some(start_history_id) => {
                match self
                    .sync_history(
                        SyncLeaseTarget {
                            ws,
                            acct,
                            lease_token,
                        },
                        account,
                        &settings,
                        access_token,
                        start_history_id,
                        None,
                    )
                    .await
                {
                    Err(err) if err.kind == GmailErrorKind::HistoryExpired => {
                        let _ = self
                            .store
                            .set_sync_status_cas(
                                ws,
                                acct,
                                lease_token,
                                "history_expired",
                                Some("history_404"),
                                None,
                            )
                            .await;
                        self.bootstrap_mailbox(
                            ws,
                            acct,
                            lease_token,
                            account,
                            &settings,
                            access_token,
                        )
                        .await
                    }
                    other => other.map(|proof| proof.is_some()),
                }
            }
        };

        if let Ok(completed) = result {
            // Live-lane work always precedes repair. A long historical scan
            // cannot defer pending new-message notices until its last page.
            let repair_limit = if completed { 10 } else { 3 };
            if let Err(err) = self
                .repair_bad_messages(lease, account, &settings, access_token, repair_limit)
                .await
            {
                result = Err(err);
            } else if completed {
                // This probe must never delay the live History lane or change
                // its checkpoint. A failed proof keeps the repair open.
                match tokio::time::timeout(
                    ABSENCE_REPAIR_HARD_LIMIT,
                    self.reconcile_absent_history_repairs(
                        lease,
                        account,
                        &settings,
                        access_token,
                        credentials.auth_generation,
                    ),
                )
                .await
                {
                    Ok(Err(err)) => {
                        if err.is_auth_failure()
                            || matches!(
                                err.kind,
                                GmailErrorKind::InsufficientScope
                                    | GmailErrorKind::RateLimited
                                    | GmailErrorKind::QuotaExceeded
                            )
                            || matches!(err.code, "stale_sync_lease" | "database_unavailable")
                        {
                            result = Err(err);
                        } else {
                            tracing::warn!(code=err.code, %acct, "Gmail absence proof deferred");
                        }
                    }
                    Err(_) => {
                        // The optional check must release the mailbox promptly
                        // even when a provider call or quota wait is very slow.
                        tracing::debug!(%acct, "Gmail absence proof yielded at deadline");
                    }
                    Ok(Ok(())) => {}
                }
                self.store
                    .finish_repair_status_cas(ws, acct, lease_token)
                    .await
                    .map_err(|_| db_err("finish_repair_status_cas"))?;
            }
        }

        if let Some((workspace_scope, recipient)) = &self.notice_context {
            match self
                .store
                .flush_recovered_mail_notices(
                    ws,
                    acct,
                    lease_token,
                    workspace_scope,
                    recipient,
                    matches!(result, Ok(true)),
                )
                .await
            {
                Ok(count) if count > 0 => self.store.notify_mail_event_batch().await,
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!(error=%err,"Gmail recovery notice flush deferred");
                    if result.is_ok() {
                        result = Err(db_err("flush_recovered_mail_notices"));
                    }
                }
            }
        }

        if let Err(ref err) = result {
            if matches!(
                err.kind,
                GmailErrorKind::RateLimited | GmailErrorKind::QuotaExceeded
            ) {
                let secs = err.retry_after.map(|d| d.as_secs() as i64).unwrap_or(60);
                let cooldown = Utc::now() + ChronoDuration::seconds(secs);
                let _ = self
                    .store
                    .set_sync_status_cas(
                        ws,
                        acct,
                        lease_token,
                        "rate_limited",
                        Some(err.code),
                        Some(cooldown),
                    )
                    .await;
            } else if err.is_auth_failure() {
                // A long-running read can outlive its access token. Refresh exactly
                // the failed authorization (single-flight); if successful, leave
                // its cursor unchanged and let the ordinary durable retry resume.
                // Only an actual refresh authorization failure revokes credentials.
                let refresh = self
                    .token_manager
                    .refresh_after_unauthorized(&self.store, &self.client, &settings, &credentials)
                    .await;
                match refresh {
                    Ok(_) => {
                        let _ = self
                            .store
                            .set_sync_status_cas(
                                ws,
                                acct,
                                lease_token,
                                "error",
                                Some("gmail_access_token_refreshed"),
                                None,
                            )
                            .await;
                        return Err(GmailError::new(
                            GmailErrorKind::Unavailable,
                            "gmail_access_token_refreshed",
                            "Gmail access token refreshed; synchronization will resume",
                        ));
                    }
                    Err(refresh_err) => return Err(refresh_err),
                }
            } else if err.kind == GmailErrorKind::InsufficientScope {
                let _ = self
                    .store
                    .set_sync_status_cas(
                        ws,
                        acct,
                        lease_token,
                        "auth_blocked",
                        Some(err.code),
                        None,
                    )
                    .await;
            } else {
                let _ = self
                    .store
                    .set_sync_status_cas(ws, acct, lease_token, "error", Some(err.code), None)
                    .await;
            }
        }

        result
    }

    /// Bounded initial scan (or safe 404 rebuild):
    /// 1. Record baseline historyId from `users.getProfile` BEFORE listing messages.
    /// 2. Bounded `users.messages.list` scan & atomic archive persistence.
    /// 3. Immediately catch up incremental history from the baseline so messages arriving
    ///    during the scan are never missed.
    async fn bootstrap_mailbox(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease_token: Uuid,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
    ) -> Result<bool, GmailError> {
        let _ = self
            .store
            .set_sync_status_cas(ws, acct, lease_token, "bootstrapping", None, None)
            .await;

        let existing_sync = self
            .store
            .get_sync_state(ws, acct)
            .await
            .map_err(|_| db_err("get_sync_state"))?;
        let mut page_token = existing_sync
            .as_ref()
            .and_then(|s| s.bootstrap_page_token.clone());
        let mut scan_gen = existing_sync.as_ref().map_or(0, |s| s.scan_generation);
        let resume = existing_sync
            .as_ref()
            .filter(|s| s.scan_started_at.is_some() && !s.manual_resync_requested);
        let mut list_complete = resume.is_some_and(|s| s.bootstrap_list_complete);
        let baseline_hid = if let Some(persisted) = resume.and_then(|s| s.baseline_history_id) {
            persisted
        } else {
            let profile = self
                .client
                .get_profile(
                    settings,
                    &account.grant_id,
                    access_token,
                    RequestPriority::BackgroundSync,
                )
                .await?;
            let hid = profile.history_id.ok_or_else(|| {
                GmailError::new(
                    GmailErrorKind::InvalidResponse,
                    "gmail_missing_history_id",
                    "Gmail profile did not return a baseline history ID",
                )
            })?;
            if !self
                .store
                .record_observed_history_id_cas(ws, acct, lease_token, hid)
                .await
                .map_err(|_| db_err("record_observed_history"))?
            {
                return Err(stale_lease_err());
            }
            let saved = self
                .store
                .save_scan_baseline_cas(
                    ws,
                    acct,
                    lease_token,
                    Some(hid),
                    true,
                    profile.messages_total,
                )
                .await
                .map_err(|_| db_err("save_scan_baseline_cas"))?;
            if !saved {
                return Err(stale_lease_err());
            }
            scan_gen += 1;
            page_token = None;
            list_complete = false;
            hid
        };

        let lease = SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        };
        // An upgraded or long-running scan refreshes its informational total
        // at most once per ten minutes, without resetting the saved baseline.
        if let Some(previous) = resume
            && !list_complete
            && previous
                .provider_total_checked_at
                .is_none_or(|at| at < Utc::now() - chrono::Duration::minutes(10))
        {
            let total = self
                .client
                .get_profile(
                    settings,
                    &account.grant_id,
                    access_token,
                    RequestPriority::BackgroundSync,
                )
                .await
                .ok()
                .filter(|profile| profile.email_address.eq_ignore_ascii_case(&account.email))
                .and_then(|profile| profile.messages_total);
            if !self
                .store
                .record_profile_total_cas(ws, acct, lease_token, scan_gen, total)
                .await
                .map_err(|_| db_err("record_profile_total"))?
            {
                return Err(stale_lease_err());
            }
        }
        // Resume live History before the next historical page. It has its own
        // durable cursor; the original baseline remains immutable for absence.
        if resume.is_some() && !list_complete {
            self.bootstrap_live_history(
                lease,
                scan_gen,
                account,
                settings,
                access_token,
                baseline_hid,
            )
            .await?;
        }
        let mut pages_in_slice: usize = 0;
        let slice_started = std::time::Instant::now();
        let mut seen_page_tokens: HashSet<String> = resume
            .map(|state| state.bootstrap_page_trail.iter().cloned().collect())
            .unwrap_or_default();
        seen_page_tokens.extend(page_token.iter().cloned());
        let mut bootstrap_progress = resume.and_then(|state| {
            state
                .bootstrap_work_digest
                .clone()
                .zip(state.bootstrap_work_after_id.clone())
        });
        while !list_complete {
            if !self
                .store
                .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
                .await
                .map_err(|_| db_err("renew_sync_lease"))?
            {
                return Err(stale_lease_err());
            }

            let list = match self
                .client
                .list_messages(
                    settings,
                    &account.grant_id,
                    access_token,
                    ListMessagesParams {
                        query: None,
                        label_ids: &[],
                        max_results: BOOTSTRAP_PAGE_SIZE,
                        page_token: page_token.as_deref(),
                        include_spam_trash: true,
                    },
                    RequestPriority::BackgroundSync,
                )
                .await
            {
                Ok(list) => list,
                Err(err)
                    if page_token.is_some()
                        && matches!(
                            err.kind,
                            GmailErrorKind::BadRequest | GmailErrorKind::NotFound
                        ) =>
                {
                    // A bad page token invalidates its scan proof; retry from a fresh baseline.
                    if !self
                        .store
                        .save_scan_baseline_cas(ws, acct, lease_token, None, false, None)
                        .await
                        .map_err(|_| db_err("reset_scan_baseline"))?
                    {
                        return Err(stale_lease_err());
                    }
                    return Err(err);
                }
                Err(err) => return Err(err),
            };

            let page_ids: Vec<String> = list.messages.iter().map(|m| m.id.clone()).collect();
            if page_ids.iter().any(|id| !valid_archive_id(id)) {
                return Err(invalid_archive_content(
                    "Gmail listing returned an invalid message identity",
                ));
            }
            if !self
                .store
                .record_scan_seen(ws, acct, lease_token, scan_gen, &page_ids)
                .await
                .map_err(|_| db_err("record_scan_seen"))?
            {
                return Err(stale_lease_err());
            }

            let mut unique = HashSet::new();
            let mut ids = list
                .messages
                .into_iter()
                .map(|m| m.id)
                .filter(|id| unique.insert(id.clone()))
                .collect::<Vec<_>>();
            ids.sort_unstable();
            let mut digest = Sha256::new();
            digest.update(b"gmail-bootstrap-page-v1");
            digest.update(scan_gen.to_be_bytes());
            let token = page_token.as_deref().unwrap_or("");
            digest.update((token.len() as u64).to_be_bytes());
            digest.update(token.as_bytes());
            for id in &ids {
                digest.update((id.len() as u64).to_be_bytes());
                digest.update(id.as_bytes());
            }
            let digest = hex::encode(digest.finalize());
            if let Some((previous, last)) = bootstrap_progress.take()
                && previous == digest
            {
                ids.retain(|id| id > &last);
            }
            let mut changes = 0usize;
            let mut pending_invalidation = false;
            // A failed quota/auth request must not start unrelated provider
            // work. Only drain the current bounded concurrent group.
            for (index, group) in ids.chunks(BOOTSTRAP_FETCH_CONCURRENCY).enumerate() {
                // Always attempt at least one bounded group even if listing
                // or a quota wait exhausted this slice's soft budget.
                if index > 0 && slice_started.elapsed() >= SYNC_SLICE_TIME {
                    if pending_invalidation {
                        self.invalidate_scope(settings, account).await;
                    }
                    return Ok(false);
                }
                let mut fetches = FuturesUnordered::new();
                for id in group {
                    fetches.push(self.fetch_and_store_message_with_lease(
                        ws,
                        acct,
                        lease_token,
                        account,
                        settings,
                        access_token,
                        id,
                        None,
                        None,
                        None,
                    ));
                }
                let mut failure = None;
                while let Some(result) = fetches.next().await {
                    match result {
                        Ok(true) => {
                            changes += 1;
                            pending_invalidation = true;
                            if changes == 1 || changes.is_multiple_of(5) {
                                self.invalidate_scope(settings, account).await;
                                pending_invalidation = false;
                            }
                        }
                        Ok(false) => {}
                        Err(err) => {
                            if failure.is_none() {
                                failure = Some(err);
                            }
                        }
                    }
                }
                if let Some(err) = failure {
                    if pending_invalidation {
                        self.invalidate_scope(settings, account).await;
                    }
                    return Err(err);
                }
                if !self
                    .store
                    .save_bootstrap_work_cas(
                        ws,
                        acct,
                        lease_token,
                        scan_gen,
                        page_token.as_deref(),
                        &digest,
                        group.last().expect("nonempty group"),
                    )
                    .await
                    .map_err(|_| db_err("save_bootstrap_work"))?
                {
                    return Err(stale_lease_err());
                }
            }
            if pending_invalidation {
                self.invalidate_scope(settings, account).await;
            }

            let next_tok = list.next_page_token;
            if next_tok.as_ref().is_some_and(|tok| {
                tok.is_empty() || tok.len() > 8192 || !seen_page_tokens.insert(tok.clone())
            }) {
                // An invalid continuation invalidates the listing absence proof.
                // Do not mark a final page or delete any mail.
                if !self
                    .store
                    .save_scan_baseline_cas(ws, acct, lease_token, None, false, None)
                    .await
                    .map_err(|_| db_err("reset_invalid_bootstrap_token"))?
                {
                    return Err(stale_lease_err());
                }
                return Err(GmailError::new(
                    GmailErrorKind::InvalidResponse,
                    "invalid_response",
                    "Malformed or cyclic Gmail messages.list continuation",
                ));
            }
            page_token = next_tok;
            if !self
                .store
                .save_bootstrap_page_token_cas(
                    ws,
                    acct,
                    lease_token,
                    scan_gen,
                    page_token.as_deref(),
                )
                .await
                .map_err(|_| db_err("save_bootstrap_page_token_cas"))?
            {
                return Err(stale_lease_err());
            }
            list_complete = page_token.is_none();
            pages_in_slice += 1;
            if !list_complete && pages_in_slice >= BOOTSTRAP_SLICE_PAGES {
                return Ok(false);
            }
        }

        // Complete live History after the final list page. A yielded History
        // page never authorizes absence sweep or processed cursor advancement.
        let Some(next_history_id) = self
            .bootstrap_live_history(
                lease,
                scan_gen,
                account,
                settings,
                access_token,
                baseline_hid,
            )
            .await?
        else {
            return Ok(false);
        };

        if !self
            .reconcile_scan_absence(lease, scan_gen, account, settings, access_token)
            .await?
        {
            return Ok(false);
        }
        if !self
            .store
            .finish_scan(ws, acct, lease_token, scan_gen, next_history_id)
            .await
            .map_err(|_| db_err("finish_scan"))?
        {
            return Err(stale_lease_err());
        }
        self.invalidate_scope(settings, account).await;
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    async fn bootstrap_live_history(
        &self,
        lease: SyncLeaseTarget,
        scan_gen: i64,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
        baseline_hid: u64,
    ) -> Result<Option<u64>, GmailError> {
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        let current = self
            .store
            .get_sync_state(ws, acct)
            .await
            .map_err(|_| db_err("get_sync_state"))?
            .filter(|state| {
                state.scan_generation == scan_gen && state.baseline_history_id == Some(baseline_hid)
            })
            .ok_or_else(stale_lease_err)?;
        let start = current.bootstrap_live_history_id.unwrap_or(baseline_hid);
        match self
            .sync_history(
                lease,
                account,
                settings,
                access_token,
                start,
                Some(scan_gen),
            )
            .await
        {
            Err(err) if err.kind == GmailErrorKind::HistoryExpired => {
                if !self
                    .store
                    .save_scan_baseline_cas(ws, acct, lease_token, None, false, None)
                    .await
                    .map_err(|_| db_err("reset_scan_baseline"))?
                {
                    return Err(stale_lease_err());
                }
                // Keep historical archive and previous processed cursor. A new
                // full baseline is required because this proof has expired.
                Err(err)
            }
            other => other,
        }
    }

    /// A Gmail listing may change while paginating. Never tombstone solely
    /// from absence: confirm each older, unseen message independently by ID.
    async fn reconcile_scan_absence(
        &self,
        lease: SyncLeaseTarget,
        scan_gen: i64,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
    ) -> Result<bool, GmailError> {
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        let state = self
            .store
            .get_sync_state(ws, acct)
            .await
            .map_err(|_| db_err("get_absence_progress"))?
            .filter(|s| s.scan_generation == scan_gen && s.bootstrap_list_complete)
            .ok_or_else(stale_lease_err)?;
        if state.bootstrap_absence_complete {
            return Ok(true);
        }
        let mut after_id = state.bootstrap_absence_after_id;
        let candidates = self
            .store
            .list_scan_unseen(ws, acct, lease_token, scan_gen, after_id.as_deref())
            .await
            .map_err(|_| db_err("list_scan_unseen"))?;
        let started = std::time::Instant::now();
        for id in &candidates {
            let pending = self
                .store
                .pending_message_repair(ws, acct, id)
                .await
                .map_err(|_| db_err("pending_message_repair"))?;
            let notify = pending.as_ref().is_some_and(|(notify, _, _)| *notify);
            let cutoff = pending.as_ref().and_then(|(_, _, cutoff)| *cutoff);
            let required = pending.and_then(|(_, history, _)| history);
            let request_started = Utc::now();
            let result = self
                .client
                .get_message(
                    settings,
                    &account.grant_id,
                    access_token,
                    id,
                    "full",
                    RequestPriority::BackgroundSync,
                )
                .await;
            let changed = match result {
                Ok(mut msg)
                    if msg.id == *id
                        && required.is_none_or(|required| {
                            msg.history_id.is_some_and(|actual| actual >= required)
                        }) =>
                {
                    let hydrated = self
                        .client
                        .hydrate_external_body(
                            settings,
                            &account.grant_id,
                            access_token,
                            &mut msg,
                            RequestPriority::BackgroundSync,
                        )
                        .await;
                    if let Err(err) = hydrated {
                        self.record_scan_item_failure(lease, id, request_started, err)
                            .await?;
                        false
                    } else {
                        self.process_dsn_if_present(account, settings, &msg).await?;
                        let dsn = parse_dsn_message(&msg).is_some();
                        if dsn {
                            self.invalidate_scope(settings, account).await;
                        }
                        match self
                            .persist_message_resource_with_lease(
                                ws,
                                acct,
                                Some(lease_token),
                                &account.email,
                                &msg,
                                Some(request_started),
                                notify.then_some((account, ArrivalEvidence::Repair)),
                                cutoff,
                            )
                            .await
                        {
                            Ok(changed) => {
                                if notify && self.notice_context.is_some() {
                                    self.store.notify_mail_event_batch().await;
                                }
                                changed
                            }
                            Err(err) if err.code == "gmail_invalid_archive_content" => {
                                self.record_scan_item_failure(lease, id, request_started, err)
                                    .await?;
                                false
                            }
                            Err(err) => return Err(err),
                        }
                    }
                }
                Ok(_) => {
                    self.record_scan_item_failure(
                        lease,
                        id,
                        request_started,
                        GmailError::new(
                            GmailErrorKind::InvalidResponse,
                            "gmail_message_identity_mismatch",
                            "Gmail returned an unexpected message identity or version",
                        ),
                    )
                    .await?;
                    false
                }
                Err(err) if err.kind == GmailErrorKind::NotFound => {
                    let (accepted, changed) = self
                        .store
                        .confirm_scan_absence_changed(ws, acct, lease_token, scan_gen, id)
                        .await
                        .map_err(|_| db_err("confirm_scan_absence"))?;
                    if !accepted {
                        return Err(stale_lease_err());
                    }
                    changed
                }
                Err(err) => {
                    // An unavailable or malformed individual message isn't
                    // proof of deletion. Retain it and its durable repair
                    // obligation; auth/quota failures still stop the slice.
                    self.record_scan_item_failure(lease, id, request_started, err)
                        .await?;
                    false
                }
            };
            if changed {
                self.invalidate_scope(settings, account).await;
            }
            after_id = Some(id.clone());
            if !self
                .store
                .save_absence_progress_cas(
                    ws,
                    acct,
                    lease_token,
                    scan_gen,
                    after_id.as_deref(),
                    false,
                )
                .await
                .map_err(|_| db_err("save_absence_progress"))?
            {
                return Err(stale_lease_err());
            }
            if started.elapsed() >= SYNC_SLICE_TIME {
                return Ok(false);
            }
        }
        // The DB candidate query is bounded at 25. A short page proves
        // exhaustion; a full page yields and resumes after its last item.
        if candidates.len() >= SYNC_ITEM_LIMIT {
            return Ok(false);
        }
        if !self
            .store
            .save_absence_progress_cas(ws, acct, lease_token, scan_gen, after_id.as_deref(), true)
            .await
            .map_err(|_| db_err("finish_absence_progress"))?
        {
            return Err(stale_lease_err());
        }
        Ok(true)
    }

    async fn record_scan_item_failure(
        &self,
        lease: SyncLeaseTarget,
        id: &str,
        started: DateTime<Utc>,
        err: GmailError,
    ) -> Result<(), GmailError> {
        if err.is_auth_failure()
            || matches!(
                err.kind,
                GmailErrorKind::RateLimited
                    | GmailErrorKind::QuotaExceeded
                    | GmailErrorKind::InsufficientScope
            )
        {
            return Err(err);
        }
        if !self
            .store
            .record_bad_message_with_notification(
                lease.ws,
                lease.acct,
                lease.lease_token,
                id,
                err.code,
                Some(&err.message),
                started,
                false,
                None,
                None,
            )
            .await
            .map_err(|_| db_err("record_scan_item_failure"))?
        {
            return Err(stale_lease_err());
        }
        Ok(())
    }

    async fn sync_history(
        &self,
        lease: SyncLeaseTarget,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
        start_history_id: u64,
        bootstrap_gen: Option<i64>,
    ) -> Result<Option<u64>, GmailError> {
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        let _ = self
            .store
            .set_sync_status_cas(
                ws,
                acct,
                lease_token,
                if bootstrap_gen.is_some() {
                    "bootstrapping"
                } else {
                    "syncing"
                },
                None,
                None,
            )
            .await;

        let existing_sync = self
            .store
            .get_sync_state(ws, acct)
            .await
            .map_err(|_| db_err("get_sync_state"))?;
        let history_notice_cutoff = existing_sync.as_ref().and_then(|state| {
            if bootstrap_gen.is_some() {
                state.scan_started_at
            } else {
                state.last_history_sync_at
            }
        });
        let mut page_token: Option<String> = existing_sync.as_ref().and_then(|s| {
            if bootstrap_gen.is_some() {
                s.bootstrap_live_page_token.clone()
            } else {
                s.history_page_token.clone()
            }
        });
        let mut latest_history_id: Option<u64> = existing_sync.as_ref().and_then(|s| {
            if bootstrap_gen.is_some() {
                None
            } else {
                s.history_target_id
            }
        });
        let mut used_persisted_page_token = page_token.is_some();
        let mut pages_done = 0usize;
        let slice_started = std::time::Instant::now();
        let mut seen_page_tokens: HashSet<String> = existing_sync
            .as_ref()
            .map(|state| {
                if bootstrap_gen.is_some() {
                    state.bootstrap_live_page_trail.iter().cloned().collect()
                } else {
                    state.history_page_trail.iter().cloned().collect()
                }
            })
            .unwrap_or_default();
        seen_page_tokens.extend(page_token.iter().cloned());
        let mut retained_progress = existing_sync.as_ref().and_then(|state| {
            state
                .history_work_digest
                .clone()
                .zip(state.history_work_after_id.clone())
        });

        loop {
            let renewed = self
                .store
                .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
                .await
                .map_err(|_| db_err("renew_sync_lease"))?;
            if !renewed {
                return Err(stale_lease_err());
            }

            let history_request_started = Utc::now();
            let page = match self
                .client
                .list_history(
                    settings,
                    &account.grant_id,
                    access_token,
                    ListHistoryParams {
                        start_history_id,
                        page_token: page_token.as_deref(),
                        max_results: if bootstrap_gen.is_some() {
                            BOOTSTRAP_LIVE_HISTORY_PAGE_SIZE
                        } else {
                            100
                        },
                    },
                    RequestPriority::BackgroundSync,
                )
                .await
            {
                Ok(p) => p,
                Err(err)
                    if used_persisted_page_token
                        && matches!(
                            err.kind,
                            GmailErrorKind::HistoryExpired | GmailErrorKind::BadRequest
                        ) =>
                {
                    used_persisted_page_token = false;
                    page_token = None;
                    latest_history_id = None;
                    retained_progress = None;
                    let reset = if let Some(scan_gen) = bootstrap_gen {
                        self.store
                            .save_bootstrap_live_history_cas(
                                ws,
                                acct,
                                lease_token,
                                scan_gen,
                                start_history_id,
                                None,
                                None,
                            )
                            .await
                    } else {
                        self.store
                            .save_history_page_token_cas(ws, acct, lease_token, None, None)
                            .await
                    }
                    .map_err(|_| db_err("reset_history_page_token"))?;
                    if !reset {
                        return Err(stale_lease_err());
                    }
                    continue;
                }
                Err(err) => return Err(err),
            };
            used_persisted_page_token = false;

            if let Some(hid) = page.history_id {
                latest_history_id = Some(latest_history_id.map_or(hid, |cur| cur.max(hid)));
                if !self
                    .store
                    .record_observed_history_id_cas(ws, acct, lease_token, hid)
                    .await
                    .map_err(|_| db_err("record_observed_history"))?
                {
                    return Err(stale_lease_err());
                }
            }

            let page_ops = plan_history_page(page.history)?;

            // Provider pages can change when fetched again. Skip a durable
            // partial prefix only if the exact ordered per-message operation
            // set is unchanged for this scan generation/start/page token.
            let mut ops = page_ops.into_iter().collect::<Vec<_>>();
            if ops
                .iter()
                .any(|(id, (event, _))| !valid_archive_id(id) || *event == 0)
            {
                return Err(invalid_archive_content(
                    "Gmail History returned an invalid message identity or version",
                ));
            }
            ops.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
            let mut digest = Sha256::new();
            digest.update(b"gmail-history-page-v1");
            digest.update(start_history_id.to_be_bytes());
            digest.update(bootstrap_gen.unwrap_or(-1).to_be_bytes());
            if let Some(token) = page_token.as_ref() {
                digest.update((token.len() as u64).to_be_bytes());
                digest.update(token.as_bytes());
            } else {
                digest.update(0u64.to_be_bytes());
            }
            for (id, (event, op)) in &ops {
                digest.update((id.len() as u64).to_be_bytes());
                digest.update(id.as_bytes());
                digest.update(event.to_be_bytes());
                digest.update([match op {
                    HistoryOp::FullFetch { added: true } => 1,
                    HistoryOp::FullFetch { added: false } => 2,
                    HistoryOp::LabelSnapshot => 3,
                    HistoryOp::Delete => 4,
                }]);
            }
            let digest = hex::encode(digest.finalize());
            if let Some((previous, last)) = retained_progress.take()
                && previous == digest
            {
                ops.retain(|(id, _)| id > &last);
            }
            let op_count = ops.len();
            let mut may_notify = false;
            let mut page_mutated = false;
            let page_result: Result<bool, GmailError> = async {
                for (idx, (msg_id, (event_id, op))) in ops.into_iter().enumerate() {
                    if idx > 0 && idx % 10 == 0 {
                        let ok = self
                            .store
                            .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
                            .await
                            .map_err(|_| db_err("renew_sync_lease"))?;
                        if !ok {
                            return Err(stale_lease_err());
                        }
                    }
                    match op {
                        HistoryOp::FullFetch { added } => {
                            // History messagesAdded is independent evidence of a new
                            // arrival after the observed baseline, even if a
                            // concurrent first list page archived it earlier.
                            // persist enforces the fresh/human inbound cutoff.
                            may_notify |= added;
                            page_mutated |= self
                                .fetch_and_store_message_with_lease(
                                    ws,
                                    acct,
                                    lease_token,
                                    account,
                                    settings,
                                    access_token,
                                    &msg_id,
                                    added.then_some(ArrivalEvidence::MessagesAdded),
                                    Some(event_id),
                                    if added { history_notice_cutoff } else { None },
                                )
                                .await?;
                        }
                        HistoryOp::LabelSnapshot => {
                            page_mutated |= self
                                .refresh_labels_or_full(
                                    lease,
                                    account,
                                    settings,
                                    access_token,
                                    &msg_id,
                                    event_id,
                                )
                                .await?;
                        }
                        HistoryOp::Delete => {
                            page_mutated |= self
                                .store
                                .mark_archived_message_deleted_with_lease_changed(
                                    ws,
                                    acct,
                                    &msg_id,
                                    history_request_started,
                                    lease_token,
                                    event_id,
                                )
                                .await
                                .map_err(|_| db_err("mark_archived_message_deleted"))?;
                        }
                    }
                    if idx + 1 < op_count
                        && (idx + 1 >= SYNC_ITEM_LIMIT
                            || slice_started.elapsed() >= SYNC_SLICE_TIME)
                    {
                        if !self
                            .store
                            .save_history_work_cas(
                                ws,
                                acct,
                                lease_token,
                                bootstrap_gen,
                                start_history_id,
                                page_token.as_deref(),
                                &digest,
                                &msg_id,
                            )
                            .await
                            .map_err(|_| db_err("save_history_work"))?
                        {
                            return Err(stale_lease_err());
                        }
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            .await;
            if page_mutated {
                self.invalidate_scope(settings, account).await;
            }

            if may_notify && self.notice_context.is_some() {
                self.store.notify_mail_event_batch().await;
            }
            if page_result? {
                return Ok(None);
            }
            pages_done += 1;
            match page.next_page_token {
                Some(tok) => {
                    // An empty History page with a valid continuation is legal.
                    // Empty tokens, oversized tokens and cycles are not final evidence.
                    if tok.is_empty() || tok.len() > 8192 || !seen_page_tokens.insert(tok.clone()) {
                        tracing::warn!(account_id = %account.account_id, "Gmail History returned malformed or cyclic nextPageToken; resetting page cursor");
                        let reset_ok = if let Some(scan_gen) = bootstrap_gen {
                            self.store
                                .save_bootstrap_live_history_cas(
                                    ws,
                                    acct,
                                    lease_token,
                                    scan_gen,
                                    start_history_id,
                                    None,
                                    None,
                                )
                                .await
                        } else {
                            self.store
                                .save_history_page_token_cas(ws, acct, lease_token, None, None)
                                .await
                        }
                        .map_err(|_| db_err("reset_cyclic_history_page_token"))?;
                        if !reset_ok {
                            return Err(stale_lease_err());
                        }
                        return Err(GmailError::new(
                            GmailErrorKind::InvalidResponse,
                            "invalid_response",
                            "Malformed or cyclic Gmail History continuation",
                        ));
                    }
                    let saved_tok = if let Some(scan_gen) = bootstrap_gen {
                        self.store
                            .save_bootstrap_live_history_cas(
                                ws,
                                acct,
                                lease_token,
                                scan_gen,
                                start_history_id,
                                Some(&tok),
                                None,
                            )
                            .await
                    } else {
                        self.store
                            .save_history_page_token_cas(
                                ws,
                                acct,
                                lease_token,
                                Some(&tok),
                                latest_history_id,
                            )
                            .await
                    }
                    .map_err(|_| db_err("save_history_page_token_cas"))?;
                    if !saved_tok {
                        return Err(stale_lease_err());
                    }
                    if bootstrap_gen.is_some()
                        || pages_done >= HISTORY_SLICE_PAGES
                        || slice_started.elapsed() >= SYNC_SLICE_TIME
                    {
                        return Ok(None);
                    }
                    page_token = Some(tok);
                }
                _ => {
                    latest_history_id = Some(
                        page.history_id
                            .filter(|id| *id >= start_history_id && *id > 0)
                            .ok_or_else(|| {
                                GmailError::new(
                                    GmailErrorKind::InvalidResponse,
                                    "gmail_missing_history_id",
                                    "Final Gmail History page has no valid checkpoint",
                                )
                            })?,
                    );
                    break;
                }
            }
        }

        let next_cursor = latest_history_id.ok_or_else(|| {
            GmailError::new(
                GmailErrorKind::InvalidResponse,
                "gmail_missing_history_id",
                "Gmail History has no checkpoint",
            )
        })?;
        if let Some(scan_gen) = bootstrap_gen {
            if !self
                .store
                .save_bootstrap_live_history_cas(
                    ws,
                    acct,
                    lease_token,
                    scan_gen,
                    start_history_id,
                    None,
                    Some(next_cursor),
                )
                .await
                .map_err(|_| db_err("save_bootstrap_live_history"))?
            {
                return Err(stale_lease_err());
            }
            return Ok(Some(next_cursor));
        }
        let committed = self
            .store
            .advance_processed_history_cas(ws, acct, lease_token, next_cursor, false)
            .await
            .map_err(|_| db_err("advance_processed_history_cas"))?;
        if !committed {
            return Err(stale_lease_err());
        }

        Ok(Some(next_cursor))
    }

    /// Gmail History is an event hint, never a label snapshot. Only an
    /// authoritative, versioned current response can patch an already archived
    /// message. Unknown rows and ambiguous/incomplete results use full repair.
    async fn refresh_labels_or_full(
        &self,
        lease: SyncLeaseTarget,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
        message_id: &str,
        event_id: u64,
    ) -> Result<bool, GmailError> {
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        if let Some(started) = self
            .store
            .active_archived_message_observation_start(ws, acct, message_id)
            .await
            .map_err(|_| db_err("active_archived_message_observation_start"))?
        {
            match self
                .client
                .get_message_label_snapshot(
                    settings,
                    &account.grant_id,
                    access_token,
                    message_id,
                    RequestPriority::BackgroundSync,
                )
                .await
            {
                Ok(snapshot) if snapshot.id == message_id => {
                    if let (Some(history_id), Some(labels)) =
                        (snapshot.history_id, snapshot.label_ids)
                        && history_id >= event_id
                        && history_id > 0
                        && labels.iter().all(|l| valid_archive_id(l))
                    {
                        let result = self
                            .store
                            .apply_label_snapshot_guarded(
                                ws,
                                acct,
                                lease_token,
                                message_id,
                                history_id,
                                started,
                                &labels,
                            )
                            .await
                            .map_err(|_| db_err("apply_label_snapshot_guarded"))?;
                        match result.as_str() {
                            "applied" => return Ok(true),
                            "unchanged" => return Ok(false),
                            "stale_lease" => return Err(stale_lease_err()),
                            "full_required" => {}
                            _ => return Err(db_err("invalid_label_snapshot_result")),
                        }
                    }
                }
                Err(err)
                    if err.is_auth_failure()
                        || matches!(
                            err.kind,
                            GmailErrorKind::RateLimited
                                | GmailErrorKind::QuotaExceeded
                                | GmailErrorKind::InsufficientScope
                        ) =>
                {
                    return Err(err);
                }
                _ => {}
            }
        }
        self.fetch_and_store_message_with_lease(
            ws,
            acct,
            lease_token,
            account,
            settings,
            access_token,
            message_id,
            None,
            Some(event_id),
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn fetch_and_store_message_with_lease(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease_token: Uuid,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
        message_id: &str,
        evidence: Option<ArrivalEvidence>,
        required_history_id: Option<u64>,
        notice_not_before: Option<DateTime<Utc>>,
    ) -> Result<bool, GmailError> {
        if !valid_archive_id(message_id) {
            return Err(invalid_archive_content(
                "Invalid requested Gmail message identity",
            ));
        }
        let pending = self
            .store
            .pending_message_repair(ws, acct, message_id)
            .await
            .map_err(|_| db_err("pending_message_repair"))?;
        let new_repair = pending.is_none();
        let notify_from_prior =
            evidence.is_none() && pending.as_ref().is_some_and(|(notify, _, _)| *notify);
        let notify_on_persist = evidence.is_some() || notify_from_prior;
        let arrival = if new_repair {
            evidence
        } else {
            notify_on_persist.then_some(ArrivalEvidence::Repair)
        };
        let prior_cutoff = pending.as_ref().and_then(|(_, _, cutoff)| *cutoff);
        let notice_not_before = match (notice_not_before, prior_cutoff) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        let required_history_id =
            required_history_id.max(pending.and_then(|(_, version, _)| version));
        let request_started = Utc::now();
        let fetched: Result<MessageResource, GmailError> =
            tokio::time::timeout(Duration::from_secs(35), async {
                let mut msg = self
                    .client
                    .get_message(
                        settings,
                        &account.grant_id,
                        access_token,
                        message_id,
                        "full",
                        RequestPriority::BackgroundSync,
                    )
                    .await?;
                if msg.id != message_id {
                    return Err(GmailError::new(
                        GmailErrorKind::InvalidResponse,
                        "gmail_message_identity_mismatch",
                        "Gmail returned a different message ID",
                    ));
                }
                if required_history_id
                    .is_some_and(|required| msg.history_id.is_none_or(|actual| actual < required))
                {
                    return Err(GmailError::new(
                        GmailErrorKind::InvalidResponse,
                        "gmail_message_history_behind_event",
                        "Gmail resource has not yet reached the required History version",
                    ));
                }
                self.client
                    .hydrate_external_body(
                        settings,
                        &account.grant_id,
                        access_token,
                        &mut msg,
                        RequestPriority::BackgroundSync,
                    )
                    .await?;
                Ok(msg)
            })
            .await
            .unwrap_or_else(|_| {
                Err(GmailError::new(
                    GmailErrorKind::TransportTimeout,
                    "gmail_message_fetch_timeout",
                    "Gmail message fetch exceeded its bounded request budget",
                ))
            });
        let msg = match fetched {
            Ok(m) => m,
            Err(err)
                if matches!(
                    err.kind,
                    GmailErrorKind::RateLimited | GmailErrorKind::QuotaExceeded
                ) || err.is_auth_failure()
                    || err.kind == GmailErrorKind::InsufficientScope =>
            {
                return Err(err);
            }
            Err(err) => {
                // A single resource 404 is not a deletion proof. Isolate
                // it together with malformed/per-message 5xx failures;
                // status reflects repair_needed and repair_bad_messages retries them later.
                if !self
                    .store
                    .record_bad_message_with_notification(
                        ws,
                        acct,
                        lease_token,
                        message_id,
                        err.code,
                        Some(&err.message),
                        request_started,
                        notify_on_persist,
                        required_history_id,
                        notice_not_before,
                    )
                    .await
                    .map_err(|_| db_err("record_bad_message"))?
                {
                    return Err(stale_lease_err());
                }
                // Existing repair obligations cannot repeatedly stall a history
                // page. Only a cluster of newly failing resources is evidence
                // to stop opening additional requests in this slice.
                if new_repair
                    && matches!(
                        err.kind,
                        GmailErrorKind::Unavailable | GmailErrorKind::TransportTimeout
                    )
                    && self
                        .store
                        .recent_transient_message_failures(
                            ws,
                            acct,
                            Utc::now() - ChronoDuration::seconds(90),
                        )
                        .await
                        .map_err(|_| db_err("count_transient_failures"))?
                        >= 3
                {
                    return Err(err);
                }
                return Ok(false);
            }
        };

        // DSN evidence must be durable before the message can mark a scan
        // member seen / resolve a repair record / advance the history cursor.
        self.process_dsn_if_present(account, settings, &msg).await?;
        if parse_dsn_message(&msg).is_some() {
            self.invalidate_scope(settings, account).await;
        }
        let persisted = self
            .persist_message_resource_with_lease(
                ws,
                acct,
                Some(lease_token),
                &account.email,
                &msg,
                Some(request_started),
                arrival.map(|source| (account, source)),
                notice_not_before,
            )
            .await;
        match persisted {
            Err(err) if err.code == "gmail_invalid_archive_content" => {
                if !self
                    .store
                    .record_bad_message_with_notification(
                        ws,
                        acct,
                        lease_token,
                        message_id,
                        err.code,
                        Some(&err.message),
                        request_started,
                        notify_on_persist,
                        required_history_id,
                        notice_not_before,
                    )
                    .await
                    .map_err(|_| db_err("record_archive_content_failure"))?
                {
                    return Err(stale_lease_err());
                }
                Ok(false)
            }
            Ok(changed) => {
                if notify_from_prior && self.notice_context.is_some() {
                    self.store.notify_mail_event_batch().await;
                }
                Ok(changed)
            }
            Err(err) => Err(err),
        }
    }

    pub async fn process_dsn_if_present(
        &self,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        msg: &MessageResource,
    ) -> Result<(), GmailError> {
        let Some(report) = parse_dsn_message(msg) else {
            return Ok(());
        };
        if report.ambiguous {
            tracing::warn!(
                gmail_msg_id = %msg.id,
                "Ambiguous RFC 3464 DSN without Original-Message-ID; skipping auto-attribution"
            );
            return Ok(());
        }
        let Some(orig_rfc_id) = report.original_rfc_message_id.as_deref() else {
            return Ok(());
        };
        let reported_at = msg
            .internal_date
            .and_then(DateTime::from_timestamp_millis)
            .unwrap_or_else(Utc::now);

        for (idx, rec) in report.recipients.iter().enumerate() {
            if orig_rfc_id.chars().any(char::is_control)
                || rec
                    .final_recipient
                    .as_ref()
                    .is_some_and(|s| s.chars().any(char::is_control))
                || rec
                    .status_code
                    .as_ref()
                    .is_some_and(|s| s.chars().any(char::is_control))
                || rec.action.chars().any(char::is_control)
            {
                tracing::warn!(
                    "Ignoring malformed DSN identity/header; original email remains available"
                );
                continue;
            }

            let smtp_code = rec.smtp_code.unwrap_or(match rec.failure_kind {
                DsnFailureKind::Permanent => 550,
                DsnFailureKind::Transient => 451,
                DsnFailureKind::Ambiguous => 451,
            });
            let kind = match rec.failure_kind {
                DsnFailureKind::Permanent => "permanent",
                DsnFailureKind::Transient => "transient",
                DsnFailureKind::Ambiguous => "ambiguous",
            };
            let mut hasher = Sha256::new();
            hasher.update(b"gmail-dsn-v1\0");
            hasher.update(account.grant_id.as_bytes());
            hasher.update(b"\0");
            hasher.update(msg.id.as_bytes());
            hasher.update(b"\0");
            hasher.update(idx.to_string().as_bytes());
            let digest = hex::encode(hasher.finalize());

            match sqlx::query_scalar::<_, bool>(
                "SELECT facai.record_gmail_delivery_failure_scoped($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
            )
            .bind(&settings.client_id)
            .bind("google")
            .bind(&account.grant_id)
            .bind(account.account_id)
            .bind(orig_rfc_id)
            .bind(&msg.id)
            .bind(&digest)
            .bind(smtp_code)
            .bind(kind)
            .bind(&rec.action)
            .bind(rec.status_code.as_deref())
            .bind(rec.final_recipient.as_deref())
            .bind(reported_at)
            .fetch_one(self.store.pool())
            .await
            {
                Ok(true) => {
                    tracing::info!(
                        gmail_msg_id = %msg.id,
                        smtp_code,
                        failure_kind = kind,
                        "Persisted RFC 3464 DSN evidence"
                    );
                }
                Ok(false) => return Err(stale_lease_err()),
                Err(_) => return Err(db_err("record_gmail_delivery_failure")),
            }
        }
        Ok(())
    }

    /// Resolve a phantom History reference only when three facts agree:
    /// a prolonged individual 404, absence from every unfiltered listing
    /// page, and a fresh messages.get 404 at the same mailbox History.
    /// Never delete a stored message and never infer a provider deletion
    /// from the existence of a repair record alone.
    async fn reconcile_absent_history_repairs(
        &self,
        lease: SyncLeaseTarget,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
        auth_generation: i32,
    ) -> Result<(), GmailError> {
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        let (saved, due) = self
            .store
            .absence_repair_progress(ws, acct, lease_token)
            .await
            .map_err(|_| db_err("absence_repair_progress"))?
            .ok_or_else(stale_lease_err)?;
        if saved.is_none() && !due {
            return Ok(());
        }

        let state = self
            .store
            .get_sync_state(ws, acct)
            .await
            .map_err(|_| db_err("absence_repair_sync_state"))?
            .ok_or_else(stale_lease_err)?;
        let Some(baseline) = state.history_id.filter(|id| {
            *id > 0
                && Some(*id) == state.observed_latest_history_id
                && state.baseline_history_id.is_none()
                && !state.manual_resync_requested
        }) else {
            if saved.is_some() {
                self.save_absence_progress(lease, None).await?;
            }
            return Ok(());
        };
        let mut scan = if let Some(value) = saved {
            match serde_json::from_value::<AbsenceRepairScan>(value) {
                Ok(scan)
                    if scan.baseline == baseline
                        && scan.auth_generation == auth_generation
                        && scan.started_at > Utc::now() - ABSENCE_REPAIR_MAX_AGE
                        && scan.pages <= ABSENCE_REPAIR_MAX_PAGES
                        && !scan.candidates.is_empty()
                        && scan.candidates.len() <= 10
                        && scan.absent.iter().all(|id| scan.candidates.contains(id))
                        && scan.candidates.iter().all(|id| valid_archive_id(id))
                        && scan.checked_count <= scan.absent.len()
                        && scan
                            .confirmed
                            .iter()
                            .all(|id| scan.absent[..scan.checked_count].contains(id))
                        && (!scan.complete || (scan.pages > 0 && scan.page_token.is_none()))
                        && (scan.complete
                            || (scan.checked_count == 0 && scan.confirmed.is_empty())) =>
                {
                    scan
                }
                _ => {
                    self.save_absence_progress(lease, None).await?;
                    return Ok(());
                }
            }
        } else {
            let candidates = self
                .store
                .absence_repair_candidates(ws, acct, lease_token)
                .await
                .map_err(|_| db_err("absence_repair_candidates"))?;
            if candidates.is_empty() {
                return Ok(());
            }
            if candidates.iter().any(|id| !valid_archive_id(id)) {
                return Err(invalid_archive_content(
                    "Invalid Gmail absence repair identity",
                ));
            }
            AbsenceRepairScan {
                baseline,
                auth_generation,
                started_at: Utc::now(),
                absent: candidates.clone(),
                candidates,
                page_token: None,
                pages: 0,
                complete: false,
                checked_count: 0,
                confirmed: Vec::new(),
            }
        };

        // Profile is read before every slice, including resumed slices. No
        // pagination proof survives a changed identity or History frontier.
        let profile = self
            .client
            .get_profile(
                settings,
                &account.grant_id,
                access_token,
                RequestPriority::BackgroundSync,
            )
            .await?;
        if !profile.email_address.eq_ignore_ascii_case(&account.email)
            || profile.history_id != Some(baseline)
        {
            self.save_absence_progress(lease, None).await?;
            return Ok(());
        }
        let started = std::time::Instant::now();
        let mut slice_pages = 0usize;
        while !scan.complete {
            if scan.pages >= ABSENCE_REPAIR_MAX_PAGES {
                self.save_absence_progress(lease, None).await?;
                return Ok(());
            }
            let prior = scan.page_token.clone();
            let list = match self
                .client
                .list_messages(
                    settings,
                    &account.grant_id,
                    access_token,
                    ListMessagesParams {
                        query: None,
                        label_ids: &[],
                        max_results: 500,
                        page_token: prior.as_deref(),
                        include_spam_trash: true,
                    },
                    RequestPriority::BackgroundSync,
                )
                .await
            {
                Ok(list) => list,
                Err(err)
                    if matches!(
                        err.kind,
                        GmailErrorKind::BadRequest | GmailErrorKind::NotFound
                    ) =>
                {
                    // An invalid continuation is never a completed listing.
                    self.save_absence_progress(lease, None).await?;
                    return Ok(());
                }
                Err(err) => return Err(err),
            };
            if list.messages.iter().any(|m| !valid_archive_id(&m.id))
                || (list.messages.is_empty()
                    && !(scan.pages == 0
                        && profile.messages_total == Some(0)
                        && list.next_page_token.is_none()))
            {
                self.save_absence_progress(lease, None).await?;
                return Ok(());
            }
            for m in list.messages {
                scan.absent.retain(|id| *id != m.id);
            }
            scan.page_token = list.next_page_token;
            if scan
                .page_token
                .as_ref()
                .is_some_and(|token| token.is_empty() || Some(token) == prior.as_ref())
            {
                self.save_absence_progress(lease, None).await?;
                return Ok(());
            }
            scan.pages += 1;
            slice_pages += 1;
            scan.complete = scan.page_token.is_none();
            self.save_absence_progress(lease, Some(&scan)).await?;
            if (!scan.complete && slice_pages >= ABSENCE_REPAIR_PAGES_PER_SLICE)
                || started.elapsed() >= ABSENCE_REPAIR_SLICE
            {
                return Ok(());
            }
        }

        // A listing without the resource is not enough by itself. Check the
        // actual message endpoint, not the MIME attachment endpoint, again.
        while scan.checked_count < scan.absent.len() {
            let id = &scan.absent[scan.checked_count];
            match self
                .client
                .get_message(
                    settings,
                    &account.grant_id,
                    access_token,
                    id,
                    "minimal",
                    RequestPriority::BackgroundSync,
                )
                .await
            {
                Err(err) if err.kind == GmailErrorKind::NotFound && err.status == Some(404) => {
                    scan.confirmed.push(id.clone());
                }
                Ok(msg) if msg.id == *id => {} // normal repair still owns hydration
                Ok(_) => {
                    return Err(invalid_archive_content(
                        "Unexpected Gmail absence check identity",
                    ));
                }
                Err(err) => return Err(err),
            }
            scan.checked_count += 1;
            self.save_absence_progress(lease, Some(&scan)).await?;
            if started.elapsed() >= ABSENCE_REPAIR_SLICE {
                return Ok(());
            }
        }
        let end = self
            .client
            .get_profile(
                settings,
                &account.grant_id,
                access_token,
                RequestPriority::BackgroundSync,
            )
            .await?;
        if !end.email_address.eq_ignore_ascii_case(&account.email)
            || end.history_id != Some(baseline)
        {
            self.save_absence_progress(lease, None).await?;
            return Ok(());
        }
        let closed = self
            .store
            .finish_absence_repair(
                ws,
                acct,
                lease_token,
                auth_generation,
                baseline,
                &scan.candidates,
                &scan.confirmed,
            )
            .await
            .map_err(|_| db_err("finish_absence_repair"))?;
        if closed < 0 {
            // A concurrent observed event, manual resync or reauthorization
            // superseded the proof. Do not advance History or clear repairs.
            self.save_absence_progress(lease, None).await?;
        } else if closed > 0 {
            tracing::info!(%acct, baseline, closed, "Confirmed absent Gmail History references");
        }
        Ok(())
    }

    async fn save_absence_progress(
        &self,
        lease: SyncLeaseTarget,
        scan: Option<&AbsenceRepairScan>,
    ) -> Result<(), GmailError> {
        let value = scan
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| db_err("encode_absence_repair_progress"))?;
        if self
            .store
            .save_absence_repair_progress(lease.ws, lease.acct, lease.lease_token, value.as_ref())
            .await
            .map_err(|_| db_err("save_absence_repair_progress"))?
        {
            Ok(())
        } else {
            Err(stale_lease_err())
        }
    }

    async fn repair_bad_messages(
        &self,
        lease: SyncLeaseTarget,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
        limit: i64,
    ) -> Result<(), GmailError> {
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        let bad_ids = self
            .store
            .list_unresolved_bad_messages_with_notice(ws, acct, limit)
            .await
            .map_err(|_| db_err("list_unresolved_bad_messages"))?;
        let started = std::time::Instant::now();
        let mut may_notify = false;
        let mut repaired_any = false;
        let mut failure = None;
        for (mid, notify_on_persist, required_history, cutoff) in bad_ids {
            may_notify |= notify_on_persist;
            if !self
                .store
                .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
                .await
                .map_err(|_| db_err("renew_sync_lease"))?
            {
                return Err(stale_lease_err());
            }
            match self
                .fetch_and_store_message_with_lease(
                    ws,
                    acct,
                    lease_token,
                    account,
                    settings,
                    access_token,
                    &mid,
                    notify_on_persist.then_some(ArrivalEvidence::Repair),
                    required_history,
                    cutoff,
                )
                .await
            {
                Ok(changed) => {
                    repaired_any |= changed;
                }
                Err(err) => {
                    failure = Some(err);
                    break;
                }
            }
            if started.elapsed() >= SYNC_SLICE_TIME {
                break;
            }
        }
        if repaired_any {
            self.invalidate_scope(settings, account).await;
        }
        if may_notify && self.notice_context.is_some() {
            self.store.notify_mail_event_batch().await;
        }
        match failure {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    pub async fn persist_message_resource(
        &self,
        ws: Uuid,
        acct: Uuid,
        account_email: &str,
        msg: &MessageResource,
    ) -> Result<bool, GmailError> {
        self.persist_message_resource_with_lease(
            ws,
            acct,
            None,
            account_email,
            msg,
            None,
            None,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn persist_message_resource_with_lease(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease_token: Option<Uuid>,
        account_email: &str,
        msg: &MessageResource,
        repair_observed_before: Option<DateTime<Utc>>,
        candidate: Option<(&StoredGmailAccount, ArrivalEvidence)>,
        notice_not_before: Option<DateTime<Utc>>,
    ) -> Result<bool, GmailError> {
        let parsed = normalize_archive_message(msg)?;
        let direction = if parsed
            .from
            .iter()
            .any(|a| a.email.eq_ignore_ascii_case(account_email))
            || parsed.label_ids.iter().any(|l| l == "SENT")
        {
            "outbound"
        } else {
            "inbound"
        };

        let date_secs = (parsed.internal_date_ms / 1000).max(0);
        let incoming = candidate.and_then(|(account, evidence)| {
            let (workspace_scope, recipient_subject) = self.notice_context.as_ref()?;
            // Preserve the existing 30-minute delivery horizon: no historical
            // bootstrap/backfill or own sent copies, spam, trash, drafts or DSNs.
            let now_ms = Utc::now().timestamp_millis();
            let recovered = parsed.internal_date_ms < now_ms - 30 * 60 * 1000;
            let justified_recovery = notice_not_before
                .is_some_and(|cutoff| parsed.internal_date_ms >= cutoff.timestamp_millis());
            if direction != "inbound"
                || !parsed.label_ids.iter().any(|l| l == "INBOX")
                || parsed
                    .label_ids
                    .iter()
                    .any(|l| matches!(l.as_str(), "SENT" | "DRAFT" | "SPAM" | "TRASH"))
                || parsed.from.iter().any(|sender| {
                    account
                        .aliases
                        .iter()
                        .any(|alias| sender.email.eq_ignore_ascii_case(alias))
                })
                || (recovered && !justified_recovery)
                || parsed.internal_date_ms > now_ms
                || parse_dsn_message(msg).is_some()
            {
                return None;
            }
            let intent = if matches!(evidence, ArrivalEvidence::MessagesAdded)
                && !recovered
                && !is_delivery_report(msg)
            {
                GmailArchiveEvent::Arrival {
                    received_at: DateTime::from_timestamp_millis(parsed.internal_date_ms)?,
                    unread: parsed.unread,
                }
            } else if parsed.unread {
                GmailArchiveEvent::NoticeOnly {
                    recovery: recovered,
                }
            } else {
                return None;
            };
            Some((
                NewNotificationEvent {
                    event_key: self.store.mail_notification_key(
                        ws,
                        acct,
                        &parsed.id,
                        recipient_subject,
                    ),
                    kind: "mail_new".into(),
                    workspace_scope: workspace_scope.clone(),
                    recipient_subject: recipient_subject.clone(),
                    source_account_id: self.store.mail_notification_account_id(&account.grant_id),
                    channel: None,
                    target_type: "mail_thread".into(),
                    target_payload: serde_json::json!({
                        "senderEmail": parsed.from.first().map(|sender| sender.email.trim())
                    }),
                    sender_label: parsed.from.first().map(|sender| {
                        (if sender.name.trim().is_empty() {
                            &sender.email
                        } else {
                            &sender.name
                        })
                        .chars()
                        .take(120)
                        .collect()
                    }),
                    title_label: Some(parsed.subject.chars().take(180).collect()),
                    preview_snippet: Some(parsed.snippet.chars().take(240).collect()),
                },
                intent,
            ))
        });
        let json_msg = serde_json::json!({
            "id": parsed.id,
            "thread_id": parsed.thread_id,
            "subject": parsed.subject,
            "snippet": parsed.snippet,
            "date": date_secs,
            "direction": direction,
            "unread": parsed.unread,
            "starred": parsed.starred,
            "rfc_message_id": parsed.rfc_message_id,
            "in_reply_to": parsed.in_reply_to,
            "references_header": parsed.references,
            "gmail_history_id": msg.history_id.map(|h| h.to_string()),
            "expected_lease_token": lease_token.map(|t| t.to_string()),
            "repair_observed_before": repair_observed_before.map(|t| t.to_rfc3339()),
            "gmail_internal_date_ms": parsed.internal_date_ms.to_string(),
            "label_ids": parsed.label_ids,
            "from": parsed.from.iter().map(|a| serde_json::json!({"name": a.name, "email": a.email})).collect::<Vec<_>>(),
            "to": parsed.to.iter().map(|a| serde_json::json!({"name": a.name, "email": a.email})).collect::<Vec<_>>(),
            "cc": parsed.cc.iter().map(|a| serde_json::json!({"name": a.name, "email": a.email})).collect::<Vec<_>>(),
            "bcc": parsed.bcc.iter().map(|a| serde_json::json!({"name": a.name, "email": a.email})).collect::<Vec<_>>(),
            "reply_to": parsed.reply_to.iter().map(|a| serde_json::json!({"name": a.name, "email": a.email})).collect::<Vec<_>>(),
            "body_html": parsed.body_html,
            "body_text": parsed.body_text,
            "attachments": parsed.attachments.iter().map(|a| serde_json::json!({
                "id": a.stable_part_ref,
                "filename": a.filename,
                "content_type": a.mime_type,
                "size": a.size,
                "is_inline": a.is_inline,
                "content_id": a.content_id,
                "content_disposition": a.content_disposition,
            })).collect::<Vec<_>>(),
        });

        let persisted = if let Some((event, intent)) = incoming {
            let (_, changed) = self
                .store
                .upsert_archived_message_and_stage_notice_with_change(
                    ws,
                    acct,
                    &json_msg,
                    repair_observed_before.unwrap_or_else(Utc::now),
                    event,
                    intent,
                )
                .await
                .map_err(|err| archive_write_error(err, "upsert_archived_message_and_notify"))?;
            changed
        } else {
            let (_, changed) = self
                .store
                .upsert_archived_message_with_change(
                    ws,
                    acct,
                    &json_msg,
                    repair_observed_before.unwrap_or_else(Utc::now),
                )
                .await
                .map_err(|err| archive_write_error(err, "upsert_archived_message"))?;
            changed
        };
        Ok(persisted)
    }

    async fn process_pubsub_batch(
        &self,
        saved: &SavedGmailSettings,
        override_origin: Option<&str>,
        lease_token: Uuid,
        jobs: Vec<ClaimedPubSubNotification>,
    ) {
        let Some(first) = jobs.first() else {
            return;
        };
        let ws = first.workspace_id;
        let acct = first.account_id;
        let generation = first.auth_generation;
        let target = jobs.iter().map(|j| j.history_id).max().unwrap_or(0);
        let attempts = jobs.iter().map(|j| j.attempts).max().unwrap_or(1);

        let finish = |status, covered, retry_at, error| async move {
            if let Err(err) = self
                .store
                .finish_pubsub_batch(lease_token, status, covered, retry_at, error)
                .await
            {
                tracing::warn!(error = %err, %acct, "Failed to finish Gmail Pub/Sub notification batch");
            }
        };
        let retry_db = Utc::now() + ChronoDuration::seconds(15);
        let accounts = match self.store.list_accounts().await {
            Ok(accounts) => accounts,
            Err(_) => {
                finish(
                    "pending",
                    None,
                    Some(retry_db),
                    Some("database_unavailable"),
                )
                .await;
                return;
            }
        };
        let Some(account) = accounts
            .into_iter()
            .find(|a| a.account_id == acct && a.auth_status == "active")
        else {
            finish(
                "ignored",
                None,
                None,
                Some("unknown_or_disconnected_mailbox"),
            )
            .await;
            return;
        };
        let current = match self.store.resolve_account_identity(&account.grant_id).await {
            Ok(identity) => identity,
            Err(_) => {
                finish(
                    "pending",
                    None,
                    Some(retry_db),
                    Some("database_unavailable"),
                )
                .await;
                return;
            }
        };
        if !current.is_some_and(|(cur_ws, cur_acct, _, auth, _, cur_generation)| {
            cur_ws == ws && cur_acct == acct && auth == "active" && cur_generation == generation
        }) {
            finish("ignored", None, None, Some("stale_mailbox_generation")).await;
            return;
        }

        // A prior push/fallback worker may already have applied every change.
        // Do not call Gmail again merely to acknowledge a duplicate target.
        if let Ok(Some(st)) = self.store.get_sync_state(ws, acct).await
            && st.baseline_history_id.is_none()
            && st.history_id.is_some_and(|id| id >= target)
        {
            finish("covered", st.history_id, None, None).await;
            return;
        }

        // Ingress already wrote the observed target atomically in the bound
        // mailbox. Never re-resolve an old queued push by address or rewrite it.
        let run = self.sync_account_outcome(saved, override_origin, &account);
        tokio::pin!(run);
        let outcome = loop {
            tokio::select! {
                outcome = &mut run => break outcome,
                _ = tokio::time::sleep(Duration::from_secs(30)) => {
                    // A slow bootstrap slice may exceed the notification's
                    // original two-minute claim. Keep that claim alive,
                    // independently of the mailbox's own fenced sync lease.
                    if !self.store.renew_pubsub_batch_lease(lease_token).await.unwrap_or(false) {
                        tracing::warn!(%acct, "Gmail Pub/Sub claim renewal unavailable; mailbox lease remains authoritative");
                    }
                }
            }
        };
        match outcome {
            Ok(SyncAttemptOutcome::Completed | SyncAttemptOutcome::SliceYielded) => {
                let after = self.store.resolve_account_identity(&account.grant_id).await;
                match after {
                    Ok(Some((cur_ws, cur_acct, _, auth, _, cur_gen)))
                        if cur_ws == ws
                            && cur_acct == acct
                            && auth == "active"
                            && cur_gen == generation =>
                    {
                        match self.store.get_sync_state(ws, acct).await {
                            Ok(Some(st)) => {
                                finish(
                                    "covered",
                                    st.history_id.filter(|_| st.baseline_history_id.is_none()),
                                    Some(Utc::now() + ChronoDuration::seconds(3)),
                                    Some("history_target_pending"),
                                )
                                .await
                            }
                            Ok(None) => {
                                finish("pending", None, Some(retry_db), Some("sync_state_missing"))
                                    .await
                            }
                            Err(_) => {
                                finish(
                                    "pending",
                                    None,
                                    Some(retry_db),
                                    Some("database_unavailable"),
                                )
                                .await
                            }
                        }
                    }
                    Ok(_) => finish("ignored", None, None, Some("stale_mailbox_generation")).await,
                    Err(_) => {
                        finish(
                            "pending",
                            None,
                            Some(retry_db),
                            Some("database_unavailable"),
                        )
                        .await
                    }
                }
            }
            Ok(SyncAttemptOutcome::Cooldown(until)) => {
                finish("pending", None, Some(until), Some("rate_limited_cooldown")).await
            }
            Ok(SyncAttemptOutcome::Busy) => {
                finish(
                    "pending",
                    None,
                    Some(Utc::now() + ChronoDuration::seconds(5)),
                    Some("sync_lease_busy"),
                )
                .await
            }
            Err(err) => {
                let jitter = i64::from(acct.as_bytes()[0] % 5);
                let secs = err
                    .retry_after
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or_else(|| {
                        (15_i64 * 2_i64.saturating_pow((attempts - 1).max(0) as u32)).min(900)
                            + jitter
                    });
                let retry_at = Some(Utc::now() + ChronoDuration::seconds(secs));
                tracing::warn!(%acct, code=err.code, kind=?err.kind, "Gmail Pub/Sub triggered sync failed");
                finish(
                    if err.is_auth_failure() {
                        "failed"
                    } else {
                        "retry"
                    },
                    None,
                    retry_at,
                    Some(err.code),
                )
                .await;
            }
        }
    }
}

pub async fn supervise_gmail_sync(
    engine: Arc<GmailSyncEngine>,
    mut settings_rx: watch::Receiver<Option<SavedGmailSettings>>,
    override_origin: Option<String>,
    mut stopping: watch::Receiver<bool>,
) {
    let mut last_fallback_poll = std::time::Instant::now() - FALLBACK_POLL_INTERVAL;
    let mut pending_fallback = VecDeque::new();
    let mut tasks = tokio::task::JoinSet::new();
    let mut active = HashSet::new();
    let mut active_tasks = HashMap::new();
    let mut settings_changed_while_active = HashSet::new();
    // Alternate ready sources so a continuous push queue cannot starve the
    // periodic catch-up backlog, nor a long bootstrap block new other mail.
    let mut prefer_push = true;
    let mut last_requested_poll = std::time::Instant::now() - PUBSUB_POLL_INTERVAL;
    loop {
        if *stopping.borrow() {
            tasks.shutdown().await;
            return;
        }
        let snapshot = settings_rx.borrow_and_update().clone();
        let Some(saved) = snapshot else {
            tasks.shutdown().await;
            active.clear();
            active_tasks.clear();
            settings_changed_while_active.clear();
            pending_fallback.clear();
            last_fallback_poll = std::time::Instant::now() - FALLBACK_POLL_INTERVAL;
            tokio::select! {
                _ = stopping.wait_for(|v| *v) => return,
                res = settings_rx.changed() => if res.is_err() { return; },
            }
            continue;
        };

        if last_fallback_poll.elapsed() >= FALLBACK_POLL_INTERVAL {
            match engine.store.list_accounts().await {
                Ok(accounts) => {
                    let queued: HashSet<_> = pending_fallback
                        .iter()
                        .map(|a: &StoredGmailAccount| a.account_id)
                        .collect();
                    pending_fallback.extend(accounts.into_iter().filter(|a| {
                        a.auth_status == "active"
                            && !queued.contains(&a.account_id)
                            && !active.contains(&a.account_id)
                    }));
                    last_fallback_poll = std::time::Instant::now();
                }
                Err(err) => {
                    tracing::warn!(error=%err,"Gmail sync fallback poll failed to list accounts");
                    last_fallback_poll = std::time::Instant::now() - FALLBACK_POLL_INTERVAL
                        + Duration::from_secs(15);
                }
            }
        }

        if saved.enabled
            && saved.sync_enabled
            && tasks.len() < FALLBACK_CONCURRENCY
            && last_requested_poll.elapsed() >= PUBSUB_POLL_INTERVAL
        {
            last_requested_poll = std::time::Instant::now();
            let mut excluded = active.iter().copied().collect::<Vec<_>>();
            excluded.extend(pending_fallback.iter().map(|a| a.account_id));
            match engine.store.list_due_sync_requests(&excluded).await {
                Ok(accounts) => pending_fallback.extend(accounts),
                Err(error) => tracing::warn!(%error, "Gmail durable sync request poll failed"),
            }
        }

        // Previously accepted durable jobs can be safely drained by History even
        // when push is now disabled; new authenticated pushes are discarded.
        let mut push_empty = !saved.enabled || !saved.sync_enabled;
        while tasks.len() < FALLBACK_CONCURRENCY && !*stopping.borrow() {
            let fallback_ready = !pending_fallback.is_empty();
            let try_push = !push_empty && (prefer_push || !fallback_ready);
            if try_push {
                let lease_token = Uuid::new_v4();
                let excluded = active.iter().copied().collect::<Vec<_>>();
                match engine
                    .store
                    .claim_pubsub_batch(lease_token, &excluded, PUBSUB_DRAIN_BATCH as i64)
                    .await
                {
                    Ok(jobs) if !jobs.is_empty() => {
                        let id = jobs[0].account_id;
                        active.insert(id);
                        let eng = engine.clone();
                        let cfg = saved.clone();
                        let origin = override_origin.clone();
                        let handle = tasks.spawn(async move {
                            eng.process_pubsub_batch(&cfg, origin.as_deref(), lease_token, jobs)
                                .await;
                            None
                        });
                        active_tasks.insert(handle.id(), id);
                        prefer_push = false;
                        continue;
                    }
                    Ok(_) => push_empty = true,
                    Err(err) => {
                        tracing::warn!(error=%err,"Gmail Pub/Sub notification claim failed");
                        push_empty = true;
                    }
                }
            }
            if let Some(account) = pending_fallback.pop_front() {
                if !active.insert(account.account_id) {
                    continue;
                }
                let id = account.account_id;
                let eng = engine.clone();
                let cfg = saved.clone();
                let origin = override_origin.clone();
                let handle = tasks.spawn(async move {
                    match eng
                        .sync_account_outcome(&cfg, origin.as_deref(), &account)
                        .await
                    {
                        Ok(SyncAttemptOutcome::SliceYielded) => Some(account),
                        Ok(_) => None,
                        Err(err) => {
                            tracing::warn!(%id,code=err.code,kind=?err.kind,"Gmail fallback sync failed for account");
                            None
                        }
                    }
                });
                active_tasks.insert(handle.id(), id);
                prefer_push = true;
                continue;
            }
            if push_empty {
                break;
            }
            prefer_push = true;
        }

        tokio::select! {
            biased;
            _ = async { let _ = stopping.wait_for(|v| *v).await; } => { tasks.shutdown().await; return; },
            res = settings_rx.changed() => {
                if res.is_err() { tasks.shutdown().await; return; }
                // OAuth completion/config updates should not wait five minutes.
                // Active accounts rerun after their current lease exits.
                last_fallback_poll = std::time::Instant::now() - FALLBACK_POLL_INTERVAL;
                pending_fallback.clear();
                settings_changed_while_active.extend(active.iter().copied());
            },
            completed = tasks.join_next_with_id(), if !tasks.is_empty() => {
                let (task_id, yielded) = match completed {
                    Some(Ok((id, yielded))) => (Some(id), yielded),
                    Some(Err(err)) => {
                        tracing::warn!(error=%err,"Gmail mailbox task terminated");
                        (Some(err.id()), None)
                    }
                    None => (None, None),
                };
                if let Some(id) = task_id.and_then(|id| active_tasks.remove(&id)) {
                    active.remove(&id);
                    if let Some(acct) = yielded
                        && !pending_fallback.iter().any(|a| a.account_id == acct.account_id)
                    {
                        pending_fallback.push_back(acct);
                    }
                    if settings_changed_while_active.remove(&id) {
                        last_fallback_poll = std::time::Instant::now() - FALLBACK_POLL_INTERVAL;
                    }
                }
            }
            _ = tokio::time::sleep(PUBSUB_POLL_INTERVAL) => {}
        }
    }
}

fn db_err(op: &str) -> GmailError {
    GmailError::new(
        GmailErrorKind::Unavailable,
        "database_unavailable",
        format!("Database error during {op}"),
    )
}

fn stale_lease_err() -> GmailError {
    GmailError::new(
        GmailErrorKind::Unavailable,
        "stale_sync_lease",
        "Gmail sync lease expired or superseded by newer worker",
    )
}

/// Provider identities are opaque: never strip or replace their characters and
/// thereby accidentally alias two different messages, parts, or labels.
fn valid_archive_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 1024 && !value.chars().any(char::is_control)
}

fn invalid_archive_content(message: &str) -> GmailError {
    GmailError::new(
        GmailErrorKind::InvalidResponse,
        "gmail_invalid_archive_content",
        message,
    )
}

// parse_dsn_message only returns actionable failures and delays. A positive
// delivery receipt must also stay out of routines, without changing notices.
fn is_delivery_report(msg: &MessageResource) -> bool {
    msg.payload.as_ref().is_some_and(|root| {
        std::iter::once(root).chain(&root.parts).any(|part| {
            part.mime_type.as_deref().is_some_and(|mime| {
                mime.eq_ignore_ascii_case("message/delivery-status")
                    || mime.eq_ignore_ascii_case("message/global-delivery-status")
            })
        }) || root.mime_type.as_deref().is_some_and(|mime| {
            mime.eq_ignore_ascii_case("multipart/report")
                && root.headers.iter().any(|header| {
                    header.name.eq_ignore_ascii_case("Content-Type")
                        && header
                            .value
                            .to_ascii_lowercase()
                            .contains("delivery-status")
                })
        })
    })
}

fn normalize_archive_message(
    msg: &MessageResource,
) -> Result<getrich_integrations::gmail::ParsedGmailMessage, GmailError> {
    let mut m = parse_gmail_message(msg);
    if m.body_parse_error || !m.external_body_parts.is_empty() {
        return Err(invalid_archive_content(
            "Gmail MIME body is malformed or incomplete",
        ));
    }
    if !valid_archive_id(&m.id)
        || !valid_archive_id(&m.thread_id)
        || m.label_ids.iter().any(|id| !valid_archive_id(id))
        || m.attachments
            .iter()
            .any(|a| !valid_archive_id(&a.stable_part_ref) || a.size < 0)
        || DateTime::from_timestamp_millis(m.internal_date_ms).is_none()
    {
        return Err(invalid_archive_content(
            "Invalid Gmail message identity, date, label or attachment metadata",
        ));
    }
    // PostgreSQL UTF-8 text and JSONB cannot represent U+0000. Preserve
    // surrounding human content with a visible replacement character.
    fn text(value: &mut String) {
        if value.contains('\0') {
            *value = value.replace('\0', "\u{fffd}");
        }
        if value
            .chars()
            .any(|c| ('\u{0080}'..='\u{009F}').contains(&c))
        {
            *value = value
                .chars()
                .filter(|&c| !('\u{0080}'..='\u{009F}').contains(&c))
                .collect();
        }
    }
    fn optional_text(value: &mut Option<String>) {
        if let Some(value) = value {
            text(value);
        }
    }
    fn identity_header(value: &mut Option<String>) {
        if value
            .as_ref()
            .is_some_and(|v| v.chars().any(char::is_control))
        {
            *value = None;
        }
    }
    text(&mut m.subject);
    text(&mut m.snippet);
    optional_text(&mut m.body_html);
    optional_text(&mut m.body_text);
    identity_header(&mut m.rfc_message_id);
    identity_header(&mut m.in_reply_to);
    identity_header(&mut m.references);
    for list in [
        &mut m.from,
        &mut m.to,
        &mut m.cc,
        &mut m.bcc,
        &mut m.reply_to,
    ] {
        // Never transform malformed mailbox addresses into different valid
        // addresses used by Reply or CRM association.
        list.retain(|a| !a.email.chars().any(char::is_control));
        for address in list {
            text(&mut address.name);
        }
    }
    for attachment in &mut m.attachments {
        text(&mut attachment.filename);
        if attachment.mime_type.chars().any(char::is_control) {
            attachment.mime_type = "application/octet-stream".into();
        }
        identity_header(&mut attachment.content_id);
        optional_text(&mut attachment.content_disposition);
    }
    Ok(m)
}

/// Only explicit input-bound text failures are quarantined. Connection,
/// permission, transaction/lease, constraint and unexpected SQL failures
/// remain system errors; never silently move a History checkpoint past them.
fn archive_write_error(err: getrich_db::pool::DbError, op: &str) -> GmailError {
    if let getrich_db::pool::DbError::Sqlx(sqlx::Error::Database(ref db)) = err
        && matches!(db.code().as_deref(), Some("22021" | "22P05"))
    {
        return invalid_archive_content("Gmail text could not be represented by the archive");
    }
    db_err(op)
}

#[cfg(test)]
mod history_page_tests {
    use super::*;

    #[test]
    fn generic_history_record_fetches_unclassified_changes_without_new_mail_intent() {
        let records:Vec<HistoryRecord>=serde_json::from_value(serde_json::json!([
            {"id":"101","messages":[{"id":"generic-only"},{"id":"generic-only"},{"id":"added"},{"id":"deleted"},{"id":"label"}],
             "messagesAdded":[{"message":{"id":"added"}}],
             "messagesDeleted":[{"message":{"id":"deleted"}}],
             "labelsAdded":[{"message":{"id":"label"},"labelIds":["UNREAD"]}]}
        ])).unwrap();
        let ops = plan_history_page(records).unwrap();
        assert_eq!(
            ops.len(),
            4,
            "generic-only ID must not silently disappear from the page"
        );
        assert!(matches!(
            ops.get("generic-only"),
            Some((101, HistoryOp::FullFetch { added: false }))
        ));
        assert!(matches!(
            ops.get("added"),
            Some((101, HistoryOp::FullFetch { added: true }))
        ));
        assert!(matches!(ops.get("deleted"), Some((101, HistoryOp::Delete))));
        assert!(matches!(
            ops.get("label"),
            Some((101, HistoryOp::LabelSnapshot))
        ));
    }
    #[test]
    fn duplicate_and_unordered_history_records_keep_specific_evidence_and_version() {
        let records:Vec<HistoryRecord>=serde_json::from_value(serde_json::json!([
            {"id":"103","messages":[{"id":"new"},{"id":"later-general"},{"id":"later-after-delete"},{"id":"same-delete"},{"id":"same-label"}]},
            {"id":"101","messagesAdded":[{"message":{"id":"new"}}],
             "labelsAdded":[{"message":{"id":"later-general"},"labelIds":["INBOX"]}],
             "messagesDeleted":[{"message":{"id":"later-after-delete"}}]},
            {"id":"103","labelsAdded":[{"message":{"id":"same-label"},"labelIds":["INBOX"]}],
             "messagesAdded":[{"message":{"id":"same-delete"}}]},
            {"id":"103","messagesDeleted":[{"message":{"id":"same-delete"}}]}
        ])).unwrap();
        let ops = plan_history_page(records).unwrap();
        assert_eq!(ops.len(), 5);
        assert!(matches!(
            ops.get("new"),
            Some((103, HistoryOp::FullFetch { added: true }))
        ));
        assert!(matches!(
            ops.get("later-general"),
            Some((103, HistoryOp::FullFetch { added: false }))
        ));
        // A later unclassified change after deletion is an unknown state,
        // not permission to fabricate a newer deletion history ID.
        assert!(matches!(
            ops.get("later-after-delete"),
            Some((103, HistoryOp::FullFetch { added: false }))
        ));
        assert!(matches!(
            ops.get("same-delete"),
            Some((103, HistoryOp::Delete))
        ));
        assert!(matches!(
            ops.get("same-label"),
            Some((103, HistoryOp::LabelSnapshot))
        ));
    }
}
