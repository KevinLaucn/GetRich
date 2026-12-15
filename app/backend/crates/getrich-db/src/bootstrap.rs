//! One-shot owner operations for a deployment; never used by the HTTP server.
use crate::pool::{DbRole, configured_database, valid_owner_password, valid_password};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::{Digest, Sha256};
use sqlx::{Connection, PgConnection};
use std::collections::HashSet;
use std::time::Duration;
use thiserror::Error;

include!(concat!(env!("OUT_DIR"), "/embedded_migrations.rs"));

const OWNER: &str = "facai_owner";
// Same lock as scripts/facai-db.sh; a session lock protects the entire plan.
const MIGRATION_LOCK: i64 = 8_710_364_851;
const ROLES: [DbRole; 4] = [
    DbRole::App,
    DbRole::WebhookIngress,
    DbRole::MailSyncWorker,
    DbRole::MailPixel,
];

#[derive(Debug, Error)]
pub enum BootstrapError {
    #[error("Set {0} to 64 lowercase hexadecimal characters.")]
    InvalidPassword(&'static str),
    #[error("Set {0} to a non-empty password without control characters.")]
    InvalidOwnerPassword(&'static str),
    #[error("The database owner and each service role need distinct passwords.")]
    SharedPassword,
    #[error("Timed out while connecting to PostgreSQL as the bootstrap owner.")]
    ConnectTimeout,
    #[error("Database bootstrap failed at {0} ({1}).")]
    Database(&'static str, String),
    #[error("Migration history has missing, unknown, or newer versions; refusing to modify it.")]
    LedgerVersion,
    #[error("Checksum mismatch in {0}; restore the original migration before bootstrapping.")]
    LedgerChecksum(&'static str),
    #[error("Expected a dedicated least-privilege database role: {0}.")]
    UnexpectedRole(&'static str),
}

pub struct BootstrapReport {
    pub applied: usize,
    pub already_applied: usize,
}

// Do not print database error text: server details can include SQL or settings.
fn db_error(operation: &'static str, error: sqlx::Error) -> BootstrapError {
    let code = error
        .as_database_error()
        .and_then(|error| error.code())
        .map_or_else(|| "no SQLSTATE".to_owned(), |code| code.into_owned());
    BootstrapError::Database(operation, code)
}

fn required_password(name: &'static str) -> Result<String, BootstrapError> {
    std::env::var(name)
        .ok()
        .filter(|password| valid_password(password))
        .ok_or(BootstrapError::InvalidPassword(name))
}

fn required_owner_password(name: &'static str) -> Result<String, BootstrapError> {
    std::env::var(name)
        .ok()
        .filter(|password| valid_owner_password(password))
        .ok_or(BootstrapError::InvalidOwnerPassword(name))
}

pub async fn bootstrap_from_env() -> Result<BootstrapReport, BootstrapError> {
    let owner_password = required_owner_password("POSTGRES_PASSWORD")?;
    let role_passwords = ROLES
        .into_iter()
        .map(|role| required_password(role.password_env()).map(|password| (role, password)))
        .collect::<Result<Vec<_>, _>>()?;
    let distinct = std::iter::once(owner_password.as_str())
        .chain(role_passwords.iter().map(|(_, password)| password.as_str()))
        .collect::<HashSet<_>>();
    if distinct.len() != 1 + role_passwords.len() {
        return Err(BootstrapError::SharedPassword);
    }
    let options = configured_database()
        .username(OWNER)
        .password(&owner_password);
    let mut conn = tokio::time::timeout(
        Duration::from_secs(10),
        PgConnection::connect_with(&options),
    )
    .await
    .map_err(|_| BootstrapError::ConnectTimeout)?
    .map_err(|error| db_error("owner connection", error))?;
    let result = bootstrap(&mut conn, &role_passwords).await;
    // Closing the dedicated connection releases the advisory lock on success or error.
    let closed = conn
        .close()
        .await
        .map_err(|error| db_error("connection close", error));
    let report = result?;
    closed?;
    Ok(report)
}

fn checksum(sql: &str) -> String {
    hex::encode(Sha256::digest(sql.as_bytes()))
}

fn validate_ledger(ledger: &[(String, String)]) -> Result<(), BootstrapError> {
    if ledger.len() > MIGRATIONS.len() {
        return Err(BootstrapError::LedgerVersion);
    }
    for ((actual_name, actual_checksum), &(name, sql)) in ledger.iter().zip(MIGRATIONS) {
        if actual_name != name {
            return Err(BootstrapError::LedgerVersion);
        }
        if *actual_checksum != checksum(sql) {
            return Err(BootstrapError::LedgerChecksum(name));
        }
    }
    Ok(())
}

async fn bootstrap(
    conn: &mut PgConnection,
    role_passwords: &[(DbRole, String)],
) -> Result<BootstrapReport, BootstrapError> {
    sqlx::raw_sql("SET lock_timeout = '30s';")
        .execute(&mut *conn)
        .await
        .map_err(|error| db_error("lock configuration", error))?;
    sqlx::query("SELECT pg_catalog.pg_advisory_lock($1)")
        .bind(MIGRATION_LOCK)
        .execute(&mut *conn)
        .await
        .map_err(|error| db_error("migration advisory lock", error))?;

    let mut tx = conn
        .begin()
        .await
        .map_err(|error| db_error("ledger", error))?;
    sqlx::raw_sql(
        "CREATE SCHEMA IF NOT EXISTS facai;
         REVOKE CREATE ON SCHEMA public FROM PUBLIC;
         CREATE TABLE IF NOT EXISTS facai.schema_migrations (
           version text PRIMARY KEY,
           checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT now()
         );",
    )
    .execute(&mut *tx)
    .await
    .map_err(|error| db_error("ledger initialization", error))?;
    let ledger: Vec<(String, String)> = sqlx::query_as(
        "SELECT version, checksum FROM facai.schema_migrations ORDER BY version COLLATE \"C\"",
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|error| db_error("ledger read", error))?;
    validate_ledger(&ledger)?;
    tx.commit()
        .await
        .map_err(|error| db_error("ledger commit", error))?;

    for &(version, sql) in &MIGRATIONS[ledger.len()..] {
        // Preserve the original runner's per-file transaction: a migration and
        // its SHA-256 row are committed together, with earlier successes intact.
        let mut tx = conn
            .begin()
            .await
            .map_err(|error| db_error(version, error))?;
        sqlx::raw_sql(sql)
            .execute(&mut *tx)
            .await
            .map_err(|error| db_error(version, error))?;
        sqlx::query("INSERT INTO facai.schema_migrations(version, checksum) VALUES ($1, $2)")
            .bind(version)
            .bind(checksum(sql))
            .execute(&mut *tx)
            .await
            .map_err(|error| db_error(version, error))?;
        tx.commit()
            .await
            .map_err(|error| db_error(version, error))?;
    }

    let mut tx = conn
        .begin()
        .await
        .map_err(|error| db_error("database roles", error))?;
    sqlx::raw_sql(
        "SET LOCAL log_statement = 'none';
         SET LOCAL log_min_error_statement = 'panic';
         SET LOCAL log_min_duration_statement = -1;
         SET LOCAL log_min_duration_sample = -1;
         SET LOCAL log_transaction_sample_rate = 0;",
    )
    .execute(&mut *tx)
    .await
    .map_err(|error| db_error("credential log settings", error))?;
    for (role, password) in role_passwords {
        let name = role.username();
        let least_privilege = sqlx::query_scalar::<_, bool>(
            "SELECT rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole
                 OR rolreplication OR rolbypassrls)
                 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = r.oid)
             FROM pg_catalog.pg_roles r WHERE rolname::text = $1",
        )
        .bind(name)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|error| db_error("role verification", error))?;
        if least_privilege != Some(true) {
            return Err(BootstrapError::UnexpectedRole(name));
        }
        let mut salt = [0_u8; 16];
        rand::rng().fill_bytes(&mut salt);
        let verifier = scram_verifier(password, &salt);
        // PostgreSQL utility statements cannot bind PASSWORD. Both interpolated
        // values have restricted alphabets; the server receives only a verifier.
        sqlx::raw_sql(&format!("ALTER ROLE {name} PASSWORD '{verifier}'"))
            .execute(&mut *tx)
            .await
            .map_err(|error| db_error("role credential update", error))?;
    }
    tx.commit()
        .await
        .map_err(|error| db_error("role credential commit", error))?;

    Ok(BootstrapReport {
        applied: MIGRATIONS.len() - ledger.len(),
        already_applied: ledger.len(),
    })
}

fn scram_verifier(password: &str, salt: &[u8]) -> String {
    const ITERATIONS: u32 = 4096;
    let mut salted_password = [0_u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(password.as_bytes(), salt, ITERATIONS, &mut salted_password);
    let key = |label: &[u8]| {
        let mut hmac = Hmac::<Sha256>::new_from_slice(&salted_password).expect("HMAC key");
        hmac.update(label);
        hmac.finalize().into_bytes()
    };
    format!(
        "SCRAM-SHA-256${ITERATIONS}:{}${}:{}",
        STANDARD.encode(salt),
        STANDARD.encode(Sha256::digest(key(b"Client Key"))),
        STANDARD.encode(key(b"Server Key"))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_a_contiguous_matching_migration_history() {
        let (name, sql) = MIGRATIONS[0];
        assert!(validate_ledger(&[]).is_ok());
        assert!(validate_ledger(&[(name.into(), checksum(sql))]).is_ok());
        assert!(matches!(
            validate_ledger(&[(name.into(), "changed".into())]),
            Err(BootstrapError::LedgerChecksum(version)) if version == name
        ));
        let (name, sql) = MIGRATIONS[1];
        assert!(matches!(
            validate_ledger(&[(name.into(), checksum(sql))]),
            Err(BootstrapError::LedgerVersion)
        ));
        let mut full: Vec<_> = MIGRATIONS
            .iter()
            .map(|&(name, sql)| (name.into(), checksum(sql)))
            .collect();
        assert!(validate_ledger(&full).is_ok());
        full.push(("9999_newer.sql".into(), "digest".into()));
        assert!(matches!(
            validate_ledger(&full),
            Err(BootstrapError::LedgerVersion)
        ));
    }
}
