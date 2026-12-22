use chrono::{DateTime, Duration, Utc};
use getrich_db::{
    mail_archive::MailArchiveStore,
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

/// Uses the original archive checkpoint and the same database lease as Node.
/// No message is evicted solely because a paginated listing omitted it.
pub struct MailReconciliation {
    pub archive: MailArchiveStore,
    pub accounts: PostgresNylasStore,
    pub client: NylasClient,
    pub settings: NylasSettings,
    pub webhook_destination: Option<String>,
    pub webhook_health: Option<(DateTime<Utc>, bool)>,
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
    if entry["manual"] == true {
        return true;
    }
    if cp.get("manualRequestedAt").is_some() {
        return false;
    }
    time(entry, "nextRetryAt").is_some_and(|next| now < next)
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
    let mode =
        if cp["requireFullRetry"] == true || full.is_none_or(|t| now - t >= Duration::days(1)) {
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
    if incomplete {
        // Keep good rows visible, never publish incomplete coverage as success,
        // never sweep unseen records, and retry even without user intervention.
        cp["requireFullRetry"] = json!(true);
        cp["state"] = json!("retrying");
        cp["error"] = json!("invalid_response");
        cp["nextAt"] = json!(now + Duration::minutes(5));
    } else {
        clear(cp, &["requireFullRetry", "unresolvedRows", "error"]);
        cp["lastSyncedAt"] = json!(now);
        if full {
            if cp["lastCompletedAt"].is_null() {
                cp["lastCompletedAt"] = json!(now);
            }
            cp["lastFullAt"] = json!(now);
        }
        if full || repair {
            cp["lastRepairAt"] = json!(now);
        }
        if cp["manualRequestedAt"].is_string() {
            cp["lastManualCompletedAt"] = json!(now);
            clear(cp, &["manualRequestedAt"]);
        }
        if !repair {
            cp["lastRunAt"] = cp["runStartedAt"].clone();
        }
        cp["state"] = json!("complete");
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
            let wait = e
                .retry_after
                .as_deref()
                .filter(|s| s.len() <= 6 && s.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            (code, wait)
        }
        ReconcileError::Storage => ("storage_error", 0),
    };
    let resets = cp["cursorResets"].as_u64().unwrap_or(0);
    if code == "mail_cursor_expired" && cp["cursor"].is_string() && resets < 2 {
        cp["cursor"] = Value::Null;
        clear(cp, &["cursorHistory", "folderPages"]);
        cp["cursorResets"] = json!(resets + 1);
    }
    let attempts = cp["attempts"].as_u64().unwrap_or(0).saturating_add(1);
    let failed = code == "provider_auth" || attempts >= 8;
    cp["attempts"] = json!(attempts);
    cp["error"] = json!(code);
    cp["state"] = json!(if failed { "failed" } else { "retrying" });
    let backoff = (15 * (1i64 << (attempts - 1).min(7))).min(1800).max(wait);
    cp["nextAt"] = json!(now + Duration::seconds(backoff));
    if failed {
        cp["finishedAt"] = json!(now);
    }
}

impl MailReconciliation {
    async fn interval(&mut self) -> Duration {
        let Some(id) = self.webhook_destination.as_deref() else {
            return Duration::seconds(30);
        };
        let now = Utc::now();
        let active = if let Some((expires, active)) =
            self.webhook_health.filter(|(expires, _)| *expires > now)
        {
            let _ = expires;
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
            self.webhook_health = Some((now + Duration::seconds(30), active));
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
        self.archive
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
        self.archive_dirty = true;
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
                if cp["mode"] == "full" {
                    let _ = self.folders(account).await;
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
                    cp["phase"] = json!("reconciling");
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
                            self.write(account, row, at, sweep.as_deref()).await?;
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
                            Err(error) if is_invalid_record(&error) => {
                                // Persist trustworthy metadata/unread without inventing a body,
                                // and quarantine only this message with bounded backoff so healthy
                                // incremental sync keeps moving forward.
                                if valid_metadata {
                                    self.write(account, row, at, sweep.as_deref()).await?;
                                    quarantine_bad_body(cp, &id, at);
                                } else {
                                    defer_bad_row(cp);
                                }
                            }
                            Err(error) => return Err(error),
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
                        continue;
                    }
                    if cp
                        .get("badBodies")
                        .and_then(|m| m.get(id))
                        .is_some_and(|entry| {
                            entry["manual"] == true
                                || (cp.get("manualRequestedAt").is_none()
                                    && bad_body_should_skip(cp, id, at))
                        })
                    {
                        continue;
                    }
                    let observed = Utc::now();
                    match self.full_message(account, id, false).await {
                        Ok(Some(row)) => {
                            let was_quarantined =
                                cp.get("badBodies").and_then(|m| m.get(id)).is_some();
                            clear_bad_body(cp, id);
                            if was_quarantined
                                && let Some(thread_id) = valid_ref(&row["thread_id"])
                                && let Some(body) = row["body"].as_str()
                            {
                                if self
                                    .archive
                                    .write_message_body_only(&account.id, thread_id, id, body)
                                    .await
                                    .is_ok()
                                {
                                    self.archive_dirty = true;
                                }
                            } else {
                                self.write(account, &row, observed, None).await?;
                            }
                        }
                        Ok(None) => {
                            clear_bad_body(cp, id);
                            self.mark_missing_dirty(grant, id, observed).await?;
                        }
                        Err(error) if is_invalid_record(&error) => {
                            quarantine_bad_body(cp, id, at);
                        }
                        Err(error) => return Err(error),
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
                    let delay = self.interval().await;
                    finish(cp, at, delay);
                } else {
                    for id in &ids {
                        let observed = Utc::now();
                        match self.full_message(account, id, true).await {
                            Ok(Some(row)) => {
                                self.write(account, &row, observed, Some(sweep)).await?
                            }
                            Ok(None) => {
                                self.mark_missing_dirty(grant, id, observed).await?;
                            }
                            Err(error) if is_invalid_record(&error) => defer_bad_row(cp),
                            Err(error) => return Err(error),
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
            .claim(&app, region, &account.id, &lease)
            .await?
        else {
            return Ok(false);
        };
        clear(&mut checkpoint, &["lease", "leaseUntil", "nextAt"]);
        let now = Utc::now();
        // Leave enough time to persist work or a retry before the five-minute DB lease expires.
        let mut pending = checkpoint.clone();
        let poll_head = history_head_due(&pending, now);
        if poll_head {
            self.poll_history_head(account, &mut pending, now).await;
        } else {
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
        // history scanner. Replaying a failed page's successful writes is safe.
        let mut next = head.clone();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(30),
            self.page(account, &mut next),
        )
        .await;
        cp["historyHeadYield"] = json!(true);
        match result {
            Ok(Ok(())) if next["mode"].is_string() => {
                next["attempts"] = json!(0);
                cp["historyHead"] = next;
                cp["historyHeadNextAt"] = json!(now);
            }
            Ok(Ok(())) => {
                if next["state"] == "complete"
                    && let Some(started) = started
                {
                    cp["historyHeadWatermark"] = json!(started);
                }
                clear(cp, &["historyHead"]);
                cp["historyHeadNextAt"] = json!(
                    time(&next, "nextAt")
                        .unwrap_or(now + Duration::seconds(HISTORY_HEAD_POLL_SECONDS))
                );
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
        for account in self.accounts.list_accounts().await? {
            if stopping() {
                break;
            }
            match self.run_account(&account).await {
                Ok(true) => {
                    if let Some(ref infra) = self.infra {
                        crate::state::invalidate_mail_scope_with_infra(
                            infra,
                            &self.settings.application_id,
                            self.settings.region_str(),
                            &account.id,
                        )
                        .await;
                    }
                }
                Ok(false) => {}
                Err(_) => {
                    eprintln!("Mail archive database operation failed.");
                }
            }
        }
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
        clear_bad_body(&mut cp, "msg-bad");
        assert!(cp.get("badBodies").is_none());
    }
}
