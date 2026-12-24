use chrono::Utc;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncMode {
    Smart,
    FullOffline,
    OnDemand,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncHistoryRange {
    Days30,
    Days90,
    Days180,
    All,
}

impl SyncHistoryRange {
    pub fn as_key(self) -> &'static str {
        match self {
            Self::Days30 => "days30",
            Self::Days90 => "days90",
            Self::Days180 => "days180",
            Self::All => "all",
        }
    }

    pub fn days(self) -> Option<i64> {
        match self {
            Self::Days30 => Some(30),
            Self::Days90 => Some(90),
            Self::Days180 => Some(180),
            Self::All => None,
        }
    }

    pub fn since_rfc3339(self) -> Option<String> {
        self.since_boundary().map(|(text, _)| text)
    }

    /// Return one shared cutoff for the server backfill and local delta insert policy.
    pub fn since_boundary(self) -> Option<(String, u64)> {
        self.days().map(|d| {
            let cutoff = Utc::now() - chrono::Duration::days(d);
            (
                cutoff.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                cutoff.timestamp().max(0) as u64,
            )
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncPhase {
    Idle,
    InitialBootstrap,
    BackgroundSyncing,
    Paused,
    Completed,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatusSnapshot {
    pub phase: SyncPhase,
    pub mode: SyncMode,
    pub history_range: SyncHistoryRange,
    pub synced_items: u64,
    pub synced_threads: u64,
    pub synced_bodies: u64,
    pub total_items: Option<u64>,
    pub coverage_from: Option<String>,
    pub coverage_to: Option<String>,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
    pub active_account_id: Option<String>,
}

pub struct SyncController {
    snapshot: SyncStatusSnapshot,
}

impl SyncController {
    pub fn new(mode: SyncMode, history_range: SyncHistoryRange) -> Self {
        Self {
            snapshot: SyncStatusSnapshot {
                phase: SyncPhase::Idle,
                mode,
                history_range,
                synced_items: 0,
                synced_threads: 0,
                synced_bodies: 0,
                total_items: None,
                coverage_from: None,
                coverage_to: None,
                last_synced_at: None,
                last_error: None,
                active_account_id: None,
            },
        }
    }

    pub fn snapshot(&self) -> SyncStatusSnapshot {
        self.snapshot.clone()
    }

    pub fn set_active_account_id(&mut self, account_id: Option<String>) {
        self.snapshot.active_account_id = account_id;
    }

    pub fn apply_persisted_stats(
        &mut self,
        synced_threads: u64,
        synced_bodies: u64,
        coverage_from: Option<String>,
        coverage_to: Option<String>,
        last_synced_at: Option<String>,
    ) {
        self.snapshot.synced_items = synced_threads;
        self.snapshot.synced_threads = synced_threads;
        self.snapshot.synced_bodies = synced_bodies;
        self.snapshot.coverage_from = coverage_from;
        self.snapshot.coverage_to = coverage_to;
        if last_synced_at.is_some() {
            self.snapshot.last_synced_at = last_synced_at;
        }
    }

    pub fn begin_bootstrap(&mut self) {
        self.snapshot.phase = SyncPhase::InitialBootstrap;
        self.snapshot.last_error = None;
    }

    pub fn begin_background(&mut self, total_items: Option<u64>) {
        self.snapshot.phase = SyncPhase::BackgroundSyncing;
        self.snapshot.total_items = total_items;
        self.snapshot.last_error = None;
    }

    pub fn record_progress(&mut self, synced_items: u64) {
        self.snapshot.synced_items = synced_items;
        self.snapshot.synced_threads = synced_items;
    }

    pub fn pause(&mut self) {
        self.snapshot.phase = SyncPhase::Paused;
    }

    pub fn complete(&mut self) {
        self.snapshot.phase = SyncPhase::Completed;
        self.snapshot.last_synced_at = Some(Utc::now().to_rfc3339());
        self.snapshot.last_error = None;
    }

    pub fn fail(&mut self, reason: impl Into<String>) {
        self.snapshot.phase = SyncPhase::Error;
        self.snapshot.last_error = Some(reason.into());
    }
}
