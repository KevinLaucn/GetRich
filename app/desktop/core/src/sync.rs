use crate::storage::DesktopMailSyncItemPayload;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Native projections intentionally tolerate additive server fields and the
/// legacy cached-message identity, but may not turn malformed success
/// responses into an empty account list or a repeating page.
pub fn decode_mail_account_ids(body: &str) -> Result<Vec<String>, String> {
    #[derive(Deserialize)]
    struct Account {
        id: String,
    }
    #[derive(Deserialize)]
    struct Accounts {
        accounts: Vec<Account>,
    }
    let accounts: Accounts =
        serde_json::from_str(body).map_err(|_| "邮箱账号响应格式无效".to_owned())?;
    if accounts
        .accounts
        .iter()
        .any(|account| account.id.trim().is_empty())
    {
        return Err("邮箱账号响应格式无效".to_owned());
    }
    Ok(accounts
        .accounts
        .into_iter()
        .map(|account| account.id)
        .collect())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMailSyncPage {
    pub archive_ready: bool,
    pub server_time: String,
    pub has_more: bool,
    pub next_cursor_ts: Option<String>,
    pub next_cursor_id: Option<String>,
    pub items: Vec<DesktopMailSyncItemPayload>,
}

pub fn decode_mail_sync_page(
    body: &str,
    requested_cursor_ts: Option<&str>,
    requested_cursor_id: Option<&str>,
) -> Result<DesktopMailSyncPage, String> {
    let invalid = || "邮件同步响应格式无效".to_owned();
    let page: DesktopMailSyncPage = serde_json::from_str(body).map_err(|_| invalid())?;
    DateTime::parse_from_rfc3339(&page.server_time).map_err(|_| invalid())?;
    if page.has_more {
        let (Some(ts), Some(id)) = (&page.next_cursor_ts, &page.next_cursor_id) else {
            return Err(invalid());
        };
        let next = DateTime::parse_from_rfc3339(ts).map_err(|_| invalid())?;
        if id.trim().is_empty()
            || (requested_cursor_id == Some(id.as_str())
                && requested_cursor_ts
                    .and_then(|previous| DateTime::parse_from_rfc3339(previous).ok())
                    .is_some_and(|previous| previous == next))
        {
            return Err(invalid());
        }
    }
    Ok(page)
}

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

#[cfg(test)]
mod contract_tests {
    use super::*;

    #[test]
    fn native_account_list_rejects_malformed_success_instead_of_dropping_accounts() {
        assert!(
            decode_mail_account_ids(r#"{"accounts":[]}"#)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            decode_mail_account_ids(
                r#"{"accounts":[{"id":"mailbox-a","email":"fixture@example.test","futureField":1}]}"#
            )
            .unwrap(),
            vec!["mailbox-a".to_owned()]
        );
        for invalid in [
            "{}",
            r#"{"accounts":null}"#,
            r#"{"accounts":[{"id":"mailbox-a"},{"id":17}]}"#,
            r#"{"accounts":[{"id":"mailbox-a"},{}]}"#,
            r#"{"accounts":[{"id":""}]}"#,
        ] {
            assert!(decode_mail_account_ids(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn native_sync_page_validates_cursor_before_sqlite_checkpoint_update() {
        let response = |has_more, ts, id| {
            serde_json::json!({
                "archiveReady": true,
                "serverTime": "2026-12-28T00:00:00Z",
                "hasMore": has_more,
                "nextCursorTs": ts,
                "nextCursorId": id,
                "items": [],
                "futureField": "compatible"
            })
            .to_string()
        };
        let timestamp = "2026-12-27T00:00:00Z";
        let id = "c360ad8e-114d-4e06-8072-066f6c4a64fe";
        let valid = response(true, Some(timestamp), Some(id));
        assert!(decode_mail_sync_page(&valid, None, None).is_ok());
        assert!(
            decode_mail_sync_page(&valid, Some("2026-12-27T08:00:00+08:00"), Some(id)).is_err(),
            "a repeated cursor must not advance or reset a durable checkpoint"
        );
        for invalid in [
            response(true, None, None),
            response(true, Some(timestamp), None),
            response(true, None, Some(id)),
            response(true, Some("not-a-time"), Some(id)),
            response(true, Some(timestamp), Some("")),
        ] {
            assert!(decode_mail_sync_page(&invalid, None, None).is_err());
        }
        assert!(decode_mail_sync_page(&response(false, None, None), None, None).is_ok());
        assert!(
            decode_mail_sync_page(
                &valid.replace("2026-12-28T00:00:00Z", "invalid"),
                None,
                None
            )
            .is_err()
        );
    }
}
