pub mod attachment_quota;
pub mod auth;
pub mod mail_exports;
pub mod network;
pub mod notifications;
pub mod paths;
pub mod search;
pub mod settings;
pub mod storage;
pub mod sync;

pub use auth::{
    AccountHistoryEntry, CredentialStore, DesktopAuthManager, InMemoryCredentialStore,
    KeyringCredentialStore, ServerHistoryEntry, normalize_server_url,
};
pub use network::{
    CapabilityCheckResult, DesktopHttpClient, DesktopHttpRequest, DesktopHttpResponse,
    ServerCapabilities,
};
pub use notifications::{DesktopNotificationDecision, DesktopNotificationDeduper};
pub use paths::{
    DesktopPaths, MIN_DATA_DISK_BYTES, MIN_INSTALL_DISK_BYTES, PathError, StorageStats,
    account_scope_hash, available_disk_space, migrate_legacy_data_if_needed, safe_resolve_under,
    validate_candidate_path, validate_install_and_data_paths,
};
pub use search::{
    LocalSearchHit, LocalSearchItem, search_local, upsert_search_item, upsert_search_items_batch,
};
pub use settings::{DesktopSettings, DesktopSettingsStore, WindowState};
pub use storage::{
    ATTACHMENT_EVICTION_INTERVAL_SECS, CacheSummary, DesktopMailSyncAttachment,
    DesktopMailSyncContact, DesktopMailSyncItemPayload, LocalDatabase, MailSyncCheckpoint,
    MailSyncStats, PendingOperation, SyncCursor, rebuild_database_if_corrupt,
};
pub use sync::{SyncController, SyncHistoryRange, SyncMode, SyncPhase, SyncStatusSnapshot};
