use chrono::{DateTime, Duration, Utc};
use getrich_db::{
    mail_archive::MailArchiveStore,
    nylas_bindings::{PostgresNylasStore, StoredNylasAccount},
    pool::DbError,
};
use getrich_integrations::nylas::{NylasClient, NylasError, NylasSettings};
use serde_json::{Value, json};
use std::collections::HashSet;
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
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 1024 && !s.contains('\0'))
}

fn next_cursor(page: &Value, current: Option<&str>) -> Result<Option<String>, ReconcileError> {
    match page.get("next_cursor") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) if s.len() <= 8192 && Some(s.as_str()) != current => {
            Ok(Some(s.clone()))
        }
        _ => Err(invalid()),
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

fn begin(cp: &mut Value, now: DateTime<Utc>) {
    if cp["mode"].is_string() {
        return;
    }
    let full = time(cp, "lastFullAt");
    let mode = if full.is_none_or(|t| now - t >= Duration::days(1)) {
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
    cp["folderIndex"] = json!(0);
    cp["phase"] = json!("listing");
}

fn finish(cp: &mut Value, now: DateTime<Utc>, delay: Duration) {
    let full = cp["mode"] == "full";
    let repair = cp["mode"] == "repair";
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
    }
    if !repair {
        cp["lastRunAt"] = cp["runStartedAt"].clone();
    }
    cp["state"] = json!("complete");
    cp["nextAt"] = json!(now + delay);
    clear(
        cp,
        &[
            "mode",
            "folders",
            "folderIndex",
            "cursor",
            "runStartedAt",
            "receivedAfter",
            "phase",
            "repairRefs",
            "repairNextCursor",
            "manualRequestedAt",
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
        let mut seen = HashSet::new();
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
            if cursor.is_none() {
                return Ok(ids);
            }
        }
        Err(invalid())
    }

    async fn full_message(
        &self,
        account: &StoredNylasAccount,
        id: &str,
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
            Err(error) if error.code == "provider_not_found" => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    async fn write(
        &self,
        account: &StoredNylasAccount,
        row: &Value,
        at: DateTime<Utc>,
        sweep: Option<&str>,
    ) -> Result<(), ReconcileError> {
        Ok(self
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
            .await?)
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
            Some(cp["runStartedAt"].as_str().ok_or_else(invalid)?)
        } else {
            None
        };
        match cp["phase"].as_str() {
            Some("listing") if i >= folders.len() => {
                if full {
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
                let mut ids = Vec::with_capacity(messages.len());
                for row in messages {
                    ids.push(valid_ref(&row["id"]).ok_or_else(invalid)?.to_owned());
                    if !repair && valid_ref(&row["thread_id"]).is_none() {
                        return Err(invalid());
                    }
                }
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
                    for (row, id) in messages.iter().zip(ids) {
                        if existing.contains(&id) {
                            self.write(account, row, at, sweep).await?;
                            continue;
                        }
                        let observed = Utc::now();
                        if let Some(mut detailed) = self.full_message(account, &id).await? {
                            let mut merged = row.as_object().cloned().ok_or_else(invalid)?;
                            merged.append(detailed.as_object_mut().ok_or_else(invalid)?);
                            self.write(account, &Value::Object(merged), observed, sweep)
                                .await?;
                            existing.insert(id);
                        }
                    }
                    if next.is_none() {
                        cp["folderIndex"] = json!(i + 1);
                    }
                    cp["cursor"] = json!(next);
                }
                cp["cursorResets"] = json!(0);
            }
            Some("repairing") => {
                let refs = cp["repairRefs"].as_array().ok_or_else(invalid)?;
                let batch = refs
                    .iter()
                    .take(10)
                    .map(|v| valid_ref(v).map(str::to_owned).ok_or_else(invalid))
                    .collect::<Result<Vec<_>, _>>()?;
                let existing = self.archive.existing(app, region, grant, &batch).await?;
                for id in &batch {
                    if existing.contains(id) {
                        continue;
                    }
                    let observed = Utc::now();
                    if let Some(row) = self.full_message(account, id).await? {
                        self.write(account, &row, observed, None).await?;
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
                let sweep = sweep.ok_or_else(invalid)?;
                let ids = self.archive.missing(app, region, grant, sweep).await?;
                if ids.is_empty() {
                    let delay = self.interval().await;
                    finish(cp, at, delay);
                } else {
                    for id in ids {
                        let observed = Utc::now();
                        if let Some(row) = self.full_message(account, &id).await? {
                            self.write(account, &row, observed, Some(sweep)).await?;
                        } else {
                            self.archive
                                .mark_missing(app, region, grant, &id, sweep)
                                .await?;
                        }
                    }
                }
            }
            _ => return Err(invalid()),
        }
        Ok(())
    }

    async fn run_account(&mut self, account: &StoredNylasAccount) -> Result<(), DbError> {
        let app = self.settings.application_id.clone();
        let region = self.settings.region_str();
        let lease = Uuid::new_v4().to_string();
        let Some(mut checkpoint) = self
            .archive
            .claim(&app, region, &account.id, &lease)
            .await?
        else {
            return Ok(());
        };
        clear(&mut checkpoint, &["lease", "leaseUntil", "nextAt"]);
        // Leave enough time to persist work or a retry before the five-minute DB lease expires.
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(240),
            self.page(account, &mut checkpoint),
        )
        .await;
        match result {
            Ok(Ok(())) => {
                checkpoint["attempts"] = json!(0);
                clear(&mut checkpoint, &["error"]);
            }
            Ok(Err(error)) => postpone(&mut checkpoint, error, Utc::now()),
            Err(_) => postpone(
                &mut checkpoint,
                NylasError::new("provider_unavailable", None).into(),
                Utc::now(),
            ),
        }
        self.archive
            .commit(&app, region, &account.id, &lease, &checkpoint)
            .await?;
        Ok(())
    }

    /// Run at most one checkpoint page per linked mailbox; no in-memory paging state.
    pub async fn tick(&mut self) -> Result<(), DbError> {
        self.tick_until(|| false).await
    }

    pub async fn tick_until(&mut self, stopping: impl Fn() -> bool) -> Result<(), DbError> {
        for account in self.accounts.list_accounts().await? {
            if stopping() {
                break;
            }
            if self.run_account(&account).await.is_err() {
                eprintln!("Mail archive database operation failed.");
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
    fn rejects_cursor_cycles_and_malformed_page() {
        assert!(next_cursor(&json!({"next_cursor":"a"}), Some("a")).is_err());
        assert!(next_cursor(&json!({"next_cursor":42}), None).is_err());
        assert!(rows(&json!({"data":null})).is_err());
        assert_eq!(next_cursor(&json!({"next_cursor":""}), None).unwrap(), None);
    }
}
