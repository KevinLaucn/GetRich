use chrono::{DateTime, Utc};
use getrich_core::contracts::{
    FrankfurterLastStatus, FrankfurterSettings, FrankfurterSyncFrequency,
};
use getrich_core::validation::is_valid_currency_code;
use serde_json::Value;
use sqlx::{PgPool, Row};
use std::collections::HashSet;

use crate::pool::DbError;

pub fn frankfurter_subject(production_admin: bool, email: &str) -> String {
    let namespace = if production_admin {
        "production-admin"
    } else {
        "local-preview"
    };
    format!("{namespace}:{email}")
}

pub fn default_frankfurter_settings() -> FrankfurterSettings {
    FrankfurterSettings {
        api_url: getrich_core::contracts::FRANKFURTER_PUBLIC_API.into(),
        enabled: false,
        base_currency: "CNY".to_string(),
        enabled_assets: vec![
            "USD".to_string(),
            "EUR".to_string(),
            "GBP".to_string(),
            "JPY".to_string(),
            "CAD".to_string(),
            "AUD".to_string(),
            "XAU".to_string(),
        ],
        sync_frequency: FrankfurterSyncFrequency::Hourly,
        last_status: FrankfurterLastStatus::Unverified,
        last_checked_at: None,
    }
}

pub fn normalize_assets(list: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for code in list {
        let upper = code.trim().to_uppercase();
        if is_valid_currency_code(&upper) && seen.insert(upper.clone()) {
            result.push(upper);
        }
    }
    result
}

#[derive(Debug, Clone)]
pub struct FrankfurterRecord {
    pub settings: FrankfurterSettings,
    pub revision: Option<String>,
}

#[derive(Clone)]
pub struct FrankfurterStore {
    pool: PgPool,
}

impl FrankfurterStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn read_record(&self, subject: &str) -> Result<Option<FrankfurterRecord>, DbError> {
        let row = sqlx::query(
            "SELECT api_url, enabled, base_currency, enabled_assets, sync_frequency, last_status, last_checked_at,
                    updated_at::text AS revision
               FROM facai.frankfurter_settings WHERE subject = $1",
        )
        .bind(subject)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| row_to_record(&r)))
    }

    pub async fn read(&self, subject: &str) -> Result<FrankfurterSettings, DbError> {
        Ok(self
            .read_record(subject)
            .await?
            .map(|r| r.settings)
            .unwrap_or_else(default_frankfurter_settings))
    }

    pub async fn upsert_if_unchanged(
        &self,
        subject: &str,
        next: &FrankfurterSettings,
        previous_revision: Option<&str>,
    ) -> Result<Option<FrankfurterSettings>, DbError> {
        let freq_str = match next.sync_frequency {
            FrankfurterSyncFrequency::Every15m => "15m",
            FrankfurterSyncFrequency::Hourly => "hourly",
            FrankfurterSyncFrequency::Every6h => "6h",
            FrankfurterSyncFrequency::Daily => "daily",
        };
        let status_str = match next.last_status {
            FrankfurterLastStatus::Healthy => "healthy",
            FrankfurterLastStatus::Error => "error",
            FrankfurterLastStatus::Unverified => "unverified",
        };
        let checked_at: Option<DateTime<Utc>> = next
            .last_checked_at
            .as_deref()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.with_timezone(&Utc));

        let assets_json =
            serde_json::to_value(&next.enabled_assets).unwrap_or(Value::Array(vec![]));

        let row = sqlx::query(
            "INSERT INTO facai.frankfurter_settings AS settings (
               subject, enabled, base_currency, enabled_assets, sync_frequency, last_status, last_checked_at, updated_at, api_url
             ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, NOW(), $9)
             ON CONFLICT (subject) DO UPDATE SET
               enabled = EXCLUDED.enabled,
               api_url = EXCLUDED.api_url,
               base_currency = EXCLUDED.base_currency,
               enabled_assets = EXCLUDED.enabled_assets,
               sync_frequency = EXCLUDED.sync_frequency,
               last_status = EXCLUDED.last_status,
               last_checked_at = EXCLUDED.last_checked_at,
               updated_at = GREATEST(clock_timestamp(), settings.updated_at + interval '1 microsecond')
             WHERE settings.updated_at = $8::timestamptz
             RETURNING api_url, enabled, base_currency, enabled_assets, sync_frequency, last_status, last_checked_at",
        )
        .bind(subject)
        .bind(next.enabled)
        .bind(&next.base_currency)
        .bind(assets_json)
        .bind(freq_str)
        .bind(status_str)
        .bind(checked_at)
        .bind(previous_revision)
        .bind(&next.api_url)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| row_to_record(&r).settings))
    }
}

fn row_to_record(row: &sqlx::postgres::PgRow) -> FrankfurterRecord {
    let enabled: bool = row.try_get("enabled").unwrap_or(false);
    let base_currency: String = row
        .try_get::<String, _>("base_currency")
        .ok()
        .filter(|s| !s.is_empty())
        .map(|s| s.to_uppercase())
        .unwrap_or_else(|| "CNY".to_string());

    let assets_val: Option<Value> = row.try_get("enabled_assets").ok();
    let enabled_assets = match assets_val {
        Some(Value::Array(arr)) => {
            let list: Vec<String> = arr
                .into_iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect();
            normalize_assets(&list)
        }
        _ => default_frankfurter_settings().enabled_assets,
    };

    let sync_frequency = match row.try_get::<String, _>("sync_frequency").ok().as_deref() {
        Some("15m") => FrankfurterSyncFrequency::Every15m,
        Some("6h") => FrankfurterSyncFrequency::Every6h,
        Some("daily") => FrankfurterSyncFrequency::Daily,
        _ => FrankfurterSyncFrequency::Hourly,
    };

    let last_status = match row.try_get::<String, _>("last_status").ok().as_deref() {
        Some("healthy") => FrankfurterLastStatus::Healthy,
        Some("error") => FrankfurterLastStatus::Error,
        _ => FrankfurterLastStatus::Unverified,
    };

    let last_checked_at: Option<String> = row
        .try_get::<Option<DateTime<Utc>>, _>("last_checked_at")
        .ok()
        .flatten()
        .map(|dt| dt.to_rfc3339());

    let revision: Option<String> = row.try_get("revision").ok();

    FrankfurterRecord {
        settings: FrankfurterSettings {
            api_url: row.get("api_url"),
            enabled,
            base_currency,
            enabled_assets,
            sync_frequency,
            last_status,
            last_checked_at,
        },
        revision,
    }
}
