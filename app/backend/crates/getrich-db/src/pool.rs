use regex::Regex;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use std::sync::LazyLock;
use std::time::Duration;
use thiserror::Error;

static SECRET_HEX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").unwrap());

#[derive(Debug, Error)]
pub enum DbError {
    #[error("Invalid database secret.")]
    InvalidSecret,
    #[error("Failed to read database secret: {0}")]
    SecretIo(#[from] std::io::Error),
    #[error("Database error: {0}")]
    Sqlx(#[from] sqlx::Error),
    #[error("Invalid job input: {0}")]
    InvalidInput(String),
    #[error("Background job dedupe conflict.")]
    DedupeConflict,
}

#[derive(Debug, Clone, Copy)]
pub enum DbRole {
    App,
    WebhookIngress,
    MailSyncWorker,
    MailPixel,
}

impl DbRole {
    pub fn username(&self) -> &'static str {
        match self {
            DbRole::App => "getrich_mail_app",
            DbRole::WebhookIngress => "getrich_mail_webhook",
            DbRole::MailSyncWorker => "getrich_mail_sync",
            DbRole::MailPixel => "getrich_mail_pixel",
        }
    }

    pub fn password_file_env(&self) -> &'static str {
        match self {
            DbRole::App => "FACAI_MAIL_DB_PASSWORD_FILE",
            DbRole::WebhookIngress => "FACAI_WEBHOOK_DB_PASSWORD_FILE",
            DbRole::MailSyncWorker => "FACAI_SYNC_DB_PASSWORD_FILE",
            DbRole::MailPixel => "FACAI_PIXEL_DB_PASSWORD_FILE",
        }
    }

    pub fn password_env(&self) -> &'static str {
        match self {
            DbRole::App => "GETRICH_MAIL_DB_PASSWORD",
            DbRole::WebhookIngress => "GETRICH_WEBHOOK_DB_PASSWORD",
            DbRole::MailSyncWorker => "GETRICH_SYNC_DB_PASSWORD",
            DbRole::MailPixel => "GETRICH_PIXEL_DB_PASSWORD",
        }
    }

    pub fn max_connections(&self) -> u32 {
        match self {
            DbRole::App => 5,
            DbRole::WebhookIngress => 3,
            DbRole::MailSyncWorker => 4,
            DbRole::MailPixel => 3,
        }
    }

    pub fn statement_timeout_ms(&self) -> u64 {
        match self {
            DbRole::App => 4000,
            DbRole::WebhookIngress => 3000,
            DbRole::MailSyncWorker => 5000,
            DbRole::MailPixel => 1500,
        }
    }
}

pub(crate) fn valid_password(password: &str) -> bool {
    SECRET_HEX_RE.is_match(password)
}

pub(crate) fn configured_database() -> PgConnectOptions {
    let host = std::env::var("FACAI_MAIL_DB_HOST")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "postgres".to_string());
    let port: u16 = std::env::var("FACAI_MAIL_DB_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(5432);
    let database = std::env::var("FACAI_MAIL_DB_NAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "facai".to_string());

    PgConnectOptions::new()
        .host(&host)
        .port(port)
        .database(&database)
}

fn optional_password_source(name: &str) -> Result<Option<String>, DbError> {
    match std::env::var(name) {
        Ok(value) if !value.trim().is_empty() => Ok(Some(value)),
        Ok(_) | Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(DbError::InvalidSecret),
    }
}

async fn role_password(
    password: Option<String>,
    password_file: Option<String>,
) -> Result<String, DbError> {
    let password = match (password, password_file) {
        (Some(password), None) => password,
        (None, Some(path)) => tokio::fs::read_to_string(path.trim())
            .await?
            .trim()
            .to_owned(),
        _ => return Err(DbError::InvalidSecret),
    };
    if !valid_password(&password) {
        return Err(DbError::InvalidSecret);
    }
    Ok(password)
}

pub async fn open_role_pool(role: DbRole) -> Result<PgPool, DbError> {
    let password = role_password(
        optional_password_source(role.password_env())?,
        optional_password_source(role.password_file_env())?,
    )
    .await?;
    let options = configured_database()
        .username(role.username())
        .password(&password);

    let timeout_ms = role.statement_timeout_ms();
    let pool = PgPoolOptions::new()
        .max_connections(role.max_connections())
        .acquire_timeout(Duration::from_millis(4000))
        .after_connect(move |conn, _meta| {
            Box::pin(async move {
                let sql = format!("SET statement_timeout = {timeout_ms}");
                sqlx::query(&sql).execute(conn).await?;
                Ok(())
            })
        })
        .connect_with(options)
        .await?;

    Ok(pool)
}

pub async fn open_url_pool(database_url: &str, max_connections: u32) -> Result<PgPool, DbError> {
    let pool = PgPoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(Duration::from_millis(4000))
        .connect(database_url)
        .await?;
    Ok(pool)
}

pub fn is_pg_undefined_or_permission(err: &sqlx::Error) -> bool {
    if let sqlx::Error::Database(db_err) = err {
        matches!(db_err.code().as_deref(), Some("42883") | Some("42501"))
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn role_password_accepts_one_source_only() {
        let password = "ac".repeat(32);
        assert_eq!(
            role_password(Some(password.clone()), None).await.unwrap(),
            password
        );
        assert!(matches!(
            role_password(Some(password), Some("/not-a-file".into())).await,
            Err(DbError::InvalidSecret)
        ));
        assert!(matches!(
            role_password(Some("invalid".into()), None).await,
            Err(DbError::InvalidSecret)
        ));
    }
}
