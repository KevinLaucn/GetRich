use getrich_core::contracts::{
    BlockedSender, MailPreferences, MailPreferencesPatch, RemoteImagesMode, ReplyMode,
};
use serde_json::Value;
use sqlx::{PgPool, Row};

use crate::pool::{DbError, is_pg_undefined_or_permission};

#[derive(Clone)]
pub struct AccountMailPreferencesStore {
    pool: PgPool,
}

impl AccountMailPreferencesStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn read(&self, subject: &str) -> Result<MailPreferences, DbError> {
        let versions = [
            "read_local_account_mail_preferences_v8",
            "read_local_account_mail_preferences_v7",
            "read_local_account_mail_preferences_v6",
            "read_local_account_mail_preferences_v5",
            "read_local_account_mail_preferences_v4",
            "read_local_account_mail_preferences_v3",
            "read_local_account_mail_preferences_v2",
            "read_local_account_mail_preferences",
        ];

        for (idx, fn_name) in versions.iter().enumerate() {
            let sql = format!("SELECT * FROM facai.{fn_name}($1)");
            match sqlx::query(&sql).bind(subject).fetch_one(&self.pool).await {
                Ok(row) => return Ok(row_to_preferences(&row)),
                Err(err) if is_pg_undefined_or_permission(&err) && idx + 1 < versions.len() => {
                    continue;
                }
                Err(err) => return Err(DbError::Sqlx(err)),
            }
        }
        unreachable!()
    }

    pub async fn update(
        &self,
        subject: &str,
        patch: &MailPreferencesPatch,
    ) -> Result<MailPreferences, DbError> {
        let mode_str: Option<&str> = match patch.mail_remote_images_mode {
            Some(RemoteImagesMode::Manual) => Some("manual"),
            Some(RemoteImagesMode::Always) => Some("always"),
            Some(RemoteImagesMode::Never) => Some("never"),
            None => patch
                .mail_remote_images_enabled
                .map(|b| if b { "always" } else { "manual" }),
        };

        let reply_mode_str: Option<&str> = patch.mail_default_reply_mode.map(|m| match m {
            ReplyMode::Reply => "reply",
            ReplyMode::ReplyAll => "replyAll",
        });

        let blocked_senders_json: Option<Value> = patch.mail_blocked_senders.as_ref().map(|list| {
            let normalized: Vec<Value> = list
                .iter()
                .filter(|item| item.email.contains('@'))
                .take(500)
                .map(|item| {
                    serde_json::json!({
                        "email": item.email.trim().to_lowercase(),
                        "name": item.name.as_deref().unwrap_or("").trim().chars().take(128).collect::<String>(),
                        "blockedAt": item.blocked_at.as_deref().unwrap_or("").chars().take(64).collect::<String>(),
                    })
                })
                .collect();
            Value::Array(normalized)
        });

        // Try v8
        let v8_res = sqlx::query(
            "SELECT * FROM facai.update_local_account_mail_preferences_v8($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19)",
        )
        .bind(subject)
        .bind(mode_str)
        .bind(patch.mail_open_tracking_enabled)
        .bind(patch.mail_block_trackers_enabled)
        .bind(patch.mail_notifications_enabled)
        .bind(patch.mail_notification_scope.as_deref())
        .bind(patch.mail_notification_preview)
        .bind(patch.mail_notification_sound)
        .bind(patch.quiet_hours_enabled)
        .bind(patch.quiet_hours_start.as_deref())
        .bind(patch.quiet_hours_end.as_deref())
        .bind(patch.browser_notifications_enabled)
        .bind(patch.mail_default_send_account.as_deref())
        .bind(reply_mode_str)
        .bind(patch.mail_undo_send_seconds)
        .bind(patch.mail_auto_archive_on_send)
        .bind(blocked_senders_json.clone())
        .bind(patch.chat_notifications_enabled)
        .bind(patch.task_notifications_enabled)
        .fetch_one(&self.pool)
        .await;

        match v8_res {
            Ok(row) => return Ok(row_to_preferences(&row)),
            Err(err) if !is_pg_undefined_or_permission(&err) => return Err(DbError::Sqlx(err)),
            Err(_) => {}
        }

        // Try v7
        let v7_res = sqlx::query(
            "SELECT * FROM facai.update_local_account_mail_preferences_v7($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18)",
        )
        .bind(subject)
        .bind(mode_str)
        .bind(patch.mail_open_tracking_enabled)
        .bind(patch.mail_block_trackers_enabled)
        .bind(patch.mail_notifications_enabled)
        .bind(patch.mail_notification_scope.as_deref())
        .bind(patch.mail_notification_preview)
        .bind(patch.mail_notification_sound)
        .bind(patch.quiet_hours_enabled)
        .bind(patch.quiet_hours_start.as_deref())
        .bind(patch.quiet_hours_end.as_deref())
        .bind(patch.browser_notifications_enabled)
        .bind(patch.mail_default_send_account.as_deref())
        .bind(reply_mode_str)
        .bind(patch.mail_undo_send_seconds)
        .bind(patch.mail_auto_archive_on_send)
        .bind(blocked_senders_json.clone())
        .bind(patch.chat_notifications_enabled)
        .fetch_one(&self.pool)
        .await;

        match v7_res {
            Ok(row) => return Ok(row_to_preferences(&row)),
            Err(err) if !is_pg_undefined_or_permission(&err) => return Err(DbError::Sqlx(err)),
            Err(_) => {}
        }

        // Try v6
        let v6_res = sqlx::query(
            "SELECT * FROM facai.update_local_account_mail_preferences_v6($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)",
        )
        .bind(subject)
        .bind(mode_str)
        .bind(patch.mail_open_tracking_enabled)
        .bind(patch.mail_block_trackers_enabled)
        .bind(patch.mail_notifications_enabled)
        .bind(patch.mail_notification_scope.as_deref())
        .bind(patch.mail_notification_preview)
        .bind(patch.mail_notification_sound)
        .bind(patch.quiet_hours_enabled)
        .bind(patch.quiet_hours_start.as_deref())
        .bind(patch.quiet_hours_end.as_deref())
        .bind(patch.browser_notifications_enabled)
        .bind(patch.mail_default_send_account.as_deref())
        .bind(reply_mode_str)
        .bind(patch.mail_undo_send_seconds)
        .bind(patch.mail_auto_archive_on_send)
        .bind(blocked_senders_json)
        .fetch_one(&self.pool)
        .await;

        match v6_res {
            Ok(row) => return Ok(row_to_preferences(&row)),
            Err(err) if !is_pg_undefined_or_permission(&err) => return Err(DbError::Sqlx(err)),
            Err(_) => {}
        }

        // Try v5
        let v5_res = sqlx::query(
            "SELECT * FROM facai.update_local_account_mail_preferences_v5($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)",
        )
        .bind(subject)
        .bind(mode_str)
        .bind(patch.mail_open_tracking_enabled)
        .bind(patch.mail_block_trackers_enabled)
        .bind(patch.mail_notifications_enabled)
        .bind(patch.mail_notification_scope.as_deref())
        .bind(patch.mail_notification_preview)
        .bind(patch.mail_notification_sound)
        .bind(patch.quiet_hours_enabled)
        .bind(patch.quiet_hours_start.as_deref())
        .bind(patch.quiet_hours_end.as_deref())
        .bind(patch.browser_notifications_enabled)
        .bind(patch.mail_default_send_account.as_deref())
        .bind(reply_mode_str)
        .bind(patch.mail_undo_send_seconds)
        .bind(patch.mail_auto_archive_on_send)
        .fetch_one(&self.pool)
        .await;

        match v5_res {
            Ok(row) => return Ok(row_to_preferences(&row)),
            Err(err) if !is_pg_undefined_or_permission(&err) => return Err(DbError::Sqlx(err)),
            Err(_) => {}
        }

        // Try v4
        let v4_res = sqlx::query(
            "SELECT * FROM facai.update_local_account_mail_preferences_v4($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        )
        .bind(subject)
        .bind(mode_str)
        .bind(patch.mail_open_tracking_enabled)
        .bind(patch.mail_block_trackers_enabled)
        .bind(patch.mail_notifications_enabled)
        .bind(patch.mail_notification_scope.as_deref())
        .bind(patch.mail_notification_preview)
        .bind(patch.mail_notification_sound)
        .bind(patch.quiet_hours_enabled)
        .bind(patch.quiet_hours_start.as_deref())
        .bind(patch.quiet_hours_end.as_deref())
        .bind(patch.browser_notifications_enabled)
        .fetch_one(&self.pool)
        .await;

        match v4_res {
            Ok(row) => return Ok(row_to_preferences(&row)),
            Err(err) if !is_pg_undefined_or_permission(&err) => return Err(DbError::Sqlx(err)),
            Err(_) => {}
        }

        // Legacy fallback
        let legacy_images = mode_str.map(|m| m == "always");
        let row =
            sqlx::query("SELECT * FROM facai.update_local_account_mail_preferences($1,$2,$3)")
                .bind(subject)
                .bind(legacy_images)
                .bind(patch.mail_open_tracking_enabled)
                .fetch_one(&self.pool)
                .await?;
        Ok(row_to_preferences(&row))
    }
}

fn row_to_preferences(row: &sqlx::postgres::PgRow) -> MailPreferences {
    let remote_images_enabled: bool = row.try_get("remote_images_enabled").unwrap_or(false);
    let remote_images_mode_raw: Option<String> = row.try_get("remote_images_mode").ok().flatten();
    let mode = match remote_images_mode_raw.as_deref() {
        Some("manual") => RemoteImagesMode::Manual,
        Some("always") => RemoteImagesMode::Always,
        Some("never") => RemoteImagesMode::Never,
        _ => {
            if remote_images_enabled {
                RemoteImagesMode::Always
            } else {
                RemoteImagesMode::Manual
            }
        }
    };

    let open_tracking_enabled: bool = row.try_get("open_tracking_enabled").unwrap_or(false);
    let block_trackers_enabled: bool = row
        .try_get::<Option<bool>, _>("block_trackers_enabled")
        .ok()
        .flatten()
        .unwrap_or(true);
    let mail_notifications_enabled: bool = row
        .try_get::<Option<bool>, _>("mail_notifications_enabled")
        .ok()
        .flatten()
        .unwrap_or(true);
    let mail_notification_scope: String = row
        .try_get::<Option<String>, _>("mail_notification_scope")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "all".to_string());
    let mail_notification_preview: bool = row
        .try_get::<Option<bool>, _>("mail_notification_preview")
        .ok()
        .flatten()
        .unwrap_or(true);
    let mail_notification_sound: bool = row
        .try_get::<Option<bool>, _>("mail_notification_sound")
        .ok()
        .flatten()
        .unwrap_or(false);
    let quiet_hours_enabled: bool = row
        .try_get::<Option<bool>, _>("quiet_hours_enabled")
        .ok()
        .flatten()
        .unwrap_or(false);
    let quiet_hours_start: String = row
        .try_get::<Option<String>, _>("quiet_hours_start")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "22:00".to_string());
    let quiet_hours_end: String = row
        .try_get::<Option<String>, _>("quiet_hours_end")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "08:00".to_string());
    let browser_notifications_enabled: bool = row
        .try_get::<Option<bool>, _>("browser_notifications_enabled")
        .ok()
        .flatten()
        .unwrap_or(false);
    let default_send_account: String = row
        .try_get::<Option<String>, _>("default_send_account")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "primary".to_string());
    let default_reply_mode_raw: Option<String> = row.try_get("default_reply_mode").ok().flatten();
    let default_reply_mode = if default_reply_mode_raw.as_deref() == Some("replyAll") {
        ReplyMode::ReplyAll
    } else {
        ReplyMode::Reply
    };
    let undo_send_raw: i32 = row
        .try_get::<Option<i32>, _>("undo_send_seconds")
        .ok()
        .flatten()
        .unwrap_or(5);
    let undo_send_seconds = if [0, 3, 5, 10].contains(&undo_send_raw) {
        undo_send_raw
    } else {
        5
    };
    let auto_archive_on_send: bool = row
        .try_get::<Option<bool>, _>("auto_archive_on_send")
        .ok()
        .flatten()
        .unwrap_or(true);

    let blocked_senders_val: Option<Value> = row.try_get("blocked_senders").ok().flatten();
    let mail_blocked_senders = match blocked_senders_val {
        Some(Value::Array(arr)) => arr
            .into_iter()
            .filter_map(|item| {
                let obj = item.as_object()?;
                let email = obj.get("email")?.as_str()?.trim().to_lowercase();
                if !email.contains('@') {
                    return None;
                }
                let name = obj
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .or_else(|| Some(String::new()));
                let blocked_at = obj
                    .get("blockedAt")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
                    .or_else(|| Some(String::new()));
                Some(BlockedSender {
                    email,
                    name,
                    blocked_at,
                })
            })
            .collect(),
        _ => Vec::new(),
    };

    let chat_notifications_enabled: bool = row
        .try_get::<Option<bool>, _>("chat_notifications_enabled")
        .ok()
        .flatten()
        .unwrap_or(true);

    let task_notifications_enabled: bool = row
        .try_get::<Option<bool>, _>("task_notifications_enabled")
        .ok()
        .flatten()
        .unwrap_or(true);

    MailPreferences {
        mail_remote_images_enabled: mode == RemoteImagesMode::Always,
        mail_remote_images_mode: mode,
        mail_open_tracking_enabled: open_tracking_enabled,
        mail_block_trackers_enabled: block_trackers_enabled,
        mail_notifications_enabled,
        chat_notifications_enabled,
        task_notifications_enabled,
        mail_notification_scope,
        mail_notification_preview,
        mail_notification_sound,
        quiet_hours_enabled,
        quiet_hours_start,
        quiet_hours_end,
        browser_notifications_enabled,
        mail_default_send_account: default_send_account,
        mail_default_reply_mode: default_reply_mode,
        mail_undo_send_seconds: undo_send_seconds,
        mail_auto_archive_on_send: auto_archive_on_send,
        mail_blocked_senders,
    }
}
