#[cfg(all(debug_assertions, target_os = "macos"))]
use getrich_desktop_core::InMemoryCredentialStore as PlatformCredentialStore;
#[cfg(not(all(debug_assertions, target_os = "macos")))]
use getrich_desktop_core::KeyringCredentialStore as PlatformCredentialStore;
use getrich_desktop_core::network::VaultIconSession;
use getrich_desktop_core::storage::MailSyncProgress;
use getrich_desktop_core::sync::{decode_mail_account_ids, decode_mail_sync_page};
use getrich_desktop_core::{
    AccountHistoryEntry, CapabilityCheckResult, DesktopAuthManager, DesktopHttpClient,
    DesktopHttpRequest, DesktopHttpResponse, DesktopNotificationDecision,
    DesktopNotificationDeduper, DesktopPaths, DesktopSettings, DesktopSettingsStore, LocalDatabase,
    LocalSearchHit, LocalSearchItem, MailSyncCheckpoint, MailSyncStats, ServerHistoryEntry,
    StorageStats, SyncController, SyncHistoryRange, SyncMode, SyncStatusSnapshot, WindowState,
    account_scope_hash, normalize_server_url, rebuild_database_if_corrupt, search_local,
    upsert_search_item, upsert_search_items_batch,
};
use getrich_desktop_updates::{UpdateChannel, UpdateCoordinator, UpdateInfo, UpdateStatusSnapshot};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WindowEvent};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
#[cfg(not(windows))]
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;
use tracing_subscriber::EnvFilter;
use url::Url;

pub struct DesktopRuntime {
    paths: DesktopPaths,
    settings_store: DesktopSettingsStore,
    auth: DesktopAuthManager<PlatformCredentialStore>,
    http: DesktopHttpClient,
    db: Mutex<Option<(String, LocalDatabase)>>,
    sync: Mutex<SyncController>,
    // Ordinary job starts retire writers, but must not retire notifications
    // waiting for the same login, cache and sync configuration.
    sync_trigger_epoch: AtomicU64,
    sync_generation: AtomicU64,
    active_sync_job: Mutex<Option<u64>>,
    pending_sync_account: Mutex<Option<Option<String>>>,
    sync_commit: Mutex<MailSyncProgress>,
    updates: Mutex<UpdateCoordinator>,
    deduper: Mutex<DesktopNotificationDeduper>,
    notification_wait: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    vault_icons: Mutex<Option<VaultIconBatch>>,
    settings: Mutex<DesktopSettings>,
    cache_eviction_lock: tokio::sync::RwLock<()>,
    storage_scan_lock: tokio::sync::Mutex<()>,
    database_backup_lock: tokio::sync::Mutex<()>,
    clear_cache_lock: tokio::sync::Mutex<()>,
    active_eviction_scopes: Mutex<HashSet<String>>,
    last_eviction_check_epoch: AtomicI64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBootstrapState {
    pub client_version: String,
    pub install_root: String,
    pub data_root: String,
    pub data_dir: String,
    pub default_server: Option<String>,
    pub active_server: Option<String>,
    pub active_account: Option<(String, String)>,
    pub servers: Vec<ServerHistoryEntry>,
    pub accounts: Vec<AccountHistoryEntry>,
    pub settings: DesktopSettings,
    pub update_status: UpdateStatusSnapshot,
    pub sync_status: SyncStatusSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAboutInfo {
    pub version: String,
    pub os: String,
    pub arch: String,
    pub schema_version: i64,
    pub api_version: String,
    pub repository_url: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationPayload {
    pub event_id: String,
    pub title: String,
    pub body: String,
    pub path: Option<String>,
    #[serde(default)]
    pub sound: bool,
    #[serde(default)]
    pub test: bool,
}

impl DesktopRuntime {
    fn init() -> Result<Self, String> {
        let paths = DesktopPaths::from_executable_or_dev_override().map_err(|e| e.to_string())?;
        Self::from_paths(paths)
    }

    fn from_paths(paths: DesktopPaths) -> Result<Self, String> {
        paths.ensure_initialized().map_err(|e| e.to_string())?;
        tracing::info!(
            install_root = %paths.install_root().display(),
            data_root = %paths.data_root().display(),
            data_dir = %paths.data_dir().display(),
            "Initialized GetRich desktop runtime"
        );
        let settings_store = DesktopSettingsStore::new(&paths);
        let settings = settings_store.load_settings();
        #[allow(clippy::default_constructed_unit_structs)]
        let auth = DesktopAuthManager::new(&paths, PlatformCredentialStore::default());
        let http = DesktopHttpClient::new().map_err(|e| e.to_string())?;
        let sync = SyncController::new(settings.sync_mode, settings.sync_history_range);
        let updates = UpdateCoordinator::new(env!("CARGO_PKG_VERSION"), UpdateChannel::Stable);

        Ok(Self {
            paths,
            settings_store,
            auth,
            http,
            db: Mutex::new(None),
            sync: Mutex::new(sync),
            sync_trigger_epoch: AtomicU64::new(1),
            sync_generation: AtomicU64::new(1),
            active_sync_job: Mutex::new(None),
            pending_sync_account: Mutex::new(None),
            sync_commit: Mutex::default(),
            updates: Mutex::new(updates),
            deduper: Mutex::new(DesktopNotificationDeduper::new(512)),
            notification_wait: Mutex::new(None),
            vault_icons: Mutex::new(None),
            settings: Mutex::new(settings),
            cache_eviction_lock: tokio::sync::RwLock::new(()),
            storage_scan_lock: tokio::sync::Mutex::new(()),
            database_backup_lock: tokio::sync::Mutex::new(()),
            clear_cache_lock: tokio::sync::Mutex::new(()),
            active_eviction_scopes: Mutex::new(HashSet::new()),
            last_eviction_check_epoch: AtomicI64::new(0),
        })
    }

    fn ensure_scope_db(&self, scope: &str) -> Result<(), String> {
        let mut progress = self.sync_commit.lock().unwrap();
        let mut guard = self.db.lock().unwrap();
        if let Some((current_scope, _)) = guard.as_ref()
            && current_scope == scope
        {
            return Ok(());
        }
        self.paths
            .ensure_account_initialized(scope)
            .map_err(|e| e.to_string())?;
        let db_path = self.paths.account_db_path(scope);
        let (db, _rebuilt) = rebuild_database_if_corrupt(&db_path).map_err(|e| e.to_string())?;
        // A fresh scope must not inherit another server/account's phase,
        // selected mailbox, or previous successful sync timestamp.
        let settings = self.settings.lock().unwrap().clone();
        let mut scoped_sync = SyncController::new(settings.sync_mode, settings.sync_history_range);
        *progress = MailSyncProgress::default();
        if let Ok(stats) = db.read_mail_sync_stats(None) {
            scoped_sync.apply_persisted_stats(
                stats.synced_threads,
                stats.synced_bodies,
                stats.coverage_from,
                stats.coverage_to,
                stats.last_synced_at,
            );
        } else {
            // Retry a failed startup read even if the next delta is empty.
            progress.begin(None, true);
        }
        // Retire an old writer before switching its destination database.
        self.cancel_mail_sync_locked();
        *self.sync.lock().unwrap() = scoped_sync;
        *guard = Some((scope.to_owned(), db));
        self.last_eviction_check_epoch.store(0, Ordering::Relaxed);
        Ok(())
    }

    fn ensure_account_db(&self, server_origin: &str, email: &str) -> Result<String, String> {
        let scope = account_scope_hash(server_origin, email);
        self.ensure_scope_db(&scope)?;
        Ok(scope)
    }

    fn active_scope(&self) -> Option<String> {
        self.db.lock().unwrap().as_ref().map(|(s, _)| s.clone())
    }

    fn cancel_mail_sync_locked(&self) {
        self.sync_trigger_epoch.fetch_add(1, Ordering::SeqCst);
        self.sync_generation.fetch_add(1, Ordering::SeqCst);
        *self.active_sync_job.lock().unwrap() = None;
        *self.pending_sync_account.lock().unwrap() = None;
    }

    fn mail_sync_current(&self, generation: u64, scope: &str) -> bool {
        self.sync_generation.load(Ordering::SeqCst) == generation
            && self.active_scope().as_deref() == Some(scope)
    }

    fn mail_sync_context(&self) -> Option<MailSyncContext> {
        // Read the epoch first: a clear or logout during capture invalidates
        // this ticket even if the next login opens the exact same scope.
        let epoch = self.sync_trigger_epoch.load(Ordering::SeqCst);
        let scope = self.active_scope()?;
        let settings = self.settings.lock().unwrap();
        Some(MailSyncContext {
            epoch,
            scope,
            mode: settings.sync_mode,
            history_range: settings.sync_history_range,
        })
    }

    fn finish_mail_sync_locked(&self, generation: u64) -> Option<Option<String>> {
        let mut active = self.active_sync_job.lock().unwrap();
        if *active != Some(generation) {
            return None;
        }
        *active = None;
        self.pending_sync_account.lock().unwrap().take()
    }

    fn publish_mail_stats(&self, stats: MailSyncStats) {
        self.sync.lock().unwrap().apply_persisted_stats(
            stats.synced_threads,
            stats.synced_bodies,
            stats.coverage_from,
            stats.coverage_to,
            stats.last_synced_at,
        );
    }

    async fn with_scoped_db<T, F>(&self, op: F) -> Result<Option<T>, String>
    where
        T: Send + 'static,
        F: FnOnce(&mut LocalDatabase) -> Result<T, String> + Send + 'static,
    {
        let Some(scope) = self.active_scope() else {
            return Ok(None);
        };
        let db_path = self.paths.account_db_path(&scope);
        tokio::task::spawn_blocking(move || {
            let mut db = LocalDatabase::open(&db_path).map_err(|e| e.to_string())?;
            op(&mut db).map(Some)
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

// None denotes no queued work; Some(None) denotes every mailbox. A second
// different target widens one follow-up instead of losing either request.
fn merge_pending_mail_sync(
    pending: Option<Option<String>>,
    account: Option<String>,
) -> Option<Option<String>> {
    Some(match pending {
        None => account,
        Some(old) if old == account => old,
        Some(_) => None,
    })
}

#[cfg(test)]
#[test]
fn pending_mail_sync_coalesces_and_never_loses_a_mailbox() {
    let a = Some("a".to_owned());
    let b = Some("b".to_owned());
    assert_eq!(merge_pending_mail_sync(None, a.clone()), Some(a.clone()));
    assert_eq!(
        merge_pending_mail_sync(Some(a.clone()), a.clone()),
        Some(a.clone())
    );
    assert_eq!(
        merge_pending_mail_sync(Some(a.clone()), b.clone()),
        Some(None)
    );
    assert_eq!(merge_pending_mail_sync(Some(None), b), Some(None));
    assert_eq!(merge_pending_mail_sync(Some(a), None), Some(None));
}

#[cfg(test)]
mod mail_sync_scheduling {
    use super::*;

    fn with_runtime(test: impl FnOnce(&DesktopRuntime)) {
        struct TempRoot(std::path::PathBuf);
        impl Drop for TempRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root =
            TempRoot(std::env::temp_dir().join(format!("getrich-mail-{}", uuid::Uuid::new_v4())));
        let paths = DesktopPaths::from_roots(root.0.join("install"), root.0.join("data"));
        let runtime = DesktopRuntime::from_paths(paths).unwrap();
        let server = "https://mail.example.test";
        let email = "fixture@example.test";
        let scope = runtime.ensure_account_db(server, email).unwrap();
        runtime
            .auth
            .record_account(server, email, &scope, false)
            .unwrap();
        test(&runtime);
    }

    fn finish(runtime: &DesktopRuntime, job: &MailSyncJob) -> Option<Option<String>> {
        let _commit = runtime.sync_commit.lock().unwrap();
        assert!(runtime.mail_sync_current(job.generation, &job.context.scope));
        runtime.finish_mail_sync_locked(job.generation)
    }

    #[test]
    fn concurrent_mailbox_triggers_queue_the_second_request() {
        with_runtime(|runtime| {
            // Both IPC calls capture their context before either blocking task starts.
            let context = runtime.mail_sync_context().unwrap();
            let a =
                reserve_mail_sync_job(runtime, Some("a".into()), false, Some(&context)).unwrap();
            assert!(
                reserve_mail_sync_job(runtime, Some("b".into()), false, Some(&context)).is_none()
            );
            let target = finish(runtime, &a).unwrap();
            let b = reserve_mail_sync_job(runtime, target, false, Some(&a.context)).unwrap();
            assert_eq!(b.mail_account_id.as_deref(), Some("b"));
            assert!(finish(runtime, &b).is_none());
        });
    }

    #[test]
    fn follow_up_is_preserved_when_a_new_job_starts_in_the_handoff_gap() {
        with_runtime(|runtime| {
            let a = reserve_mail_sync_job(runtime, Some("a".into()), false, None).unwrap();
            assert!(reserve_mail_sync_job(runtime, Some("b".into()), false, None).is_none());
            let target = finish(runtime, &a).unwrap();
            let c = reserve_mail_sync_job(runtime, Some("c".into()), false, None).unwrap();
            assert!(!runtime.mail_sync_current(a.generation, &a.context.scope));
            assert!(reserve_mail_sync_job(runtime, target, false, Some(&a.context)).is_none());
            assert_eq!(finish(runtime, &c), Some(Some("b".into())));
        });
    }

    #[test]
    fn cancelled_and_replaced_jobs_reject_stale_triggers_for_the_same_scope() {
        with_runtime(|runtime| {
            let a = reserve_mail_sync_job(runtime, Some("a".into()), false, None).unwrap();
            assert!(reserve_mail_sync_job(runtime, Some("b".into()), false, None).is_none());
            let target = finish(runtime, &a).unwrap();
            {
                let _commit = runtime.sync_commit.lock().unwrap();
                // Successful cache clear, logout and a scope switch all retire this context.
                runtime.cancel_mail_sync_locked();
            }
            assert!(reserve_mail_sync_job(runtime, target, false, Some(&a.context)).is_none());
            assert!(runtime.active_sync_job.lock().unwrap().is_none());
            let next = reserve_mail_sync_job(runtime, Some("c".into()), false, None).unwrap();
            let forced = reserve_mail_sync_job(runtime, Some("c".into()), true, None).unwrap();
            assert!(!runtime.mail_sync_current(next.generation, &next.context.scope));
            {
                let _commit = runtime.sync_commit.lock().unwrap();
                assert!(runtime.finish_mail_sync_locked(next.generation).is_none());
                assert_eq!(
                    *runtime.active_sync_job.lock().unwrap(),
                    Some(forced.generation)
                );
            }
            assert!(
                reserve_mail_sync_job(runtime, Some("d".into()), false, Some(&next.context))
                    .is_none()
            );
            assert_eq!(finish(runtime, &forced), None);
        });
    }

    #[test]
    fn switching_away_and_back_retires_the_previous_login_context() {
        with_runtime(|runtime| {
            let initial = runtime.mail_sync_context().unwrap();
            let (server, email) = runtime.auth.active_account().unwrap();
            runtime
                .ensure_account_db(&server, "second@example.test")
                .unwrap();
            // The new DB is open but account metadata still belongs to the prior login.
            assert!(reserve_mail_sync_job(runtime, None, false, None).is_none());
            runtime.ensure_account_db(&server, &email).unwrap();
            assert!(reserve_mail_sync_job(runtime, None, false, Some(&initial)).is_none());
            let current = runtime.mail_sync_context().unwrap();
            assert!(reserve_mail_sync_job(runtime, None, false, Some(&current)).is_some());
        });
    }

    #[test]
    fn vault_icon_tickets_reject_a_different_account_or_login() {
        with_runtime(|runtime| {
            let (server, email) = runtime.auth.active_account().unwrap();
            assert!(runtime.begin_icons(&server).is_err());
            runtime
                .http
                .restore_session_cookie(&server, "getrich_session_fixture=first");
            let first = runtime.begin_icons(&server).unwrap();
            runtime
                .auth
                .record_account(&server, "other@example.test", "other", false)
                .unwrap();
            assert!(
                runtime.claim_icons(&first, &server).is_err(),
                "ticket survived account change"
            );
            runtime
                .auth
                .record_account(&server, &email, "fixture", false)
                .unwrap();
            assert!(runtime.claim_icons(&first, &server).is_err());
            let second = runtime.begin_icons(&server).unwrap();
            runtime
                .http
                .restore_session_cookie(&server, "getrich_session_fixture=second");
            assert!(
                runtime.claim_icons(&second, &server).is_err(),
                "ticket survived login change"
            );
            let third = runtime.begin_icons(&server).unwrap();
            assert!(
                runtime
                    .claim_icons(&third, "https://other.example.test")
                    .is_err()
            );
            let fourth = runtime.begin_icons(&server).unwrap();
            runtime.http.clear_session_cookies();
            assert!(runtime.claim_icons(&fourth, &server).is_err());
        });
    }

    #[test]
    fn vault_icon_cancellation_is_scoped_to_the_current_batch() {
        with_runtime(|runtime| {
            let (server, _) = runtime.auth.active_account().unwrap();
            runtime
                .http
                .restore_session_cookie(&server, "getrich_session_fixture=first");
            let first = runtime.begin_icons(&server).unwrap();
            let (_, old) = runtime.claim_icons(&first, &server).unwrap();
            let second = runtime.begin_icons(&server).unwrap();
            assert!(old.has_changed().is_err());
            runtime.cancel_icons(&first);
            let (_, active) = runtime.claim_icons(&second, &server).unwrap();
            assert!(runtime.claim_icons(&second, &server).is_err());
            assert_eq!(active.has_changed().ok(), Some(false));
            runtime.cancel_icons(&second);
            assert!(active.has_changed().is_err());
            assert!(runtime.claim_icons(&second, &server).is_err());
            let third = runtime.begin_icons(&server).unwrap();
            runtime.cancel_icons(&third);
            assert!(runtime.claim_icons(&third, &server).is_err());
        });
    }

    #[test]
    fn replacing_the_window_receiver_cancels_only_the_old_wait() {
        use tokio::sync::oneshot::error::TryRecvError;
        with_runtime(|runtime| {
            let mut first = replace_notification_wait(runtime);
            let mut second = replace_notification_wait(runtime);
            assert_eq!(first.try_recv(), Err(TryRecvError::Closed));
            assert_eq!(second.try_recv(), Err(TryRecvError::Empty));
        });
    }

    #[test]
    fn queued_notifications_respect_current_account_mode_and_history() {
        with_runtime(|runtime| {
            let initial = runtime.mail_sync_context().unwrap();
            runtime.settings.lock().unwrap().sync_history_range = SyncHistoryRange::All;
            assert!(reserve_mail_sync_job(runtime, None, false, Some(&initial)).is_none());
            let wide = reserve_mail_sync_job(runtime, None, false, None).unwrap();
            runtime.settings.lock().unwrap().sync_mode = SyncMode::OnDemand;
            assert!(reserve_mail_sync_job(runtime, None, true, None).is_none());
            assert!(!runtime.mail_sync_current(wide.generation, &wide.context.scope));
            assert!(reserve_mail_sync_job(runtime, None, false, None).is_none());
            runtime.settings.lock().unwrap().sync_mode = SyncMode::Smart;
            assert!(reserve_mail_sync_job(runtime, None, false, Some(&wide.context)).is_none());
            let latest = runtime.mail_sync_context().unwrap();
            runtime
                .auth
                .record_server("https://other.example.test", None)
                .unwrap();
            assert!(reserve_mail_sync_job(runtime, None, false, Some(&latest)).is_none());
            assert!(runtime.active_sync_job.lock().unwrap().is_none());
        });
    }
}

fn spawn_background_cache_eviction(runtime: Arc<DesktopRuntime>, force: bool) {
    tauri::async_runtime::spawn(async move {
        let Some(scope) = runtime.active_scope() else {
            return;
        };
        // A scope owns its retry loop, not the data-path lock. A new login can
        // schedule its own eviction while an old scope is waiting to retry.
        if !runtime
            .active_eviction_scopes
            .lock()
            .unwrap()
            .insert(scope.clone())
        {
            return;
        }
        struct EvictionJob {
            runtime: Arc<DesktopRuntime>,
            scope: String,
        }
        impl Drop for EvictionJob {
            fn drop(&mut self) {
                self.runtime
                    .active_eviction_scopes
                    .lock()
                    .unwrap()
                    .remove(&self.scope);
            }
        }
        let _job = EvictionJob {
            runtime: runtime.clone(),
            scope: scope.clone(),
        };
        // The SQLite per-scope timestamp is the sole next-due authority.
        let retry_delays = [5_u64, 15, 45];
        for attempt in 0..=retry_delays.len() {
            if runtime.active_scope().as_deref() != Some(scope.as_str()) {
                return;
            }
            let cache_guard = runtime.cache_eviction_lock.write().await;
            if runtime.active_scope().as_deref() != Some(scope.as_str()) {
                return;
            }
            let limit_mb = runtime.settings.lock().unwrap().attachment_cache_limit_mb;
            let limit_bytes = u64::from(limit_mb).saturating_mul(1024 * 1024);
            let paths = runtime.paths.clone();
            let scope_clone = scope.clone();
            let now_secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let res = tokio::task::spawn_blocking(move || {
                let db_path = paths.account_db_path(&scope_clone);
                if !db_path.exists() {
                    return Ok(None);
                }
                let mut db = LocalDatabase::open(&db_path).map_err(|e| e.to_string())?;
                db.run_attachment_cache_eviction_if_due(
                    &paths,
                    &scope_clone,
                    limit_bytes,
                    now_secs,
                    force && attempt == 0,
                )
                .map(Some)
                .map_err(|e| e.to_string())
            })
            .await;
            drop(cache_guard);

            match res {
                Ok(Ok(Some(report))) if !report.had_locked_failures => {
                    if report.executed {
                        tracing::info!(
                            scope = %scope,
                            freed_bytes = report.freed_bytes,
                            "Completed scheduled attachment cache eviction"
                        );
                    }
                    return;
                }
                Ok(Ok(None)) => return,
                Ok(Ok(Some(report))) => {
                    tracing::warn!(
                        scope = %scope,
                        attempt,
                        freed_bytes = report.freed_bytes,
                        "Attachment cache eviction hit locked files; scheduling bounded retry"
                    );
                }
                Ok(Err(err)) => {
                    tracing::warn!(
                        scope = %scope,
                        attempt,
                        error = %err,
                        "Attachment cache eviction failed; scheduling bounded retry"
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        scope = %scope,
                        attempt,
                        error = %err,
                        "Attachment cache eviction task panicked or cancelled"
                    );
                    return;
                }
            }

            if let Some(&delay_secs) = retry_delays.get(attempt) {
                tokio::time::sleep(std::time::Duration::from_secs(delay_secs)).await;
            }
        }
    });
}

fn spawn_background_mail_sync(
    runtime: Arc<DesktopRuntime>,
    mail_account_id: Option<String>,
    force: bool,
) {
    spawn_background_mail_sync_scoped(runtime, mail_account_id, force, None);
}

#[derive(PartialEq, Eq)]
struct MailSyncContext {
    epoch: u64,
    scope: String,
    mode: SyncMode,
    history_range: SyncHistoryRange,
}

struct MailSyncJob {
    context: MailSyncContext,
    server_origin: String,
    generation: u64,
    mail_account_id: Option<String>,
}

fn reserve_mail_sync_job(
    runtime: &DesktopRuntime,
    mail_account_id: Option<String>,
    force: bool,
    expected_context: Option<&MailSyncContext>,
) -> Option<MailSyncJob> {
    let mut progress = runtime.sync_commit.lock().unwrap();
    let mut context = runtime.mail_sync_context()?;
    if expected_context.is_some_and(|expected| expected != &context) {
        return None;
    }
    let (server_origin, email) = runtime.auth.active_account()?;
    if account_scope_hash(&server_origin, &email) != context.scope {
        return None;
    }

    if context.mode == SyncMode::OnDemand {
        if !force {
            return None;
        }
        runtime.cancel_mail_sync_locked();
        *progress = MailSyncProgress::default();
        let db_path = runtime.paths.account_db_path(&context.scope);
        let mut sync = SyncController::new(context.mode, context.history_range);
        match LocalDatabase::open(&db_path)
            .and_then(|db| db.read_mail_sync_stats(mail_account_id.as_deref()))
        {
            Ok(stats) => sync.apply_persisted_stats(
                stats.synced_threads,
                stats.synced_bodies,
                stats.coverage_from,
                stats.coverage_to,
                stats.last_synced_at,
            ),
            Err(err) => sync.fail(err.to_string()),
        }
        sync.set_active_account_id(mail_account_id);
        *runtime.sync.lock().unwrap() = sync;
        return None;
    }

    if !force && runtime.active_sync_job.lock().unwrap().is_some() {
        // A later change can arrive after the current mailbox has already been
        // scanned. Retain it for one follow-up; multiple accounts coalesce.
        let mut pending = runtime.pending_sync_account.lock().unwrap();
        *pending = merge_pending_mail_sync(pending.take(), mail_account_id);
        return None;
    }
    if force {
        context.epoch = runtime.sync_trigger_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        *runtime.pending_sync_account.lock().unwrap() = None;
    }

    let generation = runtime.sync_generation.fetch_add(1, Ordering::SeqCst) + 1;
    *runtime.active_sync_job.lock().unwrap() = Some(generation);

    {
        let mut sync = runtime.sync.lock().unwrap();
        let previous = sync.snapshot();
        let reset = previous.mode != context.mode
            || previous.history_range != context.history_range
            || previous.active_account_id != mail_account_id;
        if reset {
            *sync = SyncController::new(context.mode, context.history_range);
        }
        progress.begin(mail_account_id.as_deref(), reset);
        sync.set_active_account_id(mail_account_id.clone());
        sync.begin_bootstrap();
    }

    Some(MailSyncJob {
        context,
        server_origin,
        generation,
        mail_account_id,
    })
}

fn spawn_background_mail_sync_scoped(
    runtime: Arc<DesktopRuntime>,
    mail_account_id: Option<String>,
    force: bool,
    expected_context: Option<&MailSyncContext>,
) {
    let Some(MailSyncJob {
        context,
        server_origin,
        generation,
        mail_account_id,
    }) = reserve_mail_sync_job(&runtime, mail_account_id, force, expected_context)
    else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let result = run_mail_sync_loop(
            Arc::clone(&runtime),
            &server_origin,
            &context.scope,
            mail_account_id.as_deref(),
            context.history_range,
            generation,
        )
        .await;

        // Even a failed fetch may follow committed pages. Keep the last
        // checkpoint's totals visible, without publishing a retired scope.
        let finish_runtime = Arc::clone(&runtime);
        let finish_scope = context.scope.clone();
        let flushed = tokio::task::spawn_blocking(move || {
            let mut progress = finish_runtime.sync_commit.lock().unwrap();
            if finish_runtime.mail_sync_current(generation, &finish_scope)
                && let Some(stats) =
                    progress.finish(&finish_runtime.paths.account_db_path(&finish_scope))?
            {
                finish_runtime.publish_mail_stats(stats);
            }
            Ok::<_, getrich_desktop_core::storage::StorageError>(())
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r.map_err(|e| e.to_string()));
        let result = result.and_then(|ready| flushed.map(|()| ready));

        let _sync_commit = runtime.sync_commit.lock().unwrap();
        let mut pending = None;
        if runtime.mail_sync_current(generation, &context.scope) {
            let mut sync = runtime.sync.lock().unwrap();
            match result {
                Ok(true) => sync.complete(),
                Ok(false) => sync.pause(),
                Err(reason) => sync.fail(reason),
            }
            pending = runtime.finish_mail_sync_locked(generation);
        }
        drop(_sync_commit);
        if let Some(mailbox) = pending {
            spawn_background_mail_sync_scoped(runtime, mailbox, false, Some(&context));
        }
    });
}

fn mail_sync_access_error(response: &DesktopHttpResponse) -> String {
    use getrich_desktop_core::network::response_error_is;
    if response.status == 401 && response_error_is(response, "login_required") {
        return "客户端登录已失效，请重新登录".into();
    }
    if response_error_is(response, "provider_auth")
        || response_error_is(response, "mail_not_connected")
    {
        return "邮箱授权已失效，请重新连接这个邮箱".into();
    }
    "无法访问这个邮箱，请检查邮箱连接和权限".into()
}

async fn run_mail_sync_loop(
    runtime: Arc<DesktopRuntime>,
    server_origin: &str,
    scope: &str,
    explicit_account: Option<&str>,
    history_range: SyncHistoryRange,
    generation: u64,
) -> Result<bool, String> {
    let is_still_current = || runtime.mail_sync_current(generation, scope);
    if !is_still_current() {
        return Ok(false);
    }

    let session = runtime
        .http
        .check_account_session(server_origin)
        .await
        .map_err(|error| error.to_string())?;
    if !is_still_current() {
        return Ok(false);
    }
    if session.status == 401 {
        return Err("客户端登录已失效，请重新登录".into());
    }
    if session.status != 200 {
        return Err("暂时无法确认客户端登录状态，联网后可重试".into());
    }

    let account_ids: Vec<String> = if let Some(acc) = explicit_account {
        vec![acc.to_string()]
    } else {
        let resp = runtime
            .http
            .execute_api(
                server_origin,
                DesktopHttpRequest {
                    method: "GET".to_string(),
                    path: "/api/mail/accounts".to_string(),
                    headers: HashMap::new(),
                    body: None,
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        if matches!(resp.status, 401 | 403)
            || getrich_desktop_core::network::response_error_is(&resp, "mail_not_connected")
        {
            return Err(mail_sync_access_error(&resp));
        }
        if resp.status < 200 || resp.status >= 300 {
            return Err(format!("读取邮箱账号失败 ({})", resp.status));
        }
        decode_mail_account_ids(&resp.body)?
    };

    if account_ids.is_empty() {
        return Ok(false);
    }

    {
        let _commit = runtime.sync_commit.lock().unwrap();
        if !is_still_current() {
            return Ok(false);
        }
        let mut sync = runtime.sync.lock().unwrap();
        sync.begin_background(None);
    }

    let mut first_error = None;
    let mut all_ready = true;
    for mail_account_id in account_ids {
        let result = run_single_mailbox_sync(
            &runtime,
            server_origin,
            scope,
            &mail_account_id,
            history_range,
            generation,
        )
        .await;
        match result {
            Ok(true) => {}
            Ok(false) if !is_still_current() => return Ok(false),
            Ok(false) => all_ready = false,
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    if let Some(error) = first_error {
        return Err(error);
    }
    Ok(all_ready)
}

async fn run_single_mailbox_sync(
    runtime: &Arc<DesktopRuntime>,
    server_origin: &str,
    scope: &str,
    mail_account_id: &str,
    history_range: SyncHistoryRange,
    generation: u64,
) -> Result<bool, String> {
    let is_still_current = || runtime.mail_sync_current(generation, scope);
    let db_path = runtime.paths.account_db_path(scope);
    let boundary = history_range.since_boundary();
    let since_at = boundary.as_ref().map(|(text, _)| text);
    let minimum_new_timestamp = boundary.as_ref().map(|(_, ts)| *ts);
    let range_key = history_range.as_key();
    if !is_still_current() {
        return Ok(false);
    }
    let cursor_key = format!("{mail_account_id}:{range_key}");
    let commit_page = |items: Vec<_>, checkpoint: MailSyncCheckpoint, new_item_since| {
        let path = db_path.clone();
        let account = mail_account_id.to_owned();
        let key = cursor_key.clone();
        let runtime = Arc::clone(runtime);
        let scope = scope.to_owned();
        tokio::task::spawn_blocking(move || -> Result<bool, String> {
            let mut progress = runtime.sync_commit.lock().unwrap();
            if !runtime.mail_sync_current(generation, &scope) {
                return Ok(false);
            }
            let mut db = LocalDatabase::open(&path).map_err(|e| e.to_string())?;
            if let Some(stats) = progress
                .commit_page(&mut db, &account, &items, &key, &checkpoint, new_item_since)
                .map_err(|e| e.to_string())?
            {
                runtime.publish_mail_stats(stats);
            }
            Ok(true)
        })
    };
    let mut checkpoint = {
        let path = db_path.clone();
        let account = mail_account_id.to_owned();
        tokio::task::spawn_blocking(move || -> Result<MailSyncCheckpoint, String> {
            let db = LocalDatabase::open(&path).map_err(|e| e.to_string())?;
            db.load_mail_sync_checkpoint(&account, range_key)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())??
    };

    // Phase 1: Historical backfill for selected range
    if !checkpoint.backfill_done {
        loop {
            if !is_still_current() {
                return Ok(false);
            }
            let mut url = url::Url::parse(&format!("{server_origin}/api/mail/desktop-sync"))
                .map_err(|e| e.to_string())?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("account", mail_account_id);
                pairs.append_pair("limit", "25");
                if let Some(sa) = since_at {
                    pairs.append_pair("sinceAt", sa);
                }
                if let (Some(cts), Some(cid)) = (&checkpoint.cursor_ts, &checkpoint.cursor_id) {
                    pairs.append_pair("cursorTs", cts);
                    pairs.append_pair("cursorId", cid);
                }
            }
            let api_path = format!(
                "{}{}",
                url.path(),
                url.query().map(|q| format!("?{q}")).unwrap_or_default()
            );

            let resp = runtime
                .http
                .execute_api(
                    server_origin,
                    DesktopHttpRequest {
                        method: "GET".to_string(),
                        path: api_path,
                        headers: HashMap::from([("x-getrich-mail-assets".into(), "1".into())]),
                        body: None,
                    },
                )
                .await
                .map_err(|e| e.to_string())?;

            if matches!(resp.status, 401 | 403)
                || getrich_desktop_core::network::response_error_is(&resp, "mail_not_connected")
            {
                return Err(mail_sync_access_error(&resp));
            }
            if resp.status < 200 || resp.status >= 300 {
                return Err(format!("同步历史邮件失败 ({})", resp.status));
            }

            let batch = decode_mail_sync_page(
                &resp.body,
                checkpoint.cursor_ts.as_deref(),
                checkpoint.cursor_id.as_deref(),
            )?;

            if !is_still_current() {
                return Ok(false);
            }

            let mut next_cp = checkpoint.clone();
            if batch.has_more {
                next_cp.record_scan_page(&batch.server_time, false);
                next_cp.cursor_ts = batch.next_cursor_ts.clone();
                next_cp.cursor_id = batch.next_cursor_id.clone();
            } else if batch.archive_ready || !batch.items.is_empty() {
                next_cp.record_scan_page(&batch.server_time, true);
                next_cp.backfill_done = true;
                next_cp.cursor_ts = None;
                next_cp.cursor_id = None;
            } else {
                // An empty, not-yet-ready archive is not completed coverage.
                return Ok(false);
            }

            if !commit_page(batch.items, next_cp.clone(), None)
                .await
                .map_err(|e| e.to_string())??
            {
                return Ok(false);
            }
            checkpoint = next_cp;

            if !batch.has_more {
                break;
            }
        }
    }

    // Phase 2: Incremental sync for changes (new mail, read/star/move, delete)
    if let Some(watermark) = checkpoint.incremental_watermark.clone() {
        let mut inc_ts = checkpoint.inc_cursor_ts.clone();
        let mut inc_id = checkpoint.inc_cursor_id.clone();

        loop {
            if !is_still_current() {
                return Ok(false);
            }
            let mut url = url::Url::parse(&format!("{server_origin}/api/mail/desktop-sync"))
                .map_err(|e| e.to_string())?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("account", mail_account_id);
                pairs.append_pair("limit", "25");
                pairs.append_pair("updatedAfter", &watermark);
                if let Some(sa) = since_at {
                    pairs.append_pair("sinceAt", sa);
                }
                if let (Some(cts), Some(cid)) = (&inc_ts, &inc_id) {
                    pairs.append_pair("cursorTs", cts);
                    pairs.append_pair("cursorId", cid);
                }
            }
            let api_path = format!(
                "{}{}",
                url.path(),
                url.query().map(|q| format!("?{q}")).unwrap_or_default()
            );

            let resp = runtime
                .http
                .execute_api(
                    server_origin,
                    DesktopHttpRequest {
                        method: "GET".to_string(),
                        path: api_path,
                        headers: HashMap::from([("x-getrich-mail-assets".into(), "1".into())]),
                        body: None,
                    },
                )
                .await
                .map_err(|e| e.to_string())?;

            if matches!(resp.status, 401 | 403)
                || getrich_desktop_core::network::response_error_is(&resp, "mail_not_connected")
            {
                return Err(mail_sync_access_error(&resp));
            }
            if resp.status < 200 || resp.status >= 300 {
                return Err(format!("增量同步失败 ({})", resp.status));
            }

            let batch = decode_mail_sync_page(&resp.body, inc_ts.as_deref(), inc_id.as_deref())?;
            if !is_still_current() {
                return Ok(false);
            }
            if !batch.archive_ready && !batch.has_more && batch.items.is_empty() {
                // An unavailable archive has no authoritative watermark.
                return Ok(false);
            }
            let mut next_cp = checkpoint.clone();
            next_cp.record_scan_page(&batch.server_time, !batch.has_more);
            if batch.has_more {
                inc_ts = batch.next_cursor_ts.clone();
                inc_id = batch.next_cursor_id.clone();
                next_cp.inc_cursor_ts = inc_ts.clone();
                next_cp.inc_cursor_id = inc_id.clone();
            } else {
                next_cp.inc_cursor_ts = None;
                next_cp.inc_cursor_id = None;
            }

            if !commit_page(batch.items, next_cp.clone(), minimum_new_timestamp)
                .await
                .map_err(|e| e.to_string())??
            {
                return Ok(false);
            }
            checkpoint = next_cp;

            if !batch.has_more {
                break;
            }
        }
    }

    Ok(true)
}

fn resolve_default_server() -> Option<String> {
    if let Some(configured) = option_env!("GETRICH_DEFAULT_SERVER_URL") {
        let trimmed = configured.trim();
        if !trimmed.is_empty()
            && let Ok(normalized) = normalize_server_url(trimmed)
        {
            return Some(normalized);
        }
    }
    #[cfg(debug_assertions)]
    {
        Some("http://127.0.0.1:4178".to_string())
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

#[tauri::command]
fn desktop_bootstrap_state(state: State<'_, Arc<DesktopRuntime>>) -> DesktopBootstrapState {
    let (servers, accounts) = state.auth.history();
    DesktopBootstrapState {
        client_version: env!("CARGO_PKG_VERSION").to_string(),
        install_root: state.paths.install_root().display().to_string(),
        data_root: state.paths.data_root().display().to_string(),
        data_dir: state.paths.data_dir().display().to_string(),
        default_server: resolve_default_server(),
        active_server: state.auth.active_server(),
        active_account: state.auth.active_account(),
        servers,
        accounts,
        settings: state.settings.lock().unwrap().clone(),
        update_status: state.updates.lock().unwrap().snapshot(),
        sync_status: state.sync.lock().unwrap().snapshot(),
    }
}

#[tauri::command]
async fn desktop_connect_server(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
) -> Result<CapabilityCheckResult, String> {
    let result = state
        .http
        .check_capabilities(&server_url, env!("CARGO_PKG_VERSION"))
        .await
        .map_err(|e| e.to_string())?;
    let mut icons = state.vault_icons.lock().unwrap();
    if icons.is_some() && state.auth.active_server().as_deref() != Some(&result.server_origin) {
        icons.take();
    }
    state
        .auth
        .record_server(
            &result.server_origin,
            Some(&result.capabilities.server_version),
        )
        .map_err(|e| e.to_string())?;
    Ok(result)
}

#[tauri::command]
fn desktop_sign_in_complete(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
    email: String,
    auto_login: bool,
) -> Result<String, String> {
    let origin = normalize_server_url(&server_url).map_err(|e| e.to_string())?;
    let scope = state.ensure_account_db(&origin, &email)?;
    // Keep reservation and claim out of the metadata/cookie transition.
    let mut icons = state.vault_icons.lock().unwrap();
    icons.take();
    state
        .auth
        .record_account(&origin, &email, &scope, auto_login)
        .map_err(|e| e.to_string())?;
    if let Some(cookie) = state.http.current_session_cookie(&origin) {
        state
            .auth
            .save_session_cookie(&origin, &email, &cookie)
            .map_err(|e| e.to_string())?;
        // Retire requests issued before this login and keep only its origin.
        state.http.restore_session_cookie(&origin, &cookie);
    }
    drop(icons);
    spawn_background_mail_sync(Arc::clone(state.inner()), None, false);
    spawn_background_cache_eviction(Arc::clone(state.inner()), false);
    Ok(scope)
}

#[tauri::command]
fn desktop_restore_session(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
    email: String,
) -> Result<bool, String> {
    let origin = normalize_server_url(&server_url).map_err(|e| e.to_string())?;
    if let Some(cookie) = state
        .auth
        .load_session_cookie(&origin, &email)
        .map_err(|e| e.to_string())?
    {
        let mut icons = state.vault_icons.lock().unwrap();
        icons.take();
        state.http.restore_session_cookie(&origin, &cookie);
        drop(icons);
        let _ = state.ensure_account_db(&origin, &email)?;
        spawn_background_mail_sync(Arc::clone(state.inner()), None, false);
        spawn_background_cache_eviction(Arc::clone(state.inner()), false);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
fn desktop_sign_out(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: Option<String>,
    email: Option<String>,
) -> Result<(), String> {
    let _commit = state.sync_commit.lock().unwrap();
    state.cancel_mail_sync_locked();
    let mut icons = state.vault_icons.lock().unwrap();
    icons.take();
    if let (Some(srv), Some(mail)) = (server_url, email)
        && let Ok(origin) = normalize_server_url(&srv)
    {
        let _ = state.auth.clear_session_cookie(&origin, &mail);
    }
    state.http.clear_session_cookies();
    let _ = state.auth.clear_active_account();
    drop(icons);
    *state.db.lock().unwrap() = None;
    let settings = state.settings.lock().unwrap().clone();
    *state.sync.lock().unwrap() =
        SyncController::new(settings.sync_mode, settings.sync_history_range);
    Ok(())
}

// Aborting a WebView fetch cannot cancel IPC that has already reached Rust.
// The main window has one active surface. Drop the old HTTP wait when the
// window changes focus, leaving any in-flight claim and business writes alone.
fn replace_notification_wait(state: &DesktopRuntime) -> tokio::sync::oneshot::Receiver<()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    *state.notification_wait.lock().unwrap() = Some(tx);
    rx
}

#[tauri::command]
async fn desktop_http_request(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
    request: DesktopHttpRequest,
) -> Result<DesktopHttpResponse, String> {
    if request.method.eq_ignore_ascii_case("POST")
        && request.path == "/api/account/notifications/wait"
    {
        let replaced = replace_notification_wait(&state);
        return tokio::select! {
            _ = replaced => Err("通知接收窗口已切换".into()),
            response = state.http.execute_api(&server_url, request) => response.map_err(|e| e.to_string()),
        };
    }
    if getrich_desktop_core::network::vault_account_secret_request(&request) {
        let owner = active_vault_owner(&state, &server_url)?;
        let result = state
            .http
            .execute_vault_account(&server_url, &owner.1, request)
            .await
            .map_err(|e| e.to_string())?;
        if active_vault_owner(&state, &server_url)? != owner {
            return Err("已切换登录会话".into());
        }
        return Ok(result);
    }
    state
        .http
        .execute_api(&server_url, request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn desktop_http_binary_request(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
    request: DesktopHttpRequest,
) -> Result<tauri::ipc::Response, String> {
    if getrich_desktop_core::network::vault_account_secret_request(&request) {
        return Err("保险库敏感请求不支持二进制通道".into());
    }
    let frame = state
        .http
        .execute_api_binary_frame(&server_url, request)
        .await
        .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(frame))
}

#[tauri::command]
fn desktop_begin_mail_attachment_upload(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
) -> Result<String, String> {
    let origin = normalize_server_url(&server_url).map_err(|e| e.to_string())?;
    if state
        .auth
        .active_account()
        .is_none_or(|(server, _)| server != origin)
    {
        return Err("上传需要当前登录会话".into());
    }
    state
        .http
        .begin_mail_attachment_upload(&origin)
        .map(|id| id.to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn desktop_cancel_mail_attachment_upload(
    state: State<'_, Arc<DesktopRuntime>>,
    upload_id: uuid::Uuid,
) {
    state.http.cancel_mail_attachment_upload(upload_id);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentUploadProgress {
    id: uuid::Uuid,
    loaded: usize,
    total: usize,
}

#[tauri::command]
async fn desktop_http_upload_binary(
    state: State<'_, Arc<DesktopRuntime>>,
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<DesktopHttpResponse, String> {
    let header_str = |name: &str| -> Result<String, String> {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("missing header {name}"))
    };
    let server_url = header_str("x-getrich-server-url")?;
    let method = header_str("x-getrich-method")?;
    let path = header_str("x-getrich-path")?;
    let content_type = request
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => raw.clone(),
        tauri::ipc::InvokeBody::Json(_) => return Err("expected raw binary payload".into()),
    };
    let id = request
        .headers()
        .get("x-getrich-upload-id")
        .map(|value| {
            value
                .to_str()
                .ok()
                .and_then(|value| uuid::Uuid::parse_str(value).ok())
                .ok_or_else(|| "invalid upload id".to_string())
        })
        .transpose()?;
    if let Some(id) = id {
        state
            .http
            .execute_registered_mail_attachment_upload(
                id,
                &server_url,
                &method,
                &path,
                &content_type,
                bytes,
                move |loaded, total| {
                    let _ = app.emit(
                        "desktop://mail-attachment-upload-progress",
                        AttachmentUploadProgress { id, loaded, total },
                    );
                },
            )
            .await
            .map_err(|e| e.to_string())
    } else {
        // Old embedded clients used the raw command without a reservation.
        state
            .http
            .execute_api_upload_binary(&server_url, &method, &path, &content_type, bytes)
            .await
            .map_err(|e| e.to_string())
    }
}

fn active_vault_owner(
    state: &DesktopRuntime,
    server_url: &str,
) -> Result<(String, String), String> {
    let origin =
        normalize_server_url(server_url).map_err(|_| "保险库服务器地址无效".to_string())?;
    if !origin.starts_with("https://") {
        return Err("保险库需要 HTTPS".into());
    }
    state
        .auth
        .active_account()
        .filter(|(server, _)| server == &origin)
        .ok_or_else(|| "保险库需要当前登录会话".into())
}

#[tauri::command]
async fn desktop_vault_http_request(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
    request: DesktopHttpRequest,
) -> Result<DesktopHttpResponse, String> {
    let owner = active_vault_owner(&state, &server_url)?;
    let result = state
        .http
        .execute_vault(&server_url, &owner.1, request)
        .await
        .map_err(|e| e.to_string())?;
    if active_vault_owner(&state, &server_url)? != owner {
        return Err("已切换登录会话".into());
    }
    Ok(result)
}

// One native vault view drains one batch at a time. Reserve before dispatch
// so cancellation is effective even if it overtakes the asynchronous command.
struct VaultIconBatch {
    ticket: String,
    session: Option<VaultIconSession>,
    stop: tokio::sync::watch::Sender<()>,
}

impl DesktopRuntime {
    fn icon_session(&self, server_url: &str) -> Result<VaultIconSession, String> {
        let (_, email) = active_vault_owner(self, server_url)?;
        self.http
            .vault_icon_session(server_url, &email)
            .map_err(|e| e.to_string())
    }

    fn begin_icons(&self, server_url: &str) -> Result<String, String> {
        let mut batch = self.vault_icons.lock().unwrap();
        let session = self.icon_session(server_url)?;
        let ticket = uuid::Uuid::new_v4().to_string();
        *batch = Some(VaultIconBatch {
            ticket: ticket.clone(),
            session: Some(session),
            stop: tokio::sync::watch::channel(()).0,
        });
        Ok(ticket)
    }

    fn cancel_icons(&self, ticket: &str) {
        self.vault_icons
            .lock()
            .unwrap()
            .take_if(|batch| batch.ticket == ticket);
    }

    fn claim_icons(
        &self,
        ticket: &str,
        server_url: &str,
    ) -> Result<(VaultIconSession, tokio::sync::watch::Receiver<()>), String> {
        let mut current = self.vault_icons.lock().unwrap();
        let batch = current
            .as_mut()
            .filter(|batch| batch.ticket == ticket)
            .ok_or("图标请求已取消")?;
        // Single use: retain only the cancellation handle until completion.
        let session = batch.session.take().ok_or("图标请求已取消")?;
        if session != self.icon_session(server_url)? {
            return Err("已切换登录会话".into());
        }
        Ok((session, batch.stop.subscribe()))
    }
}

#[tauri::command]
fn desktop_begin_vault_icons(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
) -> Result<String, String> {
    state.begin_icons(&server_url)
}

#[tauri::command]
fn desktop_cancel_vault_icons(state: State<'_, Arc<DesktopRuntime>>, ticket: String) {
    state.cancel_icons(&ticket);
}

#[tauri::command]
async fn desktop_vault_site_icons(
    state: State<'_, Arc<DesktopRuntime>>,
    server_url: String,
    paths: Vec<String>,
    ticket: String,
) -> Result<Vec<Option<DesktopHttpResponse>>, String> {
    let (session, mut stop) = state.claim_icons(&ticket, &server_url)?;
    let result = tokio::select! {
        biased;
        _ = stop.changed() => return Err("图标请求已取消".into()),
        result = state.http.execute_vault_icons(&session, paths) => result,
    };
    state.cancel_icons(&ticket);
    let result = result.map_err(|e| e.to_string())?;
    if state.icon_session(&server_url)? != session {
        return Err("已切换登录会话".into());
    }
    Ok(result)
}

#[tauri::command]
async fn desktop_cache_put(
    state: State<'_, Arc<DesktopRuntime>>,
    namespace: String,
    cache_key: String,
    payload_json: String,
) -> Result<(), String> {
    let _ = state
        .with_scoped_db(move |db| {
            db.put_kv(&namespace, &cache_key, &payload_json)
                .map_err(|e| e.to_string())
        })
        .await?;
    Ok(())
}

#[tauri::command]
async fn desktop_cache_get(
    state: State<'_, Arc<DesktopRuntime>>,
    cache_key: String,
) -> Result<Option<String>, String> {
    let res = state
        .with_scoped_db(move |db| db.get_kv(&cache_key).map_err(|e| e.to_string()))
        .await?;
    Ok(res.flatten())
}

#[tauri::command]
async fn desktop_cache_delete(
    state: State<'_, Arc<DesktopRuntime>>,
    cache_key: String,
) -> Result<(), String> {
    let _ = state
        .with_scoped_db(move |db| db.delete_kv(&cache_key).map_err(|e| e.to_string()))
        .await?;
    Ok(())
}

#[tauri::command]
async fn desktop_search_index_upsert(
    state: State<'_, Arc<DesktopRuntime>>,
    item: LocalSearchItem,
) -> Result<(), String> {
    let _ = state
        .with_scoped_db(move |db| upsert_search_item(db, &item).map_err(|e| e.to_string()))
        .await?;
    Ok(())
}

#[tauri::command]
async fn desktop_search_index_upsert_batch(
    state: State<'_, Arc<DesktopRuntime>>,
    items: Vec<LocalSearchItem>,
) -> Result<(), String> {
    if items.is_empty() {
        return Ok(());
    }
    let _ = state
        .with_scoped_db(move |db| upsert_search_items_batch(db, &items).map_err(|e| e.to_string()))
        .await?;
    Ok(())
}

#[tauri::command]
async fn desktop_mail_inbox_local(
    state: State<'_, Arc<DesktopRuntime>>,
    account_id: String,
    folder: String,
    cursor: Option<String>,
    limit: Option<usize>,
) -> Result<Option<serde_json::Value>, String> {
    let (before_ts, before_tid) = match cursor {
        None => (None, None),
        Some(cursor) => {
            let parsed = cursor
                .strip_prefix("sqlite:")
                .and_then(|rest| rest.split_once(':'))
                .and_then(|(ts, id)| Some((ts.parse::<i64>().ok()?, id)));
            let Some((ts, id)) = parsed.filter(|(_, id)| !id.is_empty()) else {
                // Not a native cursor: let the caller use the exact server page.
                return Ok(None);
            };
            (Some(ts), Some(id.to_owned()))
        }
    };
    let range_key = state.settings.lock().unwrap().sync_history_range.as_key();
    let res = state
        .with_scoped_db(move |db| {
            db.read_mail_inbox_local(
                &account_id,
                &folder,
                range_key,
                before_ts,
                before_tid.as_deref(),
                limit.unwrap_or(15),
            )
            .map_err(|e| e.to_string())
        })
        .await?;
    Ok(res.flatten())
}

#[tauri::command]
async fn desktop_mail_thread_local(
    state: State<'_, Arc<DesktopRuntime>>,
    account_id: String,
    thread_id: String,
    cursor: Option<String>,
    original_only: Option<bool>,
) -> Result<Option<serde_json::Value>, String> {
    let res = state
        .with_scoped_db(move |db| {
            db.read_mail_thread_page_local(
                &account_id,
                &thread_id,
                cursor.as_deref(),
                original_only.unwrap_or(false),
            )
            .map_err(|e| e.to_string())
        })
        .await?;
    Ok(res.flatten())
}

#[tauri::command]
async fn desktop_mail_message_local(
    state: State<'_, Arc<DesktopRuntime>>,
    account_id: String,
    thread_id: String,
    message_id: String,
) -> Result<Option<serde_json::Value>, String> {
    let res = state
        .with_scoped_db(move |db| {
            db.read_mail_message_local(&account_id, &thread_id, &message_id)
                .map_err(|e| e.to_string())
        })
        .await?;
    Ok(res.flatten())
}

#[tauri::command]
async fn desktop_trigger_mail_sync(
    state: State<'_, Arc<DesktopRuntime>>,
    mail_account_id: Option<String>,
    force: Option<bool>,
) -> Result<SyncStatusSnapshot, String> {
    // Mail notifications and optimistic updates also trigger this command.
    // Do not wait on the cache-clear/sync commit fence on the UI thread.
    let runtime = state.inner().clone();
    let context = state.mail_sync_context();
    tokio::task::spawn_blocking(move || {
        if let Some(context) = context {
            spawn_background_mail_sync_scoped(
                runtime.clone(),
                mail_account_id,
                force.unwrap_or(false),
                Some(&context),
            );
        }
        runtime.sync.lock().unwrap().snapshot()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn desktop_local_search(
    state: State<'_, Arc<DesktopRuntime>>,
    query: String,
    kind: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<LocalSearchHit>, String> {
    let res = state
        .with_scoped_db(move |db| {
            search_local(db, &query, kind.as_deref(), limit.unwrap_or(30))
                .map_err(|e| e.to_string())
        })
        .await?;
    Ok(res.unwrap_or_default())
}

#[tauri::command]
async fn desktop_storage_stats(
    state: State<'_, Arc<DesktopRuntime>>,
) -> Result<StorageStats, String> {
    let scope = state.active_scope();
    let _scan_guard = state.storage_scan_lock.lock().await;
    if state.active_scope() != scope {
        return Err("本地账号已切换，未统计磁盘占用".to_string());
    }
    let paths = state.paths.clone();
    let scan_scope = scope.clone();
    let _guard = state.cache_eviction_lock.read().await;
    let stats = tokio::task::spawn_blocking(move || paths.storage_stats(scan_scope.as_deref()))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "无法统计本地文件，请检查数据目录权限。")?;
    if state.active_scope() != scope {
        return Err("本地账号已切换，磁盘占用统计已失效".to_string());
    }
    Ok(stats)
}

#[tauri::command]
async fn desktop_read_attachment_cache(
    state: State<'_, Arc<DesktopRuntime>>,
    mailbox: String,
    asset_id: String,
    source_revision: String,
    variant: String,
    auth_generation: i64,
) -> Result<tauri::ipc::Response, String> {
    let Some(scope) = state.active_scope() else {
        return Ok(tauri::ipc::Response::new(Vec::new()));
    };
    let generation = state.sync_generation.load(Ordering::SeqCst);
    // Wait for cache maintenance rather than reporting a false cache miss.
    // Shared read admission keeps unrelated readers from excluding each
    // other; sync_commit still protects the SQLite authorization fence.
    let _cache_guard = state.cache_eviction_lock.read().await;
    let runtime = state.inner().clone();
    let scope_for_result = scope.clone();
    let paths = state.paths.clone();
    let db_path = paths.account_db_path(&scope);
    if !db_path.exists() {
        return Ok(tauri::ipc::Response::new(Vec::new()));
    }
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let bytes = tokio::task::spawn_blocking(move || {
        let _commit = runtime.sync_commit.lock().unwrap();
        if !runtime.mail_sync_current(generation, &scope) {
            return Ok::<Option<Vec<u8>>, String>(None);
        }
        let mut db = LocalDatabase::open(&db_path).map_err(|e| e.to_string())?;
        if !db
            .observe_mailbox_auth_generation(&scope, &mailbox, auth_generation)
            .map_err(|e| e.to_string())?
        {
            return Ok::<Option<Vec<u8>>, String>(None);
        }
        db.get_attachment_cache_entry(
            &paths,
            &scope,
            &mailbox,
            &asset_id,
            &source_revision,
            &variant,
            auth_generation,
            now_secs,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    if !state.mail_sync_current(generation, &scope_for_result) {
        return Ok(tauri::ipc::Response::new(Vec::new()));
    }
    Ok(tauri::ipc::Response::new(bytes.unwrap_or_default()))
}

#[tauri::command]
fn desktop_mail_export_session(state: State<'_, Arc<DesktopRuntime>>) -> Result<String, String> {
    let epoch = state.sync_trigger_epoch.load(Ordering::SeqCst);
    state
        .active_scope()
        .map(|scope| format!("{scope}:{epoch}"))
        .ok_or_else(|| "请先登录后保存附件。".into())
}

#[tauri::command]
async fn desktop_export_mail_attachment(
    app: AppHandle,
    state: State<'_, Arc<DesktopRuntime>>,
    session: String,
    target: getrich_desktop_core::mail_exports::MailExport,
    open_folder: bool,
) -> Result<bool, String> {
    let runtime = state.inner().clone();
    let _guard = state.cache_eviction_lock.write().await;
    tokio::task::spawn_blocking(move || {
        let _commit = runtime.sync_commit.lock().unwrap();
        let changed = "账号已切换，请重新打开邮件。";
        let scope = runtime.active_scope().ok_or(changed)?;
        let epoch = runtime.sync_trigger_epoch.load(Ordering::SeqCst);
        if session != format!("{scope}:{epoch}") {
            return Err(changed.to_string());
        }
        let paths = &runtime.paths;
        let mut db = LocalDatabase::open(&paths.account_db_path(&scope))
            .map_err(|_| "本地附件清单不可用。")?;
        if open_folder {
            let folder = target.open_folder(paths, &db, &scope)?;
            app.opener()
                .open_path(folder.display().to_string(), None::<&str>)
                .map_err(|_| "无法打开附件文件夹。")?;
            Ok(true)
        } else {
            let limit = runtime.settings.lock().unwrap().attachment_cache_limit_mb;
            target.save(paths, &mut db, &scope, u64::from(limit) * 1024 * 1024)
        }
    })
    .await
    .map_err(|_| "保存附件时发生错误。")?
}

#[tauri::command]
async fn desktop_write_attachment_cache(
    state: State<'_, Arc<DesktopRuntime>>,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let Some(scope) = state.active_scope() else {
        return Ok(false);
    };
    let generation = state.sync_generation.load(Ordering::SeqCst);
    let _eviction_guard = state.cache_eviction_lock.write().await;
    if state.active_scope().as_deref() != Some(scope.as_str()) {
        return Ok(false);
    }
    let header_str = |name: &str| -> Result<String, String> {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("missing header {name}"))
    };
    let exporting = request.headers().contains_key("x-getrich-export-session");
    if exporting
        && header_str("x-getrich-export-session")?
            != format!(
                "{scope}:{}",
                state.sync_trigger_epoch.load(Ordering::SeqCst)
            )
    {
        return Ok(false);
    }
    let mailbox = header_str("x-getrich-mailbox")?;
    let asset_id = header_str("x-getrich-asset-id")?;
    let source_revision = header_str("x-getrich-source-revision")?;
    let variant = header_str("x-getrich-variant")?;
    let part_kind = header_str("x-getrich-part-kind")?;
    let message_id = header_str("x-getrich-message-id")?;
    let auth_generation = header_str("x-getrich-auth-generation")?
        .parse::<i64>()
        .map_err(|_| "invalid x-getrich-auth-generation".to_string())?;
    let mime_type = header_str("x-getrich-mime-type")?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => raw.clone(),
        tauri::ipc::InvokeBody::Json(_) => return Err("expected raw binary payload".into()),
    };
    let limit_mb = state.settings.lock().unwrap().attachment_cache_limit_mb;
    let limit_bytes = u64::from(limit_mb).saturating_mul(1024 * 1024);
    let paths = state.paths.clone();
    let db_path = paths.account_db_path(&scope);
    if !db_path.exists() {
        return Ok(false);
    }
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let runtime = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let _commit = runtime.sync_commit.lock().unwrap();
        if !runtime.mail_sync_current(generation, &scope) {
            return Ok::<bool, String>(false);
        }
        let mut db = LocalDatabase::open(&db_path).map_err(|e| e.to_string())?;
        if !db
            .observe_mailbox_auth_generation(&scope, &mailbox, auth_generation)
            .map_err(|e| e.to_string())?
        {
            return Ok::<bool, String>(false);
        }
        let stored = db
            .put_attachment_cache_entry(
                &paths,
                &scope,
                &mailbox,
                &asset_id,
                &source_revision,
                &variant,
                &part_kind,
                &message_id,
                auth_generation,
                &mime_type,
                &bytes,
                limit_bytes,
                now_secs,
            )
            .map_err(|_| "无法写入附件缓存，请检查数据目录和磁盘空间。")?;
        if exporting && !stored {
            return Err(getrich_desktop_core::attachment_quota::LIMIT_MESSAGE.to_owned());
        }
        Ok(stored)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn desktop_clear_attachments(state: State<'_, Arc<DesktopRuntime>>) -> Result<u64, String> {
    let epoch = state.sync_trigger_epoch.load(Ordering::SeqCst);
    let Some(scope) = state.active_scope() else {
        return Ok(0);
    };
    let _eviction_guard = state.cache_eviction_lock.write().await;
    let paths = state.paths.clone();
    let db_path = paths.account_db_path(&scope);
    let runtime = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let _commit = runtime.sync_commit.lock().unwrap();
        if runtime.sync_trigger_epoch.load(Ordering::SeqCst) != epoch
            || runtime.active_scope().as_deref() != Some(&scope)
        {
            return Err("本地账号已切换，未清理附件缓存。".into());
        }
        if db_path.exists() {
            let mut db = LocalDatabase::open(&db_path).map_err(|e| e.to_string())?;
            return db
                .clear_managed_attachment_cache(&paths, &scope)
                .map_err(|e| e.to_string());
        }
        // Without the SQLite ownership manifest there is no safe physical
        // deletion set. Preserve unknown files rather than recursively clearing.
        Err("附件缓存清单不可用，未删除任何文件".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn desktop_clear_rebuildable_cache(
    state: State<'_, Arc<DesktopRuntime>>,
) -> Result<(), String> {
    let Some(scope) = state.active_scope() else {
        return Ok(());
    };
    let _clear_guard = state.clear_cache_lock.lock().await;
    let runtime = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let mut progress = runtime.sync_commit.lock().unwrap();
        if runtime.active_scope().as_deref() != Some(scope.as_str()) {
            return Err("本地账号已切换，未清理缓存".to_string());
        }
        // The account/sync fence prevents switching or a stale sync commit.
        // Hold no account-selection mutex during the potentially large delete.
        let mut db = LocalDatabase::open(&runtime.paths.account_db_path(&scope))
            .map_err(|e| e.to_string())?;
        db.clear_rebuildable_cache().map_err(|e| e.to_string())?;
        // Retire the writer only after the transaction succeeds. Otherwise
        // the still-valid job must be able to flush progress and finish.
        runtime.cancel_mail_sync_locked();
        *progress = MailSyncProgress::default();
        // SQLite cleared the persisted cursor and projections together; do
        // not keep presenting their old progress as current.
        let settings = runtime.settings.lock().unwrap().clone();
        *runtime.sync.lock().unwrap() =
            SyncController::new(settings.sync_mode, settings.sync_history_range);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn desktop_backup_database(
    state: State<'_, Arc<DesktopRuntime>>,
    destination: Option<String>,
) -> Result<String, String> {
    let scope = state
        .active_scope()
        .ok_or_else(|| "当前没有已初始化的本地账号数据库".to_string())?;
    let _backup_guard = state.database_backup_lock.lock().await;
    if state.active_scope().as_deref() != Some(scope.as_str()) {
        return Err("本地账号已切换，未创建备份".to_string());
    }
    let target = destination
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            state
                .paths
                .account_snapshots_dir(&scope)
                .join(format!("backup-{}.db", uuid::Uuid::new_v4()))
        });
    let db_path = state.paths.account_db_path(&scope);
    tokio::task::spawn_blocking(move || {
        // A separate SQLite read connection permits concurrent WAL writes and
        // does not pin the runtime's account-selection mutex for a large backup.
        LocalDatabase::backup_file(&db_path, &target).map_err(|e| e.to_string())?;
        Ok(target.display().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn desktop_open_install_dir(
    app: AppHandle,
    state: State<'_, Arc<DesktopRuntime>>,
) -> Result<(), String> {
    app.opener()
        .open_path(
            state.paths.install_root().display().to_string(),
            None::<&str>,
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn desktop_open_data_dir(
    app: AppHandle,
    state: State<'_, Arc<DesktopRuntime>>,
) -> Result<(), String> {
    app.opener()
        .open_path(state.paths.data_dir().display().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn desktop_open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = Url::parse(url.trim()).map_err(|e| e.to_string())?;
    let allowed = match parsed.scheme() {
        "https" => true,
        "http" => parsed
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1"),
        _ => false,
    };
    if !allowed {
        return Err("只允许打开 HTTPS 或本机调试链接".to_string());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn desktop_get_settings(state: State<'_, Arc<DesktopRuntime>>) -> DesktopSettings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
async fn desktop_save_settings(
    app: AppHandle,
    state: State<'_, Arc<DesktopRuntime>>,
    settings: DesktopSettings,
) -> Result<DesktopSettings, String> {
    if settings.attachment_cache_limit_mb == 0 {
        return Err("附件上限必须大于 0 MiB。".into());
    }
    let _guard = state.cache_eviction_lock.write().await;
    let prior = state.settings.lock().unwrap().attachment_cache_limit_mb;
    if prior != settings.attachment_cache_limit_mb {
        let paths = state.paths.clone();
        let limit = u64::from(settings.attachment_cache_limit_mb) * 1024 * 1024;
        tokio::task::spawn_blocking(move || {
            getrich_desktop_core::attachment_quota::enforce_limit(&paths, limit)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "无法更新附件上限，请检查数据目录权限。")?;
    }
    let autostart = app.autolaunch();
    if settings.launch_at_startup {
        let _ = autostart.enable();
    } else {
        let _ = autostart.disable();
    }
    state
        .updates
        .lock()
        .unwrap()
        .set_channel(UpdateChannel::Stable);
    state
        .settings_store
        .save_settings(&settings)
        .map_err(|e| e.to_string())?;
    *state.settings.lock().unwrap() = settings.clone();
    Ok(settings)
}

#[tauri::command]
fn desktop_sync_status(state: State<'_, Arc<DesktopRuntime>>) -> SyncStatusSnapshot {
    state.sync.lock().unwrap().snapshot()
}

#[tauri::command]
async fn desktop_set_sync_mode(
    state: State<'_, Arc<DesktopRuntime>>,
    mode: SyncMode,
    history_range: SyncHistoryRange,
) -> Result<SyncStatusSnapshot, String> {
    let _guard = state.cache_eviction_lock.write().await;
    let mut settings = state.settings.lock().unwrap().clone();
    settings.sync_mode = mode;
    settings.sync_history_range = history_range;
    state
        .settings_store
        .save_settings(&settings)
        .map_err(|e| e.to_string())?;
    *state.settings.lock().unwrap() = settings;

    spawn_background_mail_sync(Arc::clone(state.inner()), None, true);
    Ok(state.sync.lock().unwrap().snapshot())
}

#[tauri::command]
fn desktop_update_status(state: State<'_, Arc<DesktopRuntime>>) -> UpdateStatusSnapshot {
    state.updates.lock().unwrap().snapshot()
}

#[tauri::command]
async fn desktop_check_updates(
    app: AppHandle,
    state: State<'_, Arc<DesktopRuntime>>,
) -> Result<UpdateStatusSnapshot, String> {
    {
        let mut updates = state.updates.lock().unwrap();
        if updates.begin_check().is_err() {
            return Ok(updates.snapshot());
        }
        let _ = app.emit("desktop://update-status", updates.snapshot());
    }
    let updater = match app.updater() {
        Ok(u) => u,
        Err(err) => {
            let mut updates = state.updates.lock().unwrap();
            updates.mark_failed(err.to_string());
            let snap = updates.snapshot();
            let _ = app.emit("desktop://update-status", snap.clone());
            return Ok(snap);
        }
    };
    let snap = match updater.check().await {
        Ok(Some(found)) => {
            let channel = state.updates.lock().unwrap().snapshot().channel;
            let info = UpdateInfo {
                version: found.version.clone(),
                release_notes: found.body.clone().unwrap_or_default(),
                published_at: found.date.map(|d| d.to_string()),
                channel,
            };
            let mut updates = state.updates.lock().unwrap();
            if let Err(err) = updates.mark_available(info) {
                updates.mark_failed(err.to_string());
            }
            updates.snapshot()
        }
        Ok(None) => {
            let mut updates = state.updates.lock().unwrap();
            updates.mark_up_to_date();
            updates.snapshot()
        }
        Err(err) => {
            let mut updates = state.updates.lock().unwrap();
            updates.mark_failed(err.to_string());
            updates.snapshot()
        }
    };
    let _ = app.emit("desktop://update-status", snap.clone());
    Ok(snap)
}

#[tauri::command]
async fn desktop_download_and_install_update(
    app: AppHandle,
    state: State<'_, Arc<DesktopRuntime>>,
) -> Result<UpdateStatusSnapshot, String> {
    #[cfg(debug_assertions)]
    {
        let _ = (app, state);
        Err("开发预览模式禁止触发真实客户端安装更新，请使用正式发布包验证安装。".to_string())
    }
    #[cfg(not(debug_assertions))]
    {
        let selected_version = {
            let mut updates = state.updates.lock().unwrap();
            updates.begin_download().map_err(|e| e.to_string())?;
            let snap = updates.snapshot();
            let selected = snap.available.as_ref().map(|info| info.version.clone());
            let _ = app.emit("desktop://update-status", snap);
            selected
        };
        let updater = match app.updater() {
            Ok(u) => u,
            Err(err) => {
                let mut updates = state.updates.lock().unwrap();
                updates.mark_failed(err.to_string());
                let snap = updates.snapshot();
                let _ = app.emit("desktop://update-status", snap.clone());
                return Err(err.to_string());
            }
        };
        let found = match updater.check().await {
            Ok(Some(found)) => found,
            Ok(None) => {
                let mut updates = state.updates.lock().unwrap();
                updates.mark_up_to_date();
                let snap = updates.snapshot();
                let _ = app.emit("desktop://update-status", snap.clone());
                return Ok(snap);
            }
            Err(err) => {
                let mut updates = state.updates.lock().unwrap();
                updates.mark_failed(err.to_string());
                let snap = updates.snapshot();
                let _ = app.emit("desktop://update-status", snap.clone());
                return Err(err.to_string());
            }
        };

        // The release may have changed since the user approved the update.
        // Display the new candidate instead of silently installing a different version.
        if selected_version.as_deref() != Some(found.version.as_str()) {
            let mut updates = state.updates.lock().unwrap();
            let info = UpdateInfo {
                version: found.version.clone(),
                release_notes: found.body.clone().unwrap_or_default(),
                published_at: found.date.map(|date| date.to_string()),
                channel: updates.snapshot().channel,
            };
            if let Err(err) = updates.mark_available(info) {
                updates.mark_failed(err.to_string());
            }
            let snap = updates.snapshot();
            let _ = app.emit("desktop://update-status", snap.clone());
            return Ok(snap);
        }

        let chunk_state = Arc::clone(&state);
        let chunk_app = app.clone();
        let verify_state = Arc::clone(&state);
        let verify_app = app.clone();

        let bytes = match found
            .download(
                move |chunk_length, content_length| {
                    let mut updates = chunk_state.updates.lock().unwrap();
                    let next_downloaded = updates.snapshot().downloaded_bytes + chunk_length as u64;
                    updates.record_download_progress(next_downloaded, content_length);
                    let _ = chunk_app.emit("desktop://update-status", updates.snapshot());
                },
                move || {
                    let mut updates = verify_state.updates.lock().unwrap();
                    updates.mark_verifying();
                    let _ = verify_app.emit("desktop://update-status", updates.snapshot());
                },
            )
            .await
        {
            Ok(bytes) => bytes,
            Err(err) => {
                let mut updates = state.updates.lock().unwrap();
                updates.mark_failed(err.to_string());
                let snap = updates.snapshot();
                let _ = app.emit("desktop://update-status", snap.clone());
                return Err(err.to_string());
            }
        };

        {
            let mut updates = state.updates.lock().unwrap();
            updates.mark_ready_to_install();
            let _ = app.emit("desktop://update-status", updates.snapshot());
        }

        // 安全交接：保存设置、停止后台同步并释放 SQLite 文件句柄后再执行覆盖安装
        let prev_scope = state.active_scope();
        {
            let settings = state.settings.lock().unwrap().clone();
            let _ = state.settings_store.save_settings(&settings);
            let _commit = state.sync_commit.lock().unwrap();
            state.cancel_mail_sync_locked();
            *state.db.lock().unwrap() = None;
        }

        {
            let mut updates = state.updates.lock().unwrap();
            updates.mark_installing();
            let _ = app.emit("desktop://update-status", updates.snapshot());
        }

        match found.install(bytes) {
            Ok(()) => {
                let mut updates = state.updates.lock().unwrap();
                updates.mark_restarting();
                let snap = updates.snapshot();
                let _ = app.emit("desktop://update-status", snap.clone());
                drop(updates);
                #[cfg(target_os = "windows")]
                {
                    Ok(snap)
                }
                #[cfg(not(target_os = "windows"))]
                {
                    app.restart();
                }
            }
            Err(err) => {
                // 安装失败时恢复原来的本地数据库与后台同步，避免客户端陷入无缓存状态
                if let Some(scope) = prev_scope
                    && state.ensure_scope_db(&scope).is_ok()
                {
                    spawn_background_mail_sync(Arc::clone(&*state), None, false);
                }
                let mut updates = state.updates.lock().unwrap();
                updates.mark_failed(err.to_string());
                let snap = updates.snapshot();
                let _ = app.emit("desktop://update-status", snap.clone());
                Err(err.to_string())
            }
        }
    }
}

#[tauri::command]
fn desktop_restart_app(app: AppHandle) {
    app.restart();
}

#[tauri::command]
fn desktop_about_info(state: State<'_, Arc<DesktopRuntime>>) -> DesktopAboutInfo {
    let schema_version = state
        .db
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|(_, db)| db.schema_version().ok())
        .unwrap_or(1);
    DesktopAboutInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        schema_version,
        api_version: "1".to_string(),
        repository_url: "https://github.com/KevinLaucn/GetRich".to_string(),
    }
}

fn restore_main_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let window = app.get_webview_window("main")?;
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    Some(window)
}

fn activate_notification(app: &AppHandle, event_id: &str) {
    if let Some(window) = restore_main_window(app) {
        // The original session owns the route. Never navigate to a path taken
        // from the operating system's action data.
        let _ = window.emit("desktop://notification-click", event_id);
    }
}

#[cfg(windows)]
fn submit_native(app: &AppHandle, payload: &NativeNotificationPayload) -> Result<(), String> {
    use tauri_winrt_notification::{HSTRING, Sound, Toast};
    use windows::UI::Notifications::{NotificationSetting, ToastNotificationManager};

    // The Tauri plugin's tracked Windows path returns as soon as it starts a
    // thread, swallowing WinRT errors. Use the same underlying toast API so
    // the webview can fall back only on a definite rejection.
    let app_id = &app.config().identifier;
    let setting =
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id.as_str()))
            .and_then(|notifier| notifier.Setting())
            .map_err(|e| e.to_string())?;
    if setting != NotificationSetting::Enabled {
        return Err("Windows notifications disabled".into());
    }
    let handle = app.clone();
    let event_id = payload.event_id.clone();
    let mut toast = Toast::new(app_id)
        .title(&payload.title)
        .sound(payload.sound.then_some(Sound::Default))
        .on_activated(move |_| {
            activate_notification(&handle, &event_id);
            Ok(())
        });
    toast = match payload.body.split_once('\n') {
        Some((subject, preview)) => toast.text1(subject).text2(preview),
        None => toast.text1(&payload.body),
    };
    toast.show().map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn submit_native(app: &AppHandle, payload: &NativeNotificationPayload) -> Result<(), String> {
    app.notification()
        .builder()
        .extra("eventId", &payload.event_id)
        .title(&payload.title)
        .body(&payload.body)
        .show()
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn desktop_notify_native(
    app: AppHandle,
    state: State<'_, Arc<DesktopRuntime>>,
    payload: NativeNotificationPayload,
) -> Result<bool, String> {
    let runtime = Arc::clone(state.inner());
    let scope = runtime.active_scope();
    tokio::task::spawn_blocking(move || {
        let mut deduper = runtime.deduper.lock().unwrap();
        if runtime.active_scope() != scope {
            return Err("Desktop account changed".to_string());
        }
        let focused = app
            .get_webview_window("main")
            .and_then(|w| w.is_focused().ok())
            .unwrap_or(false);
        let key = format!(
            "{}:{}",
            scope.as_deref().unwrap_or_default(),
            payload.event_id
        );
        let decision = deduper.deliver(&key, focused && !payload.test, || {
            submit_native(&app, &payload)
        })?;
        // Only the focus race calls for an in-app card. A duplicate has
        // already been handled by the first delivery.
        Ok(decision != DesktopNotificationDecision::SkipForegroundFocused)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    let runtime =
        Arc::new(DesktopRuntime::init().expect("Failed to initialize GetRich desktop runtime"));
    let runtime_for_setup = Arc::clone(&runtime);
    let runtime_for_window = Arc::clone(&runtime);

    tauri::Builder::default()
        .manage(runtime)
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            #[cfg(not(windows))]
            let handle = app.handle().clone();
            #[cfg(not(windows))]
            app.notification().on_action(move |action| {
                if action.action_id() != "tap" {
                    return;
                }
                let Some(id) = action
                    .notification()
                    .and_then(|item| item.extra().get("eventId"))
                    .and_then(serde_json::Value::as_str)
                else {
                    return;
                };
                activate_notification(&handle, id);
            })?;
            let mail_runtime = Arc::clone(&runtime_for_setup);
            let cache_runtime_startup = Arc::clone(&runtime_for_setup);
            spawn_background_cache_eviction(cache_runtime_startup, false);
            let cache_runtime_periodic = Arc::clone(&runtime_for_setup);
            tauri::async_runtime::spawn(async move {
                loop {
                    // Check wall clock every 15 minutes so 24h runs and sleep/wake jumps converge promptly.
                    tokio::time::sleep(std::time::Duration::from_secs(900)).await;
                    spawn_background_cache_eviction(Arc::clone(&cache_runtime_periodic), false);
                }
            });
            tauri::async_runtime::spawn(async move {
                loop {
                    // Runs in the native process even when the WebView is
                    // minimized to the tray or its timers are suspended.
                    tokio::time::sleep(std::time::Duration::from_secs(45)).await;
                    spawn_background_mail_sync(Arc::clone(&mail_runtime), None, false);
                }
            });
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(debug_assertions)]
                if std::env::var("GETRICH_DESKTOP_DEVTOOLS").as_deref() == Ok("1") {
                    window.open_devtools();
                }
                let settings = runtime_for_setup.settings.lock().unwrap().clone();
                if settings.restore_window_on_startup {
                    let ws = runtime_for_setup.settings_store.load_window_state();
                    let _ = window.set_size(PhysicalSize::new(ws.width, ws.height));
                    if let (Some(x), Some(y)) = (ws.x, ws.y) {
                        let _ = window.set_position(PhysicalPosition::new(x, y));
                    }
                    if ws.maximized {
                        let _ = window.maximize();
                    }
                }
            }

            let open_item = MenuItem::with_id(app, "open", "打开 GetRich", true, None::<&str>)?;
            let check_update_item =
                MenuItem::with_id(app, "check_update", "检查更新", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "settings", "打开设置", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出应用", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[&open_item, &check_update_item, &settings_item, &quit_item],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("GetRich · 搞钱办")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        restore_main_window(app);
                    }
                    "check_update" => {
                        let _ = app.emit("desktop://tray-action", "check_update");
                        restore_main_window(app);
                    }
                    "settings" => {
                        let _ = app.emit("desktop://tray-action", "open_settings");
                        restore_main_window(app);
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        restore_main_window(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(move |window, event| {
            if let WindowEvent::Focused(true) = event {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                let last_check = runtime_for_window
                    .last_eviction_check_epoch
                    .load(Ordering::Relaxed);
                if now.saturating_sub(last_check) >= 60 {
                    runtime_for_window
                        .last_eviction_check_epoch
                        .store(now, Ordering::Relaxed);
                    spawn_background_cache_eviction(Arc::clone(&runtime_for_window), false);
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let size = window.outer_size().ok();
                let pos = window.outer_position().ok();
                let maximized = window.is_maximized().unwrap_or(false);
                if let Some(sz) = size {
                    let _ = runtime_for_window
                        .settings_store
                        .save_window_state(&WindowState {
                            width: sz.width,
                            height: sz.height,
                            x: pos.map(|p| p.x),
                            y: pos.map(|p| p.y),
                            maximized,
                        });
                }
                let minimize_to_tray = runtime_for_window
                    .settings
                    .lock()
                    .unwrap()
                    .minimize_to_tray_on_close;
                if minimize_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            desktop_bootstrap_state,
            desktop_connect_server,
            desktop_sign_in_complete,
            desktop_restore_session,
            desktop_sign_out,
            desktop_http_request,
            desktop_http_binary_request,
            desktop_begin_mail_attachment_upload,
            desktop_cancel_mail_attachment_upload,
            desktop_http_upload_binary,
            desktop_vault_http_request,
            desktop_begin_vault_icons,
            desktop_cancel_vault_icons,
            desktop_vault_site_icons,
            desktop_cache_put,
            desktop_cache_get,
            desktop_cache_delete,
            desktop_search_index_upsert,
            desktop_search_index_upsert_batch,
            desktop_mail_inbox_local,
            desktop_mail_thread_local,
            desktop_mail_message_local,
            desktop_trigger_mail_sync,
            desktop_local_search,
            desktop_storage_stats,
            desktop_read_attachment_cache,
            desktop_mail_export_session,
            desktop_export_mail_attachment,
            desktop_write_attachment_cache,
            desktop_clear_attachments,
            desktop_clear_rebuildable_cache,
            desktop_backup_database,
            desktop_open_install_dir,
            desktop_open_data_dir,
            desktop_open_external_url,
            desktop_get_settings,
            desktop_save_settings,
            desktop_sync_status,
            desktop_set_sync_mode,
            desktop_update_status,
            desktop_check_updates,
            desktop_download_and_install_update,
            desktop_restart_app,
            desktop_about_info,
            desktop_notify_native,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GetRich desktop application");
}
