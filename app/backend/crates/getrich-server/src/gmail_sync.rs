use chrono::{DateTime, Duration as ChronoDuration, Utc};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use uuid::Uuid;

use getrich_db::gmail::{ClaimedPubSubNotification, PostgresGmailStore, StoredGmailAccount};
use getrich_db::notifications::NewNotificationEvent;
use getrich_integrations::gmail::types::{
    GmailError, GmailErrorKind, GmailSettings, MessageResource,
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
const FALLBACK_POLL_INTERVAL: Duration = Duration::from_secs(300);
const PUBSUB_POLL_INTERVAL: Duration = Duration::from_secs(2);
const WATCH_RENEW_BEFORE_SECS: i64 = 24 * 3600;
const SYNC_LEASE_SECS: i64 = 180;
const PUBSUB_DRAIN_BATCH: usize = 32;
const FALLBACK_CONCURRENCY: usize = 4;

#[derive(Clone, PartialEq, Eq)]
enum HistoryOp {
    FullFetch { added: bool },
    LabelSnapshot,
    Delete,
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
        let _guard = if let Some((lock, current)) = &self.watch_lifecycle {
            let guard = lock.lock().await;
            if current.borrow().as_ref() != Some(saved) {
                return Err(GmailError::new(
                    GmailErrorKind::Unavailable,
                    "stale_gmail_configuration",
                    "Gmail configuration changed",
                ));
            }
            Some(guard)
        } else {
            None
        };
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        let st = self
            .store
            .get_sync_state(ws, acct)
            .await
            .map_err(|_| db_err("get_watch_state"))?
            .ok_or_else(stale_lease_err)?;
        if st.sync_lease_token != Some(lease_token)
            || st.sync_lease_until.is_none_or(|until| until <= Utc::now())
        {
            return Err(stale_lease_err());
        }
        let desired = if saved.enabled
            && saved.sync_enabled
            && saved.pubsub_enabled
            && saved.pubsub_push_config_complete()
        {
            saved.full_topic_name()
        } else {
            None
        };
        let now = Utc::now();
        if let Some(topic) = desired {
            let needs_watch = st.watch_topic.as_deref() != Some(topic.as_str())
                || st.watch_client_id.as_deref() != Some(settings.client_id.as_str())
                || st.watch_last_error.is_some()
                || st
                    .watch_renewed_at
                    .is_none_or(|when| now - when >= ChronoDuration::days(1))
                || st.watch_expiration.is_none_or(|exp| {
                    exp - now <= ChronoDuration::seconds(WATCH_RENEW_BEFORE_SECS)
                });
            if !needs_watch {
                return Ok(());
            }
            // Persist attempt before the remote side effect: a lost response or
            // crash still leaves a stop/renew obligation. Preserve last proof.
            if !self
                .store
                .set_watch_error_cas(ws, acct, lease_token, "watch_renewing")
                .await
                .map_err(|_| db_err("mark_watch_attempt"))?
            {
                return Err(stale_lease_err());
            }
            let result = self
                .client
                .watch(settings, &account.grant_id, access_token, &topic)
                .await;
            let error = match result {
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
                    _ => "invalid_watch_response",
                },
                Err(err) => {
                    tracing::warn!(code=err.code, kind=?err.kind, "Gmail watch renewal failed; History polling continues");
                    err.code
                }
            };
            if !self
                .store
                .set_watch_error_cas(ws, acct, lease_token, error)
                .await
                .map_err(|_| db_err("mark_watch_error"))?
            {
                return Err(stale_lease_err());
            }
        } else if (st.watch_expiration.is_some() || st.watch_last_error.is_some())
            && st.watch_last_error.as_deref() != Some("watch_disabled")
        {
            // Locally disable immediately; no grant-wide remote stop whose
            // ambiguous timeout could cancel a subsequently rebound Watch.
            // Existing provider registration expires naturally, and signed
            // disabled notifications are acknowledged without enqueue.
            if !self
                .store
                .set_watch_error_cas(ws, acct, lease_token, "watch_disabled")
                .await
                .map_err(|_| db_err("mark_watch_disabled"))?
            {
                return Err(stale_lease_err());
            }
        }
        Ok(())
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
        let result = {
            let work = async {
                let latest = self
                    .store
                    .get_sync_state(ws, acct)
                    .await
                    .map_err(|_| db_err("get_sync_state"))?;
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

        let _ = self.store.release_sync_lease(ws, acct, lease_token).await;
        match result {
            Ok(true) => Ok(SyncAttemptOutcome::Completed),
            Ok(false) => Ok(SyncAttemptOutcome::SliceYielded),
            Err(err) => Err(err),
        }
    }

    async fn invalidate_scope(&self, settings: &GmailSettings, account: &StoredGmailAccount) {
        if let Some(ref infra) = self.infra {
            crate::state::invalidate_mail_scope_with_infra(
                infra,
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
        let result = match cursor {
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

        if matches!(result, Ok(true)) {
            self.repair_bad_messages(ws, acct, lease_token, account, &settings, access_token)
                .await;
            self.store
                .finish_repair_status_cas(ws, acct, lease_token)
                .await
                .map_err(|_| db_err("finish_repair_status_cas"))?;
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
                .save_scan_baseline_cas(ws, acct, lease_token, Some(hid), true)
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
                        .save_scan_baseline_cas(ws, acct, lease_token, None, false)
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
            if !self
                .store
                .record_scan_seen(ws, acct, lease_token, scan_gen, &page_ids)
                .await
                .map_err(|_| db_err("record_scan_seen"))?
            {
                return Err(stale_lease_err());
            }

            let mut page_persisted = false;
            let page_result: Result<(), GmailError> = async {
                for (idx, mref) in list.messages.into_iter().enumerate() {
                    if idx > 0
                        && idx % 10 == 0
                        && !self
                            .store
                            .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
                            .await
                            .map_err(|_| db_err("renew_sync_lease"))?
                    {
                        return Err(stale_lease_err());
                    }
                    self.fetch_and_store_message_with_lease(
                        ws,
                        acct,
                        lease_token,
                        account,
                        settings,
                        access_token,
                        &mref.id,
                        false,
                    )
                    .await?;
                    page_persisted = true;
                }
                Ok(())
            }
            .await;
            if page_persisted {
                self.invalidate_scope(settings, account).await;
            }
            page_result?;

            page_token = list.next_page_token.filter(|s| !s.is_empty());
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

        self.reconcile_scan_absence(lease, scan_gen, account, settings, access_token)
            .await?;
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
                    .save_scan_baseline_cas(ws, acct, lease_token, None, false)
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
    ) -> Result<(), GmailError> {
        let SyncLeaseTarget {
            ws,
            acct,
            lease_token,
        } = lease;
        let mut after_id = None;
        loop {
            if !self
                .store
                .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
                .await
                .map_err(|_| db_err("renew_sync_lease"))?
            {
                return Err(stale_lease_err());
            }
            let candidates = self
                .store
                .list_scan_unseen(ws, acct, lease_token, scan_gen, after_id.as_deref())
                .await
                .map_err(|_| db_err("list_scan_unseen"))?;
            if candidates.is_empty() {
                return Ok(());
            }
            for (idx, id) in candidates.iter().enumerate() {
                if idx > 0
                    && idx % 10 == 0
                    && !self
                        .store
                        .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
                        .await
                        .map_err(|_| db_err("renew_sync_lease"))?
                {
                    return Err(stale_lease_err());
                }
                let request_started = Utc::now();
                match self
                    .client
                    .get_message(
                        settings,
                        &account.grant_id,
                        access_token,
                        id,
                        "full",
                        RequestPriority::BackgroundSync,
                    )
                    .await
                {
                    Ok(mut msg) => {
                        self.client
                            .hydrate_external_body(
                                settings,
                                &account.grant_id,
                                access_token,
                                &mut msg,
                                RequestPriority::BackgroundSync,
                            )
                            .await?;
                        self.process_dsn_if_present(account, settings, &msg).await?;
                        self.persist_message_resource_with_lease(
                            ws,
                            acct,
                            Some(lease_token),
                            &account.email,
                            &msg,
                            Some(request_started),
                            None,
                        )
                        .await?;
                        self.invalidate_scope(settings, account).await;
                    }
                    Err(err) if err.kind == GmailErrorKind::NotFound => {
                        if !self
                            .store
                            .confirm_scan_absence(ws, acct, lease_token, scan_gen, id)
                            .await
                            .map_err(|_| db_err("confirm_scan_absence"))?
                        {
                            return Err(stale_lease_err());
                        }
                        self.invalidate_scope(settings, account).await;
                    }
                    // No deletion or completed checkpoint on an inconclusive detail request.
                    Err(err) => return Err(err),
                }
                after_id = Some(id.clone());
            }
        }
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

            let mut page_ops: HashMap<String, (u64, HistoryOp)> = HashMap::new();
            for rec in page.history {
                let event_id = rec.id.ok_or_else(|| {
                    GmailError::new(
                        GmailErrorKind::InvalidResponse,
                        "gmail_missing_history_record_id",
                        "Gmail history record did not include its history ID",
                    )
                })?;
                for added in rec.messages_added {
                    let id = added.message.id;
                    if page_ops.get(&id).is_none_or(|(prev, _)| event_id >= *prev) {
                        page_ops.insert(id, (event_id, HistoryOp::FullFetch { added: true }));
                    }
                }
                // A page can combine events older and newer than an already
                // archived snapshot. Replaying a merged label delta would
                // overwrite unrelated newer labels (including local actions).
                // Coalesce by ID, but fetch the authoritative current resource.
                for id in rec
                    .labels_added
                    .into_iter()
                    .map(|change| change.message.id)
                    .chain(
                        rec.labels_removed
                            .into_iter()
                            .map(|change| change.message.id),
                    )
                {
                    if page_ops.get(&id).is_none_or(|(prev, _)| event_id >= *prev) {
                        let op = match page_ops.get(&id) {
                            Some((_, HistoryOp::FullFetch { added })) => {
                                HistoryOp::FullFetch { added: *added }
                            }
                            Some((_, HistoryOp::Delete)) => HistoryOp::FullFetch { added: false },
                            _ => HistoryOp::LabelSnapshot,
                        };
                        page_ops.insert(id, (event_id, op));
                    }
                }
                for del in rec.messages_deleted {
                    let id = del.message.id;
                    if page_ops.get(&id).is_none_or(|(prev, _)| event_id >= *prev) {
                        page_ops.insert(id, (event_id, HistoryOp::Delete));
                    }
                }
            }

            let mut may_notify = false;
            let mut page_mutated = false;
            let page_result: Result<(), GmailError> = async {
                for (idx, (msg_id, (event_id, op))) in page_ops.into_iter().enumerate() {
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
                            let notify = added;
                            may_notify |= notify;
                            self.fetch_and_store_message_with_lease(
                                ws,
                                acct,
                                lease_token,
                                account,
                                settings,
                                access_token,
                                &msg_id,
                                notify,
                            )
                            .await?;
                            page_mutated = true;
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
                            self.store
                                .mark_archived_message_deleted_with_lease(
                                    ws,
                                    acct,
                                    &msg_id,
                                    history_request_started,
                                    lease_token,
                                    event_id,
                                )
                                .await
                                .map_err(|_| db_err("mark_archived_message_deleted"))?;
                            page_mutated = true;
                        }
                    }
                }

                Ok(())
            }
            .await;
            if page_mutated {
                self.invalidate_scope(settings, account).await;
            }

            if may_notify && self.notice_context.is_some() {
                self.store.notify_mail_event_batch().await;
            }
            page_result?;
            match page.next_page_token {
                Some(tok) if !tok.is_empty() => {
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
                    if bootstrap_gen.is_some() {
                        // Retain absolute baseline and resume exactly this
                        // History page on next slice; leave room for backfill.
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
        if self
            .store
            .has_active_archived_message(ws, acct, message_id)
            .await
            .map_err(|_| db_err("has_active_archived_message"))?
        {
            let started = Utc::now();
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
                        && labels.iter().all(|l| !l.is_empty() && l.len() <= 1024)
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
            false,
        )
        .await?;
        Ok(true)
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
        notify_on_persist: bool,
    ) -> Result<(), GmailError> {
        let request_started = Utc::now();
        let fetched: Result<MessageResource, GmailError> = async {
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
        }
        .await;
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
                    )
                    .await
                    .map_err(|_| db_err("record_bad_message"))?
                {
                    return Err(stale_lease_err());
                }
                return Ok(());
            }
        };

        // DSN evidence must be durable before the message can mark a scan
        // member seen / resolve a repair record / advance the history cursor.
        self.process_dsn_if_present(account, settings, &msg).await?;
        self.persist_message_resource_with_lease(
            ws,
            acct,
            Some(lease_token),
            &account.email,
            &msg,
            Some(request_started),
            notify_on_persist.then_some(account),
        )
        .await?;
        Ok(())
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

    async fn repair_bad_messages(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease_token: Uuid,
        account: &StoredGmailAccount,
        settings: &GmailSettings,
        access_token: &str,
    ) {
        let Ok(bad_ids) = self.store.list_unresolved_bad_messages(ws, acct, 10).await else {
            return;
        };
        let mut may_notify = false;
        let mut repaired_any = false;
        for (mid, notify_on_persist) in bad_ids {
            may_notify |= notify_on_persist;
            if !self
                .store
                .renew_sync_lease(ws, acct, lease_token, SYNC_LEASE_SECS)
                .await
                .unwrap_or(false)
            {
                return;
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
                    notify_on_persist,
                )
                .await
            {
                Ok(()) => {
                    repaired_any = true;
                }
                Err(err)
                    if err.is_auth_failure()
                        || matches!(
                            err.kind,
                            GmailErrorKind::RateLimited | GmailErrorKind::QuotaExceeded
                        ) =>
                {
                    break;
                }
                Err(_) => {}
            }
        }
        if repaired_any {
            self.invalidate_scope(settings, account).await;
        }
        if may_notify && self.notice_context.is_some() {
            self.store.notify_mail_event_batch().await;
        }
    }

    pub async fn persist_message_resource(
        &self,
        ws: Uuid,
        acct: Uuid,
        account_email: &str,
        msg: &MessageResource,
    ) -> Result<(), GmailError> {
        self.persist_message_resource_with_lease(ws, acct, None, account_email, msg, None, None)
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
        notify_account: Option<&StoredGmailAccount>,
    ) -> Result<(), GmailError> {
        let parsed = parse_gmail_message(msg);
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
        let notice = notify_account.and_then(|account| {
            let (workspace_scope, recipient_subject) = self.notice_context.as_ref()?;
            // Preserve the existing 30-minute delivery horizon: no historical
            // bootstrap/backfill or own sent copies, spam, trash, drafts or DSNs.
            let now_ms = Utc::now().timestamp_millis();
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
                || parsed.internal_date_ms < now_ms - 30 * 60 * 1000
                || parsed.internal_date_ms > now_ms
                || parse_dsn_message(msg).is_some()
            {
                return None;
            }
            Some(NewNotificationEvent {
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
                target_payload: serde_json::json!({}),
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
            })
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
                "id": a.attachment_id,
                "filename": a.filename,
                "content_type": a.mime_type,
                "size": a.size,
                "is_inline": a.is_inline,
                "content_id": a.content_id,
                "content_disposition": a.content_disposition,
            })).collect::<Vec<_>>(),
        });

        if let Some(event) = notice {
            self.store
                .upsert_archived_message_and_notify(
                    ws,
                    acct,
                    &json_msg,
                    repair_observed_before.unwrap_or_else(Utc::now),
                    event,
                )
                .await
                .map_err(|_| db_err("upsert_archived_message_and_notify"))?;
        } else {
            self.store
                .upsert_archived_message(
                    ws,
                    acct,
                    &json_msg,
                    repair_observed_before.unwrap_or_else(Utc::now),
                )
                .await
                .map_err(|_| db_err("upsert_archived_message"))?;
        }
        Ok(())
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

    pub async fn process_one_pubsub_notification(
        &self,
        saved: &SavedGmailSettings,
        override_origin: Option<&str>,
    ) -> bool {
        let lease = Uuid::new_v4();
        match self
            .store
            .claim_pubsub_batch(lease, &[], PUBSUB_DRAIN_BATCH as i64)
            .await
        {
            Ok(jobs) if !jobs.is_empty() => {
                self.process_pubsub_batch(saved, override_origin, lease, jobs)
                    .await;
                true
            }
            Ok(_) => false,
            Err(err) => {
                tracing::warn!(error=%err, "Gmail Pub/Sub notification claim failed");
                false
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
