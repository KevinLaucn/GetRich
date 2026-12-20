use getrich_core::mail_translation_contracts::{
    MailTranslationMessageResponse, MailTranslationMode, MailTranslationPreferences,
    MailTranslationProvider, MailTranslationStatus,
};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::jobs::{BackgroundJobQueue, SYSTEM_WORKSPACE_ID};
use crate::pool::DbError;

pub const QUEUE: &str = "mail_translation";
pub const JOB_KIND: &str = "translate_mail";

#[derive(Clone)]
pub struct MailTranslationStore(PgPool);

#[derive(Clone, Copy)]
pub struct MailTranslationScope<'a> {
    pub subject: &'a str,
    pub app_id: &'a str,
    pub region: &'a str,
}

#[derive(Clone, Copy)]
pub struct MailTranslationMessageScope<'a> {
    pub scope: MailTranslationScope<'a>,
    pub grant: &'a str,
    pub thread: &'a str,
    pub message: &'a str,
}

#[derive(Clone, Copy)]
pub struct MailTranslationLease {
    pub reference: Uuid,
    pub job: Uuid,
    pub token: Uuid,
}

#[derive(Debug)]
pub struct MailTranslationSource {
    pub provider: MailTranslationProvider,
    pub target: String,
    pub body: Option<String>,
    pub done: bool,
    pub too_large: bool,
    pub automatic: bool,
}

impl MailTranslationStore {
    pub fn new(pool: PgPool) -> Self {
        Self(pool)
    }

    pub fn pool(&self) -> &PgPool {
        &self.0
    }

    pub fn queue(&self) -> BackgroundJobQueue {
        BackgroundJobQueue::new(self.0.clone(), SYSTEM_WORKSPACE_ID, QUEUE)
            .expect("static translation queue name")
    }

    pub async fn preferences(&self, subject: &str) -> Result<MailTranslationPreferences, DbError> {
        let row = sqlx::query(
            "SELECT enabled,mode,provider,target_language,ai_provider_id,ai_model_id
             FROM facai.mail_translation_preferences WHERE subject=$1",
        )
        .bind(subject)
        .fetch_optional(&self.0)
        .await?;
        Ok(match row {
            None => MailTranslationPreferences::default(),
            Some(row) => MailTranslationPreferences {
                enabled: row.try_get("enabled")?,
                mode: if row.try_get::<String, _>("mode")? == "automatic" {
                    MailTranslationMode::Automatic
                } else {
                    MailTranslationMode::Manual
                },
                provider: provider(row.try_get("provider")?),
                target_language: row.try_get("target_language")?,
                ai_provider_id: row
                    .try_get::<Option<String>, _>("ai_provider_id")?
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty()),
                ai_model_id: row
                    .try_get::<Option<String>, _>("ai_model_id")?
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty()),
            },
        })
    }

    pub async fn put_preferences(
        &self,
        subject: &str,
        prefs: &MailTranslationPreferences,
    ) -> Result<(), DbError> {
        let ai_provider_id = prefs
            .ai_provider_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let ai_model_id = prefs
            .ai_model_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());
        sqlx::query(
            "INSERT INTO facai.mail_translation_preferences AS p
               (subject,enabled,mode,provider,target_language,ai_provider_id,ai_model_id,auto_since)
             VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN $2 AND $3='automatic' THEN clock_timestamp() END)
             ON CONFLICT (subject) DO UPDATE SET
               enabled=excluded.enabled, mode=excluded.mode, provider=excluded.provider,
               target_language=excluded.target_language,
               ai_provider_id=excluded.ai_provider_id,
               ai_model_id=excluded.ai_model_id,
               revision=gen_random_uuid(),
               auto_since=CASE WHEN excluded.enabled AND excluded.mode='automatic'
                 THEN coalesce(p.auto_since, excluded.auto_since) END
             WHERE (p.enabled,p.mode,p.provider,p.target_language,p.ai_provider_id,p.ai_model_id) IS DISTINCT FROM
                   (excluded.enabled,excluded.mode,excluded.provider,excluded.target_language,excluded.ai_provider_id,excluded.ai_model_id)",
        )
        .bind(subject)
        .bind(prefs.enabled)
        .bind(prefs.mode.as_str())
        .bind(prefs.provider.as_str())
        .bind(&prefs.target_language)
        .bind(ai_provider_id)
        .bind(ai_model_id)
        .execute(&self.0)
        .await?;
        Ok(())
    }

    pub async fn message(
        &self,
        m: MailTranslationMessageScope<'_>,
    ) -> Result<MailTranslationMessageResponse, DbError> {
        let row = sqlx::query("SELECT * FROM facai.read_local_mail_translation($1,$2,$3,$4,$5,$6)")
            .bind(m.scope.app_id)
            .bind(m.scope.region)
            .bind(m.grant)
            .bind(m.thread)
            .bind(m.message)
            .bind(m.scope.subject)
            .fetch_optional(&self.0)
            .await?;
        Ok(match row {
            None => MailTranslationMessageResponse::default(),
            Some(row) => {
                let status = match row.try_get::<&str, _>("status")? {
                    "ready" => MailTranslationStatus::Ready,
                    "pending" => MailTranslationStatus::Pending,
                    "failed" => MailTranslationStatus::Failed,
                    _ => MailTranslationStatus::Missing,
                };
                MailTranslationMessageResponse {
                    status,
                    translated_text: row.try_get("translated_text")?,
                    error_code: row.try_get("error_code")?,
                }
            }
        })
    }

    pub async fn request_message(
        &self,
        m: MailTranslationMessageScope<'_>,
        retry: bool,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.request_local_mail_translation($1,$2,$3,$4,$5,$6,$7)")
                .bind(m.scope.app_id)
                .bind(m.scope.region)
                .bind(m.grant)
                .bind(m.thread)
                .bind(m.message)
                .bind(m.scope.subject)
                .bind(retry)
                .fetch_one(&self.0)
                .await?,
        )
    }

    pub async fn source(
        &self,
        scope: MailTranslationScope<'_>,
        lease: MailTranslationLease,
    ) -> Result<Option<MailTranslationSource>, DbError> {
        let row =
            sqlx::query("SELECT * FROM facai.local_mail_translation_job_source($1,$2,$3,$4,$5,$6)")
                .bind(lease.reference)
                .bind(lease.job)
                .bind(lease.token)
                .bind(scope.subject)
                .bind(scope.app_id)
                .bind(scope.region)
                .fetch_optional(&self.0)
                .await?;
        row.map(|row| {
            Ok(MailTranslationSource {
                provider: provider(row.try_get("provider")?),
                target: row.try_get("target_language")?,
                body: row.try_get("body")?,
                done: row.try_get("done")?,
                too_large: row.try_get("too_large")?,
                automatic: row.try_get("automatic")?,
            })
        })
        .transpose()
    }

    pub async fn save_result(
        &self,
        scope: MailTranslationScope<'_>,
        lease: MailTranslationLease,
        result: &str,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.finish_local_mail_translation($1,$2,$3,$4,$5,$6,$7)")
                .bind(lease.reference)
                .bind(lease.job)
                .bind(lease.token)
                .bind(scope.subject)
                .bind(scope.app_id)
                .bind(scope.region)
                .bind(result)
                .fetch_one(&self.0)
                .await?,
        )
    }
}

fn provider(value: &str) -> MailTranslationProvider {
    if value == "ai" {
        MailTranslationProvider::Ai
    } else {
        MailTranslationProvider::Google
    }
}
