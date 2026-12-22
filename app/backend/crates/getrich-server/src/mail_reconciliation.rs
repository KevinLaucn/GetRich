use chrono::{DateTime, Duration, Utc};
use futures::{StreamExt, stream};
use getrich_db::{
    mail_archive::{MailArchiveBodyFill, MailArchiveStore},
    nylas_bindings::{PostgresNylasStore, StoredNylasAccount},
    pool::DbError,
};
use getrich_integrations::nylas::{
    CORROBORATE_MESSAGE_ABSENCE, NylasClient, NylasError, NylasSettings,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::Arc;
use uuid::Uuid;

pub type WebhookHealthCache = Arc<tokio::sync::Mutex<Option<(DateTime<Utc>, bool)>>>;

/// Uses the original archive checkpoint and the same database lease as Node.
/// No message is evicted solely because a paginated listing omitted it.
#[derive(Clone)]
pub struct MailReconciliation {
    pub archive: MailArchiveStore,
    pub accounts: PostgresNylasStore,
    pub client: NylasClient,
    pub settings: NylasSettings,
    pub webhook_destination: Option<String>,
    pub webhook_health: WebhookHealthCache,
    pub infra: Option<Arc<getrich_infra::InfraRuntime>>,
    pub archive_dirty: bool,
}

#[derive(Debug)]
enum ReconcileError {
    Provider(NylasError),
    Storage,
}
impl From<DbError> for ReconcileError {
    fn from(_: DbError) -> Self {
        Self::Storage
    }
}
impl From<NylasError> for ReconcileError {
    fn from(error: NylasError) -> Self {
        Self::Provider(error)
    }
}

fn invalid() -> ReconcileError {
    NylasError::new("invalid_response", None).into()
}

fn rows(page: &Value) -> Result<&[Value], ReconcileError> {
    page.get("data")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(invalid)
}

fn valid_ref(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 1024 && !s.contains('\0'))
}

fn next_cursor(page: &Value, current: Option<&str>) -> Result<Option<String>, ReconcileError> {
    match page.get("next_cursor") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) if Some(s.as_str()) == current => {
            Err(NylasError::new("mail_cursor_expired", None).into())
        }
        Some(Value::String(s)) if s.len() <= 8192 => Ok(Some(s.clone())),
        _ => Err(invalid()),
    }
}

// Bound both the checkpoint and loops that alternate provider cursors.
fn remember_cursor(cp: &mut Value, next: Option<&str>) -> Result<(), ReconcileError> {
    let Some(next) = next else {
        clear(cp, &["cursorHistory", "folderPages", "cursorResets"]);
        return Ok(());
    };
    let digest = format!("{:x}", Sha256::digest(next.as_bytes()));
    let pages = cp["folderPages"].as_u64().unwrap_or(0);
    let mut history = cp["cursorHistory"].as_array().cloned().unwrap_or_default();
    if pages >= 50_000
        || history
            .iter()
            .any(|cursor| cursor.as_str() == Some(&digest))
    {
        return Err(NylasError::new("mail_cursor_expired", None).into());
    }
    if history.len() >= 128 {
        history.remove(0);
    }
    history.push(json!(digest));
    cp["cursorHistory"] = json!(history);
    cp["folderPages"] = json!(pages + 1);
    Ok(())
}

fn defer_bad_row(cp: &mut Value) {
    cp["unresolvedRows"] = json!(cp["unresolvedRows"].as_u64().unwrap_or(0).saturating_add(1));
}

fn bad_body_should_skip(cp: &Value, id: &str, now: DateTime<Utc>) -> bool {
    let Some(entry) = cp.get("badBodies").and_then(|m| m.get(id)) else {
        return false;
    };
    if let Some(requested) = cp["manualRequestedAt"].as_str() {
        // An explicit repair can probe a quarantined ID once per request.
        return entry["lastManualAttemptAt"].as_str() == Some(requested);
    }
    entry["manual"] == true || time(entry, "nextRetryAt").is_some_and(|next| now < next)
}

fn quarantine_bad_body(cp: &mut Value, id: &str, now: DateTime<Utc>) {
    let mut map = cp
        .get("badBodies")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let prev = map.get(id);
    let attempts = prev
        .and_then(|v| v["attempts"].as_u64())
        .unwrap_or(0)
        .saturating_add(1);
    let first_seen = prev
        .and_then(|v| v.get("firstSeenAt").cloned())
        .unwrap_or_else(|| json!(now));
    let last_manual = cp
        .get("manualRequestedAt")
        .cloned()
        .or_else(|| prev.and_then(|entry| entry.get("lastManualAttemptAt").cloned()));
    let manual = attempts >= 8;
    let backoff = (15 * (1i64 << (attempts - 1).min(12))).min(86_400);
    if !map.contains_key(id)
        && map.len() >= 500
        && let Some(evict) = map
            .iter()
            .find(|(_, v)| v["manual"] == true)
            .or_else(|| map.iter().next())
            .map(|(k, _)| k.clone())
    {
        map.remove(&evict);
    }
    map.insert(
        id.to_owned(),
        json!({
            "attempts": attempts,
            "firstSeenAt": first_seen,
            "lastError": "invalid_response",
            "manual": manual,
            "lastManualAttemptAt": last_manual,
            "nextRetryAt": now + Duration::seconds(backoff),
        }),
    );
    cp["badBodies"] = Value::Object(map);
}

fn clear_bad_body(cp: &mut Value, id: &str) {
    let Some(map) = cp.get_mut("badBodies").and_then(Value::as_object_mut) else {
        return;
    };
    map.remove(id);
    if map.is_empty() {
        clear(cp, &["badBodies"]);
    }
}

fn is_invalid_record(error: &ReconcileError) -> bool {
    matches!(error, ReconcileError::Provider(e) if e.code == "invalid_response")
}

// These errors came from a GET for one known ID, not from the list endpoint.
// A grant-wide rate limit or auth failure must still stop the mailbox attempt.
fn deferable_detail(error: &ReconcileError) -> bool {
    matches!(error, ReconcileError::Provider(e) if !e.mail_read_transport_failure() && matches!(e.code,
        "provider_unavailable" | "provider_rejected" | "invalid_response"))
}

fn needs_mailbox_backoff(error: &ReconcileError) -> bool {
    matches!(error, ReconcileError::Storage)
        || matches!(error, ReconcileError::Provider(e)
            if matches!(e.code, "provider_auth" | "provider_limit") || e.mail_read_transport_failure())
}

const DEFERRED_MESSAGES: &str = "deferredMessages";

fn deferred_messages(cp: &Value) -> impl Iterator<Item = (&str, &Value)> {
    cp[DEFERRED_MESSAGES]
        .as_object()
        .into_iter()
        .flat_map(|map| map.iter().map(|(id, entry)| (id.as_str(), entry)))
}

fn retry_after(error: &NylasError, now: DateTime<Utc>) -> i64 {
    let Some(value) = error
        .retry_after
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return 0;
    };
    if value.bytes().all(|b| b.is_ascii_digit()) {
        // Avoid unrepresentable wall-clock values without treating an
        // overflowing valid delay as permission to retry immediately.
        return value
            .parse::<i64>()
            .unwrap_or(i64::MAX)
            .min((DateTime::<Utc>::MAX_UTC - now).num_seconds());
    }
    DateTime::parse_from_rfc2822(value)
        .map(|at| {
            let millis = (at.with_timezone(&Utc) - now).num_milliseconds();
            millis.saturating_add(999).max(0) / 1_000
        })
        .unwrap_or(0)
}

fn record_deferred(
    cp: &mut Value,
    id: &str,
    error: ReconcileError,
    now: DateTime<Utc>,
    omitted_at: Option<DateTime<Utc>>,
) -> Result<(), ReconcileError> {
    if !deferable_detail(&error) {
        return Err(error);
    }
    let ReconcileError::Provider(error) = error else {
        unreachable!("deferable_detail only accepts provider errors");
    };
    if cp[DEFERRED_MESSAGES].is_null() {
        cp[DEFERRED_MESSAGES] = json!({});
    }
    let map = cp[DEFERRED_MESSAGES].as_object_mut().ok_or_else(invalid)?;
    if !map.contains_key(id) && map.len() >= 500 {
        // Never evict a ref merely to advance a cursor. Apply backpressure only
        // when a provider incident has filled the independent retry backlog.
        return Err(error.into());
    }
    let previous = map.get(id);
    let attempts = previous
        .and_then(|entry| entry["attempts"].as_u64())
        .unwrap_or(0)
        .saturating_add(1);
    let wait = (15 * (1i64 << (attempts - 1).min(11)))
        .min(21_600)
        .max(retry_after(&error, now));
    let first_seen = previous
        .and_then(|entry| time(entry, "firstDeferredAt"))
        .unwrap_or(now);
    let listed = previous.and_then(|entry| time(entry, "lastListedAt"));
    let missing = previous.and_then(|entry| time(entry, "missingSince"));
    map.insert(
        id.to_owned(),
        json!({
            "attempts": attempts,
            "nextRetryAt": now + Duration::seconds(wait),
            "omittedAt": omitted_at,
            "firstDeferredAt": first_seen,
            "lastListedAt": listed,
            "missingSince": missing,
        }),
    );
    Ok(())
}

fn clear_deferred(cp: &mut Value, id: &str) {
    if let Some(map) = cp.get_mut(DEFERRED_MESSAGES).and_then(Value::as_object_mut) {
        map.remove(id);
        if map.is_empty() {
            clear(cp, &[DEFERRED_MESSAGES]);
        }
    }
}

// Fresh positive listing evidence revokes an older absence check.
fn already_deferred(cp: &mut Value, id: &str, listed: Option<DateTime<Utc>>) -> bool {
    let Some(entry) = cp
        .get_mut(DEFERRED_MESSAGES)
        .and_then(|map| map.get_mut(id))
    else {
        return false;
    };
    if let Some(listed) = listed {
        entry["lastListedAt"] = json!(listed);
        clear(entry, &["omittedAt", "missingSince"]);
    }
    true
}

fn needs_absence_proof(cp: &Value) -> bool {
    deferred_messages(cp).any(|(_, entry)| {
        time(entry, "omittedAt").is_none() && time(entry, "missingSince").is_some()
    })
}

fn restart_listing(cp: &mut Value, now: DateTime<Utc>) {
    clear(
        cp,
        &[
            "cursor",
            "cursorHistory",
            "folderPages",
            "cursorResets",
            "unresolvedRows",
            "folders",
            "repairRefs",
            "repairNextCursor",
            "reconcileAfter",
        ],
    );
    cp["phase"] = json!("listing");
    cp["folderIndex"] = json!(0);
    cp["runStartedAt"] = json!(now);
}

// A detail 404 plus a full listing started *after* that 404 can now support
// absence verification; partial walks and scans that listed the ID cannot.
fn add_absence_evidence(cp: &mut Value, sweep: DateTime<Utc>, now: DateTime<Utc>) -> bool {
    let Some(entries) = cp.get_mut(DEFERRED_MESSAGES).and_then(Value::as_object_mut) else {
        return false;
    };
    let mut restart = false;
    for entry in entries.values_mut() {
        let Some(missing) = time(entry, "missingSince") else {
            continue;
        };
        if time(entry, "omittedAt").is_some() {
            continue;
        }
        if missing > sweep {
            restart = true;
        } else if time(entry, "lastListedAt").is_none_or(|last| last < sweep) {
            entry["omittedAt"] = json!(sweep);
            entry["nextRetryAt"] = json!(now);
        }
    }
    restart
}

fn wait_for_deferred(cp: &mut Value, now: DateTime<Utc>) {
    let next = deferred_messages(cp)
        .filter_map(|(_, entry)| time(entry, "nextRetryAt"))
        .min();
    if let Some(next) = next {
        cp["state"] = json!("retrying");
        cp["error"] = json!("provider_unavailable");
        // Keep the completed cursor and existing sweep ID, but do not certify
        // complete coverage while a message detail remains unresolved.
        cp["nextAt"] = json!(next.min(now + Duration::seconds(HISTORY_HEAD_POLL_SECONDS)));
    }
}

fn time(cp: &Value, key: &str) -> Option<DateTime<Utc>> {
    Some(
        DateTime::parse_from_rfc3339(cp[key].as_str()?)
            .ok()?
            .with_timezone(&Utc),
    )
}

fn clear(cp: &mut Value, keys: &[&str]) {
    if let Some(fields) = cp.as_object_mut() {
        for key in keys {
            fields.remove(*key);
        }
    }
}

const HISTORY_HEAD_POLL_SECONDS: i64 = 30;

fn history_mode(cp: &Value) -> bool {
    matches!(cp["mode"].as_str(), Some("full" | "repair"))
}

fn history_head_due(cp: &Value, now: DateTime<Utc>) -> bool {
    history_mode(cp)
        && cp["historyHeadYield"] != true
        && time(cp, "historyHeadNextAt").is_some_and(|next| now >= next)
}

fn new_history_head(cp: &Value, now: DateTime<Utc>) -> Value {
    // Poll just the moving head; URL pagination for the historical run remains
    // independent. Overlap to cover coarse provider time and delayed indexing.
    let lower = time(cp, "historyHeadWatermark")
        .or_else(|| time(cp, "runStartedAt"))
        .unwrap_or(now)
        - Duration::minutes(5);
    json!({
        "mode": "incremental",
        "phase": "listing",
        "folderIndex": 0,
        "runStartedAt": now,
        "receivedAfter": lower.timestamp().max(1),
        "state": "running",
    })
}

fn begin(cp: &mut Value, now: DateTime<Utc>) {
    if cp["mode"].is_string() {
        return;
    }
    let full = time(cp, "lastFullAt");
    let mode = if cp["requireFullRetry"] == true
        || needs_absence_proof(cp)
        || full.is_none_or(|t| now - t >= Duration::days(1))
    {
        "full"
    } else if time(cp, "lastRepairAt")
        .or(full)
        .is_some_and(|t| now - t >= Duration::hours(1))
    {
        "repair"
    } else {
        "incremental"
    };
    cp["mode"] = json!(mode);
    cp["runStartedAt"] = json!(now);
    if mode == "incremental" {
        cp["receivedAfter"] = json!(
            time(cp, "lastRunAt")
                .and_then(|t| t.checked_sub_signed(Duration::days(1)))
                .map_or(1, |t| t.timestamp().max(1))
        );
    }
    clear(
        cp,
        &[
            "unresolvedRows",
            "cursorHistory",
            "folderPages",
            "cursorResets",
        ],
    );
    cp["folderIndex"] = json!(0);
    cp["phase"] = json!("listing");
}

fn finish(cp: &mut Value, now: DateTime<Utc>, delay: Duration) {
    let full = cp["mode"] == "full";
    let repair = cp["mode"] == "repair";
    let incomplete = cp["unresolvedRows"].as_u64().unwrap_or(0) != 0;
    let pending_details = deferred_messages(cp).next().is_some();
    let manual_bad_bodies = cp["manualRequestedAt"].is_string()
        && cp["badBodies"]
            .as_object()
            .is_some_and(|bad| !bad.is_empty());
    if incomplete {
        // Keep good rows visible, never publish incomplete coverage as success,
        // never sweep unseen records, and retry even without user intervention.
        cp["requireFullRetry"] = json!(true);
        cp["state"] = json!("retrying");
        cp["error"] = json!("invalid_response");
        cp["nextAt"] = json!(now + Duration::minutes(5));
    } else {
        clear(cp, &["requireFullRetry", "unresolvedRows", "error"]);
        if !pending_details && !manual_bad_bodies {
            cp["lastSyncedAt"] = json!(now);
            if cp["lastCompletedAt"].is_null() && (full || cp["lastFullAt"].is_string()) {
                cp["lastCompletedAt"] = json!(now);
            }
        }
        if full {
            cp["lastFullAt"] = json!(now);
        }
        if full || repair {
            cp["lastRepairAt"] = json!(now);
        }
        if !pending_details && !manual_bad_bodies && cp["manualRequestedAt"].is_string() {
            cp["lastManualCompletedAt"] = json!(now);
            clear(cp, &["manualRequestedAt"]);
        }
        if !repair {
            cp["lastRunAt"] = cp["runStartedAt"].clone();
        }
        if manual_bad_bodies {
            // An explicit attempt ends here, but unreadable bodies are not a
            // completed repair and can be tried again with a new request.
            clear(cp, &["manualRequestedAt"]);
            cp["state"] = json!("retrying");
            cp["error"] = json!("invalid_response");
        } else if pending_details {
            // Pagination coverage is durable, so move the incremental
            // watermark forward. A body retry is not a completed sync.
            cp["state"] = json!("retrying");
            cp["error"] = json!("provider_unavailable");
        } else {
            cp["state"] = json!("complete");
        }
        cp["nextAt"] = json!(now + delay);
    }
    clear(
        cp,
        &[
            "mode",
            "folders",
            "folderIndex",
            "cursor",
            "cursorHistory",
            "folderPages",
            "cursorResets",
            "runStartedAt",
            "receivedAfter",
            "phase",
            "repairRefs",
            "repairNextCursor",
            "reconcileAfter",
            "finishedAt",
        ],
    );
}

fn postpone(cp: &mut Value, error: ReconcileError, now: DateTime<Utc>) {
    let transport = matches!(&error, ReconcileError::Provider(e)
        if e.mail_read_transport_failure() && e.retry_after.is_none());
    if transport {
        cp["mailTransportFailedAt"] = json!(now);
    } else {
        clear(cp, &["mailTransportFailedAt"]);
    }
    let (code, wait) = match error {
        ReconcileError::Provider(e) => {
            let code = match e.code {
                "provider_auth"
                | "provider_limit"
                | "provider_rejected"
                | "provider_unavailable"
                | "invalid_response"
                | "mail_cursor_expired" => e.code,
                _ => "storage_error",
            };
            (code, retry_after(&e, now))
        }
        ReconcileError::Storage => ("storage_error", 0),
    };
    let resets = cp["cursorResets"].as_u64().unwrap_or(0);
    if code == "mail_cursor_expired" {
        if cp["cursor"].is_string() && resets < 2 {
            cp["cursor"] = Value::Null;
            clear(cp, &["cursorHistory", "folderPages"]);
            cp["cursorResets"] = json!(resets + 1);
        } else if cp["mode"].is_string() {
            // The old page walk is no longer proof of absence. Re-list every
            // folder with a fresh sweep ID, retaining authoritative watermarks.
            restart_listing(cp, now);
        }
    }
    let attempts = cp["attempts"].as_u64().unwrap_or(0).saturating_add(1);
    // Expired credentials need user action. All other mailbox-wide failures
    // keep a bounded cooldown and resume from the durable checkpoint.
    let failed = code == "provider_auth";
    cp["attempts"] = json!(attempts);
    cp["error"] = json!(code);
    cp["state"] = json!(if failed { "failed" } else { "retrying" });
    let backoff = (15 * (1i64 << (attempts - 1).min(7)))
        .min(1800)
        .max(if code == "mail_cursor_expired" && resets >= 2 {
            60
        } else {
            0
        })
        .max(wait);
    cp["nextAt"] = json!(now + Duration::seconds(backoff));
    if failed {
        cp["finishedAt"] = json!(now);
    } else {
        clear(cp, &["finishedAt"]);
    }
}

impl MailReconciliation {
    async fn interval(&mut self) -> Duration {
        let Some(id) = self.webhook_destination.as_deref() else {
            return Duration::seconds(30);
        };
        let mut health = self.webhook_health.lock().await;
        let now = Utc::now();
        let active = if let Some((_, active)) = health.filter(|(expires, _)| *expires > now) {
            active
        } else {
            let active = self
                .client
                .webhook_destination_status(&self.settings, id)
                .await
                .is_ok_and(|s| {
                    s.state == "active"
                        && ["message.created", "message.updated", "message.deleted"]
                            .into_iter()
                            .all(|event| s.message_events.iter().any(|x| x == event))
                });
            *health = Some((now + Duration::seconds(30), active));
            active
        };
        Duration::seconds(if active { 300 } else { 30 })
    }

    async fn folders(&self, account: &StoredNylasAccount) -> Result<Vec<Value>, ReconcileError> {
        let mut cursor = None;
        let mut ids = Vec::new();
        let mut all_entries = Vec::new();
        let mut seen = HashSet::new();
        let mut seen_cursors = HashSet::new();
        for _ in 0..250 {
            let page = self
                .client
                .folders(&self.settings, &account.id, cursor.as_deref())
                .await?;
            let mut roles = Vec::new();
            for folder in rows(&page)? {
                let Some(id) = valid_ref(&folder["id"]) else {
                    continue;
                };
                if seen.insert(id.to_owned()) {
                    ids.push(json!(id));
                }
                let attrs = folder["attributes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|s| {
                        s.strip_prefix('\\').is_some_and(|a| {
                            (2..=20).contains(&a.len())
                                && a.bytes().all(|b| b.is_ascii_alphabetic())
                        })
                    })
                    .map(str::to_ascii_lowercase)
                    .collect::<Vec<_>>();
                if !attrs.is_empty() {
                    all_entries.push(getrich_integrations::nylas::FolderRoleEntry {
                        id: id.to_owned(),
                        attributes: attrs.clone(),
                    });
                    roles.push(json!({"id": id, "attributes": attrs}));
                }
            }
            if !roles.is_empty() {
                // Inventory still works on deployments without the optional folder-role function.
                let _ = self
                    .archive
                    .save_folder_roles(
                        &self.settings.application_id,
                        self.settings.region_str(),
                        &account.id,
                        &json!(roles),
                    )
                    .await;
            }
            cursor = next_cursor(&page, cursor.as_deref())?;
            match cursor.as_ref() {
                None => {
                    self.client
                        .seed_folder_roles(&self.settings, &account.id, all_entries);
                    return Ok(ids);
                }
                Some(cursor) if !seen_cursors.insert(cursor.clone()) => return Err(invalid()),
                Some(_) => {}
            }
        }
        Err(invalid())
    }

    async fn full_message(
        &self,
        account: &StoredNylasAccount,
        id: &str,
        omitted_in_complete_scan: bool,
    ) -> Result<Option<Value>, ReconcileError> {
        match self.client.message(&self.settings, &account.id, id).await {
            Ok(page) => {
                let body = page.get("data").ok_or_else(invalid)?;
                if body["id"].as_str() != Some(id)
                    || valid_ref(&body["thread_id"]).is_none()
                    || !body["body"].is_string()
                {
                    return Err(invalid());
                }
                Ok(Some(body.clone()))
            }
            Err(error) if error.code == CORROBORATE_MESSAGE_ABSENCE => {
                if omitted_in_complete_scan {
                    Ok(None)
                } else {
                    // Positive listing evidence contradicts this generic
                    // resource error; do not infer a deleted message.
                    Err(invalid())
                }
            }
            Err(error) => Err(error.into()),
        }
    }

    async fn write(
        &mut self,
        account: &StoredNylasAccount,
        row: &Value,
        at: DateTime<Utc>,
        sweep: Option<&str>,
    ) -> Result<(), ReconcileError> {
        let changed = self
            .archive
            .write_message(
                &self.settings.application_id,
                self.settings.region_str(),
                &account.id,
                account.email.as_deref(),
                row,
                at,
                sweep,
            )
            .await?;
        self.archive_dirty |= changed;
        Ok(())
    }

    async fn mark_missing_dirty(
        &mut self,
        grant: &str,
        id: &str,
        observed: DateTime<Utc>,
    ) -> Result<(), DbError> {
        self.archive
            .mark_missing(
                &self.settings.application_id,
                self.settings.region_str(),
                grant,
                id,
                observed,
            )
            .await?;
        self.archive_dirty = true;
        Ok(())
    }

    async fn persist_repair(
        &mut self,
        account: &StoredNylasAccount,
        row: &Value,
        observed: DateTime<Utc>,
        quarantined: bool,
    ) -> Result<bool, ReconcileError> {
        if quarantined {
            let thread_id = valid_ref(&row["thread_id"]).ok_or_else(invalid)?;
            let id = valid_ref(&row["id"]).ok_or_else(invalid)?;
            let body = row["body"].as_str().ok_or_else(invalid)?;
            match self
                .archive
                .write_message_body_only(
                    (
                        &self.settings.application_id,
                        self.settings.region_str(),
                        &account.id,
                    ),
                    thread_id,
                    id,
                    observed,
                    body,
                )
                .await?
            {
                MailArchiveBodyFill::Available => {
                    self.archive_dirty = true;
                    return Ok(true);
                }
                MailArchiveBodyFill::Protected => return Ok(false),
                MailArchiveBodyFill::NotArchived => {}
            }
        }
        self.write(account, row, observed, None).await?;
        Ok(true)
    }

    async fn repair_one_deferred(
        &mut self,
        account: &StoredNylasAccount,
        cp: &mut Value,
        now: DateTime<Utc>,
    ) -> Result<(), ReconcileError> {
        let pending = deferred_messages(cp)
            .filter_map(|(id, entry)| {
                let present = time(entry, "lastListedAt")
                    .or_else(|| time(entry, "firstDeferredAt"))
                    .or_else(|| time(cp, "runStartedAt"))?;
                Some((id.to_owned(), present))
            })
            .collect::<Vec<_>>();
        if !pending.is_empty() {
            let confirmed = self
                .archive
                .confirmed_absences(
                    &self.settings.application_id,
                    self.settings.region_str(),
                    &account.id,
                    &pending.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>(),
                )
                .await?;
            for (id, present) in pending {
                if confirmed.get(&id).is_some_and(|absent| *absent >= present) {
                    clear_deferred(cp, &id);
                }
            }
        }
        let due = deferred_messages(cp)
            .filter_map(|(id, entry)| Some((time(entry, "nextRetryAt")?, id, entry)))
            .filter(|(next, _, _)| *next <= now)
            .min_by_key(|(next, id, _)| (*next, *id))
            .map(|(_, id, entry)| (id.to_owned(), time(entry, "omittedAt")));
        let Some((id, omitted_at)) = due else {
            return Ok(());
        };
        // A previously stored body is not proof that a failed lookup reconciled
        // current folders/read state or repaired missing listing metadata.
        match self.full_message(account, &id, true).await {
            Ok(Some(row)) => {
                let quarantined = cp.get("badBodies").and_then(|m| m.get(&id)).is_some();
                if self.persist_repair(account, &row, now, quarantined).await? {
                    clear_bad_body(cp, &id);
                    clear_deferred(cp, &id);
                } else {
                    record_deferred(cp, &id, invalid(), Utc::now(), omitted_at)?;
                }
            }
            Ok(None) if let Some(observed) = omitted_at => {
                // Never delete a newer observation on the strength of an old scan.
                self.mark_missing_dirty(&account.id, &id, observed).await?;
                clear_deferred(cp, &id);
            }
            Ok(None) => {
                // A formal resource miss is not enough to contradict a listed
                // message. Keep the ref until a fresh full walk corroborates it.
                let checked_at = Utc::now();
                record_deferred(cp, &id, invalid(), checked_at, None)?;
                let entry = &mut cp[DEFERRED_MESSAGES][&id];
                if time(entry, "missingSince").is_none() {
                    entry["missingSince"] = json!(checked_at);
                }
            }
            Err(error) => record_deferred(cp, &id, error, Utc::now(), omitted_at)?,
        }
        Ok(())
    }

    async fn page(
        &mut self,
        account: &StoredNylasAccount,
        cp: &mut Value,
    ) -> Result<(), ReconcileError> {
        let at = Utc::now();
        begin(cp, at);
        let app = &self.settings.application_id;
        let region = self.settings.region_str();
        let grant = &account.id;
        let imap = account.provider.as_deref().is_some_and(|p| {
            matches!(p.to_ascii_lowercase().as_str(), "imap" | "yahoo" | "icloud")
        });
        if !cp["folders"].is_array() {
            cp["folders"] = if imap {
                json!(self.folders(account).await?)
            } else {
                if cp["mode"] == "full"
                    && let Err(error) = self.folders(account).await
                    && needs_mailbox_backoff(&error)
                {
                    return Err(error);
                }
                json!([null])
            };
        }
        let i = cp["folderIndex"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(invalid)?;
        let folders = cp["folders"].as_array().ok_or_else(invalid)?;
        let full = cp["mode"] == "full";
        let repair = cp["mode"] == "repair";
        let sweep = if full {
            Some(cp["runStartedAt"].as_str().ok_or_else(invalid)?.to_owned())
        } else {
            None
        };
        match cp["phase"].as_str() {
            Some("listing") if i >= folders.len() => {
                if full && cp["unresolvedRows"].as_u64().unwrap_or(0) == 0 {
                    if deferred_messages(cp).next().is_some() {
                        let sweep_started = time(cp, "runStartedAt").ok_or_else(invalid)?;
                        if add_absence_evidence(cp, sweep_started, at) {
                            restart_listing(cp, at);
                        } else {
                            wait_for_deferred(cp, at);
                        }
                    } else {
                        cp["phase"] = json!("reconciling");
                    }
                } else {
                    let delay = self.interval().await;
                    finish(cp, at, delay);
                }
            }
            Some("listing") => {
                let cursor = cp["cursor"].as_str();
                let folder = folders[i].as_str();
                let page = if repair {
                    self.client
                        .archive_message_ids(&self.settings, grant, cursor, folder)
                        .await?
                } else {
                    self.client
                        .archive_messages(
                            &self.settings,
                            grant,
                            cursor,
                            folder,
                            cp["receivedAfter"].as_i64(),
                            imap,
                        )
                        .await?
                };
                let messages = rows(&page)?;
                let next = next_cursor(&page, cursor)?;
                if messages.len() > if repair { 200 } else { 10 } {
                    return Err(invalid());
                }
                remember_cursor(cp, next.as_deref())?;
                let mut identified = Vec::with_capacity(messages.len());
                for row in messages {
                    if let Some(id) = valid_ref(&row["id"]) {
                        identified.push((row, id.to_owned()));
                    } else {
                        defer_bad_row(cp);
                    }
                }
                let ids = identified
                    .iter()
                    .map(|(_, id)| id.clone())
                    .collect::<Vec<_>>();
                let mut existing = self.archive.existing(app, region, grant, &ids).await?;
                if repair {
                    cp["repairRefs"] = json!(
                        ids.into_iter()
                            .filter(|id| existing.insert(id.clone()))
                            .collect::<Vec<_>>()
                    );
                    cp["repairNextCursor"] = json!(next);
                    cp["phase"] = json!("repairing");
                } else {
                    for (row, id) in identified {
                        let valid_metadata = valid_ref(&row["thread_id"]).is_some();
                        if valid_metadata && existing.contains(&id) {
                            clear_bad_body(cp, &id);
                            clear_deferred(cp, &id);
                            self.write(account, row, at, sweep.as_deref()).await?;
                            continue;
                        }
                        if already_deferred(cp, &id, Some(at)) {
                            if valid_metadata {
                                self.write(account, row, at, sweep.as_deref()).await?;
                            }
                            continue;
                        }
                        if valid_metadata && bad_body_should_skip(cp, &id, at) {
                            self.write(account, row, at, sweep.as_deref()).await?;
                            continue;
                        }
                        let observed = Utc::now();
                        match self.full_message(account, &id, false).await {
                            Ok(Some(mut detailed)) => {
                                clear_bad_body(cp, &id);
                                let mut merged = row.as_object().cloned().ok_or_else(invalid)?;
                                merged.append(detailed.as_object_mut().ok_or_else(invalid)?);
                                self.write(
                                    account,
                                    &Value::Object(merged),
                                    observed,
                                    sweep.as_deref(),
                                )
                                .await?;
                                existing.insert(id);
                            }
                            Ok(None) => {
                                clear_bad_body(cp, &id);
                                self.mark_missing_dirty(grant, &id, observed).await?;
                            }
                            Err(error) if valid_metadata && is_invalid_record(&error) => {
                                // Persist trustworthy metadata/unread without inventing a body,
                                // and quarantine only this message with bounded backoff so healthy
                                // incremental sync keeps moving forward.
                                self.write(account, row, at, sweep.as_deref()).await?;
                                quarantine_bad_body(cp, &id, at);
                            }
                            Err(error) => {
                                record_deferred(cp, &id, error, Utc::now(), None)?;
                                already_deferred(cp, &id, Some(at));
                                if valid_metadata {
                                    self.write(account, row, at, sweep.as_deref()).await?;
                                }
                            }
                        }
                    }
                    if next.is_none() {
                        cp["folderIndex"] = json!(i + 1);
                    }
                    cp["cursor"] = json!(next);
                }
            }
            Some("repairing") => {
                let refs = cp["repairRefs"].as_array().cloned().ok_or_else(invalid)?;
                let batch = refs
                    .iter()
                    .take(10)
                    .map(|v| valid_ref(v).map(str::to_owned).ok_or_else(invalid))
                    .collect::<Result<Vec<_>, _>>()?;
                let existing = self.archive.existing(app, region, grant, &batch).await?;
                for id in &batch {
                    if existing.contains(id) {
                        clear_bad_body(cp, id);
                        already_deferred(cp, id, Some(at));
                        continue;
                    }
                    if already_deferred(cp, id, Some(at)) {
                        continue;
                    }
                    if bad_body_should_skip(cp, id, at) {
                        continue;
                    }
                    let observed = Utc::now();
                    match self.full_message(account, id, false).await {
                        Ok(Some(row)) => {
                            let was_quarantined =
                                cp.get("badBodies").and_then(|m| m.get(id)).is_some();
                            if self
                                .persist_repair(account, &row, observed, was_quarantined)
                                .await?
                            {
                                clear_bad_body(cp, id);
                            } else {
                                quarantine_bad_body(cp, id, observed);
                            }
                        }
                        Ok(None) => {
                            clear_bad_body(cp, id);
                            self.mark_missing_dirty(grant, id, observed).await?;
                        }
                        Err(error) if is_invalid_record(&error) => {
                            quarantine_bad_body(cp, id, at);
                        }
                        Err(error) => {
                            record_deferred(cp, id, error, Utc::now(), None)?;
                            already_deferred(cp, id, Some(at));
                        }
                    }
                }
                cp["repairRefs"] = json!(refs[batch.len()..]);
                if cp["repairRefs"].as_array().is_some_and(Vec::is_empty) {
                    cp["cursor"] = cp["repairNextCursor"].clone();
                    if cp["cursor"].is_null() {
                        cp["folderIndex"] = json!(i + 1);
                    }
                    clear(cp, &["repairRefs", "repairNextCursor"]);
                    cp["phase"] = json!("listing");
                }
            }
            Some("reconciling") if full => {
                let sweep = sweep.as_deref().ok_or_else(invalid)?;
                let ids = self
                    .archive
                    .missing(app, region, grant, sweep, cp["reconcileAfter"].as_str())
                    .await?;
                if ids.is_empty() {
                    if deferred_messages(cp).next().is_some() {
                        let sweep_started = time(cp, "runStartedAt").ok_or_else(invalid)?;
                        if add_absence_evidence(cp, sweep_started, at) {
                            restart_listing(cp, at);
                        } else {
                            wait_for_deferred(cp, at);
                        }
                    } else {
                        let delay = self.interval().await;
                        finish(cp, at, delay);
                    }
                } else {
                    for id in &ids {
                        if already_deferred(cp, id, None) {
                            continue;
                        }
                        let observed = Utc::now();
                        match self.full_message(account, id, true).await {
                            Ok(Some(row)) => {
                                self.write(account, &row, observed, Some(sweep)).await?
                            }
                            Ok(None) => {
                                self.mark_missing_dirty(grant, id, observed).await?;
                            }
                            Err(error) if is_invalid_record(&error) => defer_bad_row(cp),
                            Err(error) => {
                                record_deferred(cp, id, error, Utc::now(), Some(observed))?
                            }
                        }
                    }
                    cp["reconcileAfter"] = json!(ids.last());
                }
            }
            _ => return Err(invalid()),
        }
        Ok(())
    }

    async fn run_account(&mut self, account: &StoredNylasAccount) -> Result<bool, DbError> {
        self.archive_dirty = false;
        let app = self.settings.application_id.clone();
        let region = self.settings.region_str();
        let lease = Uuid::new_v4().to_string();
        let Some(mut checkpoint) = self
            .archive
            .claim_with_network_resume(
                &app,
                region,
                &account.id,
                &lease,
                self.client.last_successful_mail_read_at(),
            )
            .await?
        else {
            return Ok(false);
        };
        clear(
            &mut checkpoint,
            &["lease", "leaseUntil", "nextAt", "mailTransportFailedAt"],
        );
        let now = Utc::now();
        // Leave enough time to persist work or a retry before the five-minute DB lease expires.
        let previous_completion = checkpoint["lastCompletedAt"].clone();
        let mut pending = checkpoint.clone();
        let repair = tokio::time::timeout(
            std::time::Duration::from_secs(30),
            self.repair_one_deferred(account, &mut pending, now),
        )
        .await
        .unwrap_or(Err(ReconcileError::Storage));
        if let Err(error) = repair {
            postpone(&mut pending, error, Utc::now());
        } else if history_head_due(&pending, now) {
            self.poll_history_head(account, &mut pending, now).await;
        } else {
            // Keep successful independent repair progress even if the following
            // page fails. Its cursor still commits only after a successful page.
            checkpoint = pending.clone();
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(240),
                self.page(account, &mut pending),
            )
            .await;
            match result {
                Ok(Ok(())) => {
                    checkpoint = pending;
                    checkpoint["attempts"] = json!(0);
                    if checkpoint["state"] != "retrying" {
                        clear(&mut checkpoint, &["error"]);
                    }
                }
                Ok(Err(error)) => postpone(&mut checkpoint, error, Utc::now()),
                Err(_) => postpone(
                    &mut checkpoint,
                    NylasError::new("provider_unavailable", None).into(),
                    Utc::now(),
                ),
            }
            pending = checkpoint;
            if history_mode(&pending) {
                pending["historyHeadYield"] = json!(false);
                if time(&pending, "historyHeadNextAt").is_none() {
                    pending["historyHeadNextAt"] =
                        json!(now + Duration::seconds(HISTORY_HEAD_POLL_SECONDS));
                }
            } else {
                clear(
                    &mut pending,
                    &[
                        "historyHead",
                        "historyHeadYield",
                        "historyHeadNextAt",
                        "historyHeadWatermark",
                    ],
                );
            }
        }
        // Completion can change an empty mailbox from unknown to ready,
        // even if there were no message mutations in this page.
        self.archive_dirty |=
            previous_completion.is_null() && !pending["lastCompletedAt"].is_null();
        self.archive
            .commit(&app, region, &account.id, &lease, &pending)
            .await?;
        // Piggyback on actual sync work; no new provider polling. Do not
        // let an observation failure roll back the checkpoint or trigger sends.
        if self
            .archive
            .confirm_synced_sent_copies(&app, region, &account.id, None)
            .await
            .is_err()
        {
            tracing::warn!("Could not persist Sent folder observation");
        }
        Ok(self.archive_dirty)
    }

    async fn poll_history_head(
        &mut self,
        account: &StoredNylasAccount,
        cp: &mut Value,
        now: DateTime<Utc>,
    ) {
        let mut head = cp["historyHead"]
            .as_object()
            .map(|value| Value::Object(value.clone()))
            .unwrap_or_else(|| new_history_head(cp, now));
        let started = time(&head, "runStartedAt");
        // A tail failure must not replace the history status/cursor or stop the
        // history scanner. Both lanes share one durable message retry backlog.
        let mut next = head.clone();
        if let Some(backlog) = cp.get(DEFERRED_MESSAGES) {
            next[DEFERRED_MESSAGES] = backlog.clone();
        }
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(30),
            self.page(account, &mut next),
        )
        .await;
        if matches!(result, Ok(Ok(()))) {
            if let Some(backlog) = next
                .as_object_mut()
                .and_then(|fields| fields.remove(DEFERRED_MESSAGES))
            {
                cp[DEFERRED_MESSAGES] = backlog;
            } else {
                clear(cp, &[DEFERRED_MESSAGES]);
            }
        }
        cp["historyHeadYield"] = json!(true);
        match result {
            Ok(Ok(())) if next["mode"].is_string() => {
                next["attempts"] = json!(0);
                cp["historyHead"] = next;
                cp["historyHeadNextAt"] = json!(now);
            }
            Ok(Ok(())) => {
                if let Some(started) = started
                    && time(&next, "lastRunAt") == Some(started)
                {
                    cp["historyHeadWatermark"] = json!(started);
                }
                clear(cp, &["historyHead"]);
                cp["historyHeadNextAt"] = json!(
                    time(&next, "nextAt")
                        .unwrap_or(now + Duration::seconds(HISTORY_HEAD_POLL_SECONDS))
                );
            }
            Ok(Err(error)) if needs_mailbox_backoff(&error) => {
                // These responses affect the whole grant, not just this lane.
                postpone(cp, error, Utc::now());
            }
            error => {
                postpone(
                    &mut head,
                    match error {
                        Ok(Err(error)) => error,
                        _ => NylasError::new("provider_unavailable", None).into(),
                    },
                    Utc::now(),
                );
                cp["historyHeadNextAt"] = head["nextAt"].clone();
                if head["state"] == "failed" {
                    clear(cp, &["historyHead"]);
                } else {
                    cp["historyHead"] = head;
                }
            }
        }
    }

    /// Run at most one checkpoint page per linked mailbox; no in-memory paging state.
    pub fn clear_rate_limit_cooldown(&self, grant: &str) {
        self.client.clear_rate_limit_cooldown(
            &self.settings.application_id,
            self.settings.region_str(),
            grant,
        );
    }

    pub async fn tick(&mut self) -> Result<(), DbError> {
        self.tick_until(|| false).await
    }

    pub async fn tick_until(&mut self, stopping: impl Fn() -> bool) -> Result<(), DbError> {
        // Independent mailbox leases and a shared Nylas limiter preserve
        // scope and quotas while a slow page cannot stop every other inbox.
        // Stop taking new work on shutdown; already leased pages still settle.
        const ACTIVE_MAILBOXES: usize = 3;
        let accounts = self.accounts.list_accounts().await?;
        stream::iter(accounts)
            .take_while(|_| futures::future::ready(!stopping()))
            .map(|account| {
                let mut worker = self.clone();
                async move {
                    match worker.run_account(&account).await {
                        Ok(true) => {
                            if let Some(ref infra) = worker.infra {
                                crate::state::invalidate_mail_scope_with_infra(
                                    infra,
                                    &worker.settings.application_id,
                                    worker.settings.region_str(),
                                    &account.id,
                                )
                                .await;
                            }
                        }
                        Ok(false) => {}
                        Err(_) => eprintln!("Mail archive database operation failed."),
                    }
                }
            })
            .buffer_unordered(ACTIVE_MAILBOXES)
            .for_each(|()| futures::future::ready(()))
            .await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durable_retry_resets_expired_cursor_without_losing_sweep() {
        let now = Utc::now();
        let mut cp = json!({"mode":"full","phase":"listing","cursor":"old","runStartedAt":now,
            "folderIndex":2,"manualRequestedAt":now});
        postpone(
            &mut cp,
            NylasError::new("mail_cursor_expired", Some("94".into())).into(),
            now,
        );
        assert_eq!(cp["cursor"], Value::Null);
        assert_eq!(cp["folderIndex"], 2);
        assert_eq!(cp["runStartedAt"], json!(now));
        assert_eq!(cp["cursorResets"], 1);
        assert_eq!(time(&cp, "nextAt"), Some(now + Duration::seconds(94)));
    }

    #[test]
    fn third_expiry_drops_stale_cursor_and_incomplete_proof_but_not_progress() {
        let now = Utc::now();
        let prior = now - Duration::seconds(20);
        let mut cp = json!({
            "mode":"full","phase":"listing","cursor":"third","runStartedAt":prior,
            "folderIndex":2,"folders":[null],"cursorResets":2,"folderPages":6,
            "lastRunAt":prior,"manualRequestedAt":prior,"unresolvedRows":1,
            "deferredMessages":{"held":{"lastListedAt":prior}}
        });
        postpone(
            &mut cp,
            NylasError::new("mail_cursor_expired", None).into(),
            now,
        );
        assert_eq!(cp["folderIndex"], 0);
        assert_eq!(cp["phase"], "listing");
        assert_eq!(time(&cp, "runStartedAt"), Some(now));
        assert_eq!(time(&cp, "lastRunAt"), Some(prior));
        assert_eq!(time(&cp, "manualRequestedAt"), Some(prior));
        assert_eq!(
            time(&cp[DEFERRED_MESSAGES]["held"], "lastListedAt"),
            Some(prior)
        );
        for stale in [
            "cursor",
            "folderPages",
            "cursorResets",
            "folders",
            "unresolvedRows",
        ] {
            assert!(
                cp.get(stale).is_none(),
                "{stale} cannot survive a restarted sweep"
            );
        }
        assert_eq!(time(&cp, "nextAt"), Some(now + Duration::seconds(60)));
    }

    #[test]
    fn stale_scan_cannot_corroborate_a_detail_miss() {
        let now = Utc::now();
        let prior = now - Duration::seconds(1);
        let mut cp = json!({
            "deferredMessages":{"held":{"lastListedAt":prior,"missingSince":now}},
        });
        assert!(add_absence_evidence(&mut cp, prior, now));
        assert!(time(&cp[DEFERRED_MESSAGES]["held"], "omittedAt").is_none());
        let fresh = now + Duration::seconds(1);
        assert!(!add_absence_evidence(&mut cp, fresh, fresh));
        assert_eq!(
            time(&cp[DEFERRED_MESSAGES]["held"], "omittedAt"),
            Some(fresh)
        );
        assert!(already_deferred(&mut cp, "held", Some(fresh)));
        assert!(time(&cp[DEFERRED_MESSAGES]["held"], "omittedAt").is_none());
    }

    #[test]
    fn transient_mailbox_retries_remain_claimable_and_rate_limit_is_honored() {
        let now = Utc::now();
        let mut cp = json!({"state":"running","attempts":8,"mode":"incremental","cursor":"hold"});
        postpone(
            &mut cp,
            NylasError::new("provider_rejected", None).into(),
            now,
        );
        assert_eq!(cp["attempts"], 9);
        assert_eq!(cp["state"], "retrying");
        assert_eq!(cp["cursor"], "hold");
        assert!(cp.get("finishedAt").is_none());
        assert_eq!(time(&cp, "nextAt"), Some(now + Duration::minutes(30)));
        postpone(
            &mut cp,
            NylasError::new("provider_limit", Some("1900".into())).into(),
            now,
        );
        assert_eq!(time(&cp, "nextAt"), Some(now + Duration::seconds(1900)));
        postpone(&mut cp, NylasError::new("provider_auth", None).into(), now);
        assert_eq!(cp["state"], "failed");
    }

    #[test]
    fn receive_retry_after_accepts_http_date_without_marking_transport() {
        let now = DateTime::parse_from_rfc3339("2026-12-23T00:00:00.125Z")
            .unwrap()
            .with_timezone(&Utc);
        let mut cp = json!({});
        postpone(
            &mut cp,
            NylasError::new(
                "provider_limit",
                Some("Wed, 23 Dec 2026 00:02:00 GMT".into()),
            )
            .into(),
            now,
        );
        assert_eq!(time(&cp, "nextAt"), Some(now + Duration::seconds(120)));
        assert!(cp.get("mailTransportFailedAt").is_none());
    }

    #[test]
    fn independent_detail_ref_survives_checkpoint_and_revokes_old_absence() {
        let now = Utc::now();
        let mut cp = json!({"mode":"full","cursor":"second"});
        record_deferred(
            &mut cp,
            "detail",
            NylasError::new("provider_rejected", None).into(),
            now,
            Some(now),
        )
        .unwrap();
        let mut restored: Value = serde_json::from_str(&cp.to_string()).unwrap();
        assert_eq!(restored["cursor"], "second");
        assert_eq!(
            time(&restored[DEFERRED_MESSAGES]["detail"], "omittedAt"),
            Some(now)
        );
        assert!(already_deferred(&mut restored, "detail", Some(now)));
        assert!(
            restored[DEFERRED_MESSAGES]["detail"]
                .get("omittedAt")
                .is_none()
        );
        assert!(
            record_deferred(
                &mut restored,
                "rate-limited",
                NylasError::new("provider_limit", Some("42".into())).into(),
                now,
                None,
            )
            .is_err()
        );
        assert!(
            record_deferred(
                &mut restored,
                "storage-error",
                ReconcileError::Storage,
                now,
                None
            )
            .is_err()
        );
        wait_for_deferred(&mut restored, now);
        assert_eq!(restored["state"], "retrying");
        assert_eq!(time(&restored, "nextAt"), Some(now + Duration::seconds(15)));
        clear_deferred(&mut restored, "detail");
        assert!(restored.get(DEFERRED_MESSAGES).is_none());
    }

    #[test]
    fn full_then_incremental_then_repair_preserve_history_and_manual_markers() {
        let first = Utc::now();
        let mut cp = json!({});
        begin(&mut cp, first);
        assert_eq!(cp["mode"], "full");
        finish(
            &mut cp,
            first + Duration::seconds(15),
            Duration::seconds(30),
        );
        assert_eq!(time(&cp, "lastRunAt"), Some(first));
        begin(&mut cp, first + Duration::minutes(2));
        assert_eq!(cp["mode"], "incremental");
        assert_eq!(cp["receivedAfter"], (first - Duration::days(1)).timestamp());
        finish(&mut cp, first + Duration::minutes(3), Duration::seconds(30));
        let previous = cp["lastRunAt"].clone();
        let later = first + Duration::hours(2);
        cp["manualRequestedAt"] = json!(later);
        begin(&mut cp, later);
        assert_eq!(cp["mode"], "repair");
        finish(&mut cp, later + Duration::seconds(10), Duration::minutes(5));
        assert_eq!(cp["lastRunAt"], previous);
        assert_eq!(
            cp["lastManualCompletedAt"],
            json!(later + Duration::seconds(10))
        );
        assert!(cp.get("manualRequestedAt").is_none());
    }

    #[test]
    fn initial_sync_only_completes_after_deferred_details_resolve() {
        let now = Utc::now();
        let mut cp = json!({});
        begin(&mut cp, now);
        record_deferred(
            &mut cp,
            "detail",
            NylasError::new("provider_unavailable", None).into(),
            now,
            None,
        )
        .unwrap();
        finish(&mut cp, now, Duration::seconds(30));
        assert_eq!(cp["state"], "retrying");
        assert_eq!(time(&cp, "lastFullAt"), Some(now));
        assert!(cp["lastSyncedAt"].is_null());
        assert!(cp["lastCompletedAt"].is_null());

        let recovered = now + Duration::seconds(30);
        begin(&mut cp, recovered);
        clear_deferred(&mut cp, "detail");
        finish(&mut cp, recovered, Duration::seconds(30));
        assert_eq!(cp["state"], "complete");
        assert_eq!(time(&cp, "lastSyncedAt"), Some(recovered));
        assert_eq!(time(&cp, "lastCompletedAt"), Some(recovered));
    }

    #[test]
    fn unresolved_row_cannot_publish_coverage_or_enable_a_sweep() {
        let now = Utc::now();
        let mut cp = json!({"lastCompletedAt": now - Duration::days(2), "lastFullAt": now});
        begin(&mut cp, now);
        defer_bad_row(&mut cp);
        finish(&mut cp, now, Duration::seconds(30));
        assert_eq!(cp["state"], "retrying");
        assert_eq!(cp["unresolvedRows"], 1);
        assert_eq!(cp["lastCompletedAt"], json!(now - Duration::days(2)));
        assert_eq!(cp["lastFullAt"], json!(now));
        begin(&mut cp, now + Duration::minutes(5));
        assert_eq!(cp["mode"], "full");
        finish(&mut cp, now + Duration::minutes(6), Duration::seconds(30));
        assert_eq!(cp["state"], "complete");
        assert!(cp.get("requireFullRetry").is_none());
    }

    #[test]
    fn alternating_pagination_is_not_a_successful_page() {
        let mut cp = json!({});
        remember_cursor(&mut cp, Some("cursor-a")).unwrap();
        remember_cursor(&mut cp, Some("cursor-b")).unwrap();
        assert!(remember_cursor(&mut cp, Some("cursor-a")).is_err());
        remember_cursor(&mut cp, None).unwrap();
        remember_cursor(&mut cp, Some("cursor-a")).unwrap();
    }

    #[test]
    fn rejects_cursor_cycles_and_malformed_page() {
        assert!(next_cursor(&json!({"next_cursor":"a"}), Some("a")).is_err());
        assert!(next_cursor(&json!({"next_cursor":42}), None).is_err());
        assert!(rows(&json!({"data":null})).is_err());
        assert_eq!(next_cursor(&json!({"next_cursor":""}), None).unwrap(), None);
    }

    #[test]
    fn bad_body_quarantines_with_bounded_backoff_without_blocking_sync() {
        let now = Utc::now();
        let mut cp = json!({});
        begin(&mut cp, now);
        quarantine_bad_body(&mut cp, "msg-bad", now);
        assert!(bad_body_should_skip(
            &cp,
            "msg-bad",
            now + Duration::seconds(5)
        ));
        assert!(!bad_body_should_skip(
            &cp,
            "msg-bad",
            now + Duration::seconds(20)
        ));
        finish(&mut cp, now + Duration::seconds(1), Duration::seconds(30));
        assert_eq!(cp["state"], "complete");
        assert!(cp.get("requireFullRetry").is_none());
        assert_eq!(cp["badBodies"]["msg-bad"]["attempts"], 1);
        for step in 2..=8 {
            quarantine_bad_body(&mut cp, "msg-bad", now + Duration::hours(step));
        }
        assert_eq!(cp["badBodies"]["msg-bad"]["manual"], true);
        assert!(bad_body_should_skip(
            &cp,
            "msg-bad",
            now + Duration::days(30)
        ));
        let requested = now + Duration::days(30);
        cp["manualRequestedAt"] = json!(requested);
        assert!(!bad_body_should_skip(&cp, "msg-bad", requested));
        quarantine_bad_body(&mut cp, "msg-bad", requested);
        assert!(bad_body_should_skip(
            &cp,
            "msg-bad",
            requested + Duration::hours(1)
        ));
        finish(&mut cp, requested, Duration::seconds(30));
        assert_eq!(cp["state"], "retrying");
        assert!(cp.get("lastManualCompletedAt").is_none());
        cp["manualRequestedAt"] = json!(requested + Duration::hours(2));
        assert!(!bad_body_should_skip(
            &cp,
            "msg-bad",
            requested + Duration::hours(2)
        ));
        clear_bad_body(&mut cp, "msg-bad");
        assert!(cp.get("badBodies").is_none());
    }
}
