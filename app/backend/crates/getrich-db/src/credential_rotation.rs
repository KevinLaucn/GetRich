//! Explicit offline credential key cutover; runtime never attempts old-key decryption.
//! Owner-only operation: do not expose this to HTTP or ordinary application roles.
use crate::pool::{configured_database, valid_owner_password};
use crate::webdav::WebDavPasswordContext;
use getrich_core::crypto::{CredentialCrypto, CredentialKeyIds, EncryptionContext};
use sqlx::{Connection, PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;
use zeroize::Zeroizing;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RotationMode {
    DryRun,
    Execute,
    Verify,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct RotationReport {
    pub integration_settings: usize,
    pub oauth_intents: usize,
    pub expired_gmail_intents: usize,
    pub gmail_tokens: usize,
    pub vault_passwords: usize,
    pub webdav_passwords: usize,
    pub wechat_secrets: usize,
    pub instagram_messages: usize,
    pub push_subscriptions: usize,
    pub already_current: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum RotationError {
    #[error(
        "Credential rotation requires the database owner and all application services stopped."
    )]
    OfflineOwnerRequired,
    #[error("Credential rotation keys do not preserve the existing identity and signing scope.")]
    IdentityMismatch,
    #[error(
        "Pending Gmail OAuth consent is still active; wait for expiration with services stopped."
    )]
    PendingGmailConsent,
    #[error("Credential runtime key configuration does not match the recorded offline cutover.")]
    RuntimeKeyMismatch,
    #[error("Cannot verify credential encryption in {0}; no change committed.")]
    Credential(&'static str),
    #[error("Credential rotation database operation failed; no success was recorded.")]
    Database,
}

impl From<sqlx::Error> for RotationError {
    fn from(_: sqlx::Error) -> Self {
        Self::Database
    }
}

type Marker = (String, String, String, bool);
fn marker(crypto: &CredentialCrypto) -> Marker {
    let CredentialKeyIds {
        encryption,
        stable_id,
        visitor_signing,
    } = crypto.key_ids();
    (
        encryption,
        stable_id,
        visitor_signing,
        crypto.is_separated(),
    )
}

/// A split configuration is usable only after its fingerprint is recorded by
/// the explicit owner-only tool. A legacy installation without a marker can
/// still operate until its scheduled one-time cutover.
pub async fn validate_runtime_keys(
    pool: &PgPool,
    crypto: Option<&CredentialCrypto>,
) -> Result<(), RotationError> {
    let state: Option<Marker> = sqlx::query_as(
        "SELECT encryption_key_id,stable_id_key_id,visitor_signing_key_id,separated
         FROM facai.credential_key_state WHERE singleton",
    )
    .fetch_optional(pool)
    .await?;
    match (state, crypto) {
        (Some(saved), Some(crypto)) if saved == marker(crypto) => Ok(()),
        (None, Some(crypto)) if !crypto.is_separated() => Ok(()),
        (None, None) => Ok(()),
        _ => Err(RotationError::RuntimeKeyMismatch),
    }
}

pub async fn open_rotation_owner() -> Result<PgConnection, RotationError> {
    // Identical database settings and owner role to existing bootstrap. Never
    // switch roles or grant runtime access to private subscription ciphertext.
    let password = Zeroizing::new(
        std::env::var("POSTGRES_PASSWORD").map_err(|_| RotationError::OfflineOwnerRequired)?,
    );
    if !valid_owner_password(&password) {
        return Err(RotationError::OfflineOwnerRequired);
    }
    let options = configured_database()
        .username("facai_owner")
        .password(&password);
    PgConnection::connect_with(&options)
        .await
        .map_err(Into::into)
}

async fn ensure_offline(tx: &mut Transaction<'_, Postgres>) -> Result<(), RotationError> {
    let owner: bool =
        sqlx::query_scalar("SELECT current_user='facai_owner' AND session_user='facai_owner'")
            .fetch_one(&mut **tx)
            .await?;
    let active:bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname=current_database()
            AND pid<>pg_backend_pid() AND usename IN ('getrich_mail_app','getrich_mail_sync','getrich_mail_webhook','getrich_mail_pixel'))",
    ).fetch_one(&mut **tx).await?;
    if !owner || active {
        return Err(RotationError::OfflineOwnerRequired);
    }
    Ok(())
}

fn transformed(
    sealed: &str,
    context: &EncryptionContext<'_>,
    source: &CredentialCrypto,
    target: &CredentialCrypto,
    verify_only: bool,
    store: &'static str,
) -> Result<Option<String>, RotationError> {
    if verify_only {
        let _plain = Zeroizing::new(
            target
                .decrypt(sealed, context)
                .map_err(|_| RotationError::Credential(store))?,
        );
        return Ok(None);
    }
    let plaintext = Zeroizing::new(
        source
            .decrypt(sealed, context)
            .map_err(|_| RotationError::Credential(store))?,
    );
    let next = target
        .encrypt(&plaintext, context)
        .map_err(|_| RotationError::Credential(store))?;
    let check = Zeroizing::new(
        target
            .decrypt(&next, context)
            .map_err(|_| RotationError::Credential(store))?,
    );
    if plaintext.as_str() != check.as_str() {
        return Err(RotationError::Credential(store));
    }
    // Only the new authenticated envelope leaves this function.
    Ok(Some(next))
}

fn verify_written(
    written: String,
    expected: &str,
    target: &CredentialCrypto,
    context: &EncryptionContext<'_>,
    store: &'static str,
) -> Result<(), RotationError> {
    if written != expected {
        return Err(RotationError::Credential(store));
    }
    let _plain = Zeroizing::new(
        target
            .decrypt(&written, context)
            .map_err(|_| RotationError::Credential(store))?,
    );
    Ok(())
}

async fn rotate_instagram_history(
    tx: &mut Transaction<'_, Postgres>,
    source: &CredentialCrypto,
    target: &CredentialCrypto,
    verify_only: bool,
    execute: bool,
) -> Result<usize, RotationError> {
    const STORE: &str = "chat_instagram_history";
    type Row = (Uuid, Uuid, Vec<u8>, Vec<u8>, Vec<u8>, String);
    // History can be much larger than the credential stores. Stream one snapshot
    // under the cutover lock and check each batch before advancing the cursor.
    sqlx::query(
        "DECLARE instagram_rotation NO SCROLL CURSOR FOR
         SELECT workspace_id,connection_id,account_hash,thread_hash,message_hash,sealed_message
         FROM facai.chat_instagram_history WHERE sealed_message IS NOT NULL",
    )
    .execute(&mut **tx)
    .await?;
    let mut count = 0;
    loop {
        let rows: Vec<Row> = sqlx::query_as("FETCH FORWARD 128 FROM instagram_rotation")
            .fetch_all(&mut **tx)
            .await?;
        if rows.is_empty() {
            break;
        }
        count += rows.len();
        let mut updates = Vec::with_capacity(rows.len());
        for (workspace, connection, account, thread, message, sealed) in &rows {
            let workspace = workspace.to_string();
            let record = crate::chat::instagram::record_id(*connection, account, thread, message);
            let context = EncryptionContext {
                purpose: "instagram-message",
                workspace_id: &workspace,
                record_id: &record,
            };
            if let Some(next) = transformed(sealed, &context, source, target, verify_only, STORE)?
                && execute
            {
                updates.push((workspace, record, next));
            }
        }
        if !execute {
            continue;
        }
        if updates.len() != rows.len() {
            return Err(RotationError::Credential(STORE));
        }
        let mut query = sqlx::QueryBuilder::<Postgres>::new(
            "WITH written AS (UPDATE facai.chat_instagram_history h SET sealed_message=b.new_value
             FROM (",
        );
        query.push_values(rows.iter().enumerate(), |mut binds, (i, row)| {
            binds
                .push_bind(i as i32)
                .push_bind(row.0)
                .push_bind(row.1)
                .push_bind(&row.2)
                .push_bind(&row.3)
                .push_bind(&row.4)
                .push_bind(&row.5)
                .push_bind(&updates[i].2);
        });
        query.push(
            ") b(idx,ws,conn,account,thread,mid,old_value,new_value)
             WHERE (h.workspace_id,h.connection_id,h.account_hash,h.thread_hash,h.message_hash)
                 = (b.ws,b.conn,b.account,b.thread,b.mid) AND h.sealed_message=b.old_value
             RETURNING b.idx,h.sealed_message)
             SELECT sealed_message FROM written ORDER BY idx",
        );
        let written: Vec<String> = query.build_query_scalar().fetch_all(&mut **tx).await?;
        if written.len() != rows.len() {
            return Err(RotationError::Credential(STORE));
        }
        for (value, (workspace, record, next)) in written.into_iter().zip(updates) {
            let context = EncryptionContext {
                purpose: "instagram-message",
                workspace_id: &workspace,
                record_id: &record,
            };
            verify_written(value, &next, target, &context, STORE)?;
        }
    }
    sqlx::query("CLOSE instagram_rotation")
        .execute(&mut **tx)
        .await?;
    Ok(count)
}

fn push_scope(subject: Option<&str>) -> Result<&'static str, RotationError> {
    match subject {
        Some(value)
            if value.starts_with("local-preview:") && value.len() > "local-preview:".len() =>
        {
            Ok("local-preview")
        }
        Some(value)
            if value.starts_with("production-admin:")
                && value.len() > "production-admin:".len() =>
        {
            Ok("production-admin")
        }
        _ => Err(RotationError::Credential("mail_push_subscriptions")),
    }
}

/// Use actual AEAD contexts of the installed credential stores. Identity
/// records, versions, original timestamps and all business data stay unchanged.
/// The owner must stop all service containers BEFORE invoking this command.
pub async fn rotate_credentials(
    connection: &mut PgConnection,
    source: &CredentialCrypto,
    target: &CredentialCrypto,
    mode: RotationMode,
) -> Result<RotationReport, RotationError> {
    let from = marker(source);
    let to = marker(target);
    if from.0 == to.0 || from.1 != to.1 || from.2 != to.2 {
        return Err(RotationError::IdentityMismatch);
    }
    let mut tx = connection.begin().await?;
    ensure_offline(&mut tx).await?;
    // Match the existing bootstrap's schema-migration advisory key.
    let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(8710364851::bigint)")
        .fetch_one(&mut *tx)
        .await?;
    if !locked {
        return Err(RotationError::OfflineOwnerRequired);
    }
    // NOWAIT prevents silently competing with a live writer; locks span the
    // entire transaction, including verification and the cutover fingerprint.
    sqlx::query(
        "LOCK TABLE facai.credential_key_state, facai.integration_settings, facai.integration_oauth_intents,
        facai.gmail_oauth_credentials, facai.gmail_oauth_pending_states, facai.vaultwarden_connection,
        facai.webdav_credentials, facai.wechat_bot_accounts, facai.chat_instagram_history,
        facai.mail_push_subscriptions, facai.users IN ACCESS EXCLUSIVE MODE NOWAIT",
    )
    .execute(&mut *tx)
    .await?;
    ensure_offline(&mut tx).await?;
    let saved:Option<Marker>=sqlx::query_as(
        "SELECT encryption_key_id,stable_id_key_id,visitor_signing_key_id,separated FROM facai.credential_key_state WHERE singleton",
    ).fetch_optional(&mut *tx).await?;
    let current = saved.as_ref() == Some(&to);
    if mode == RotationMode::Verify && !current {
        return Err(RotationError::RuntimeKeyMismatch);
    }
    if !current && saved.as_ref().is_some_and(|state| state != &from) {
        return Err(RotationError::RuntimeKeyMismatch);
    }
    if saved.is_none() && source.is_separated() {
        return Err(RotationError::RuntimeKeyMismatch);
    }
    let verify_only = current;
    let execute = mode == RotationMode::Execute && !current;
    let mut report = RotationReport {
        already_current: current,
        ..RotationReport::default()
    };
    let active_gmail_intent:bool=sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM facai.gmail_oauth_pending_states WHERE expires_at>=clock_timestamp())",
    ).fetch_one(&mut *tx).await?;
    if active_gmail_intent {
        return Err(RotationError::PendingGmailConsent);
    }
    let expired: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.gmail_oauth_pending_states WHERE expires_at<clock_timestamp()",
    )
    .fetch_one(&mut *tx)
    .await?;
    report.expired_gmail_intents = usize::try_from(expired).map_err(|_| RotationError::Database)?;
    if execute {
        let removed = sqlx::query(
            "DELETE FROM facai.gmail_oauth_pending_states WHERE expires_at<clock_timestamp()",
        )
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if removed != expired as u64 {
            return Err(RotationError::Database);
        }
    }
    let integration: Vec<(String, String)> =
        sqlx::query_as("SELECT provider,encrypted_config FROM facai.integration_settings")
            .fetch_all(&mut *tx)
            .await?;
    report.integration_settings = integration.len();
    for (provider, sealed) in integration {
        let context = EncryptionContext {
            purpose: "integration-settings",
            workspace_id: "studio",
            record_id: &provider,
        };
        if let Some(next) = transformed(
            &sealed,
            &context,
            source,
            target,
            verify_only,
            "integration_settings",
        )? && execute
        {
            let written:String=sqlx::query_scalar("UPDATE facai.integration_settings SET encrypted_config=$1 WHERE provider=$2 AND encrypted_config=$3 RETURNING encrypted_config").bind(&next).bind(&provider).bind(sealed).fetch_one(&mut *tx).await?;
            verify_written(written, &next, target, &context, "integration_settings")?;
        }
    }
    let intents: Vec<(String, String)> = sqlx::query_as(
        "SELECT state_digest,encrypted_payload FROM facai.integration_oauth_intents",
    )
    .fetch_all(&mut *tx)
    .await?;
    report.oauth_intents = intents.len();
    for (state_digest, sealed) in intents {
        let context = EncryptionContext {
            purpose: "integration-oauth-intent",
            workspace_id: "studio",
            record_id: &state_digest,
        };
        if let Some(next) = transformed(
            &sealed,
            &context,
            source,
            target,
            verify_only,
            "integration_oauth_intents",
        )? && execute
        {
            let written:String=sqlx::query_scalar("UPDATE facai.integration_oauth_intents SET encrypted_payload=$1 WHERE state_digest=$2 AND encrypted_payload=$3 RETURNING encrypted_payload").bind(&next).bind(&state_digest).bind(sealed).fetch_one(&mut *tx).await?;
            verify_written(
                written,
                &next,
                target,
                &context,
                "integration_oauth_intents",
            )?;
        }
    }
    let gmail: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT workspace_id,account_id,encrypted_tokens FROM facai.gmail_oauth_credentials",
    )
    .fetch_all(&mut *tx)
    .await?;
    report.gmail_tokens = gmail.len();
    for (workspace, account, sealed) in gmail {
        let ws = workspace.to_string();
        let acct = account.to_string();
        let context = EncryptionContext {
            purpose: "gmail-oauth-tokens",
            workspace_id: &ws,
            record_id: &acct,
        };
        if let Some(next) = transformed(
            &sealed,
            &context,
            source,
            target,
            verify_only,
            "gmail_oauth_credentials",
        )? && execute
        {
            let written:String=sqlx::query_scalar("UPDATE facai.gmail_oauth_credentials SET encrypted_tokens=$1 WHERE workspace_id=$2 AND account_id=$3 AND encrypted_tokens=$4 RETURNING encrypted_tokens").bind(&next).bind(workspace).bind(account).bind(sealed).fetch_one(&mut *tx).await?;
            verify_written(written, &next, target, &context, "gmail_oauth_credentials")?;
        }
    }
    let vault:Vec<(Uuid,String)>=sqlx::query_as("SELECT revision,encrypted_master_password FROM facai.vaultwarden_connection WHERE encrypted_master_password IS NOT NULL")
        .fetch_all(&mut *tx).await?;
    report.vault_passwords = vault.len();
    for (revision, sealed) in vault {
        let rev = revision.to_string();
        let context = EncryptionContext {
            purpose: "vaultwarden-master-password",
            workspace_id: "studio",
            record_id: &rev,
        };
        if let Some(next) = transformed(
            &sealed,
            &context,
            source,
            target,
            verify_only,
            "vaultwarden_connection",
        )? && execute
        {
            let written:String=sqlx::query_scalar("UPDATE facai.vaultwarden_connection SET encrypted_master_password=$1 WHERE singleton AND revision=$2 AND encrypted_master_password=$3 RETURNING encrypted_master_password").bind(&next).bind(revision).bind(sealed).fetch_one(&mut *tx).await?;
            verify_written(written, &next, target, &context, "vaultwarden_connection")?;
        }
    }
    let webdav: Vec<(Uuid, Uuid, i32, String)> = sqlx::query_as(
        "SELECT workspace_id, id, generation, encrypted_app_password
         FROM facai.webdav_credentials WHERE encrypted_app_password IS NOT NULL",
    )
    .fetch_all(&mut *tx)
    .await?;
    report.webdav_passwords = webdav.len();
    for (workspace, credential, generation, sealed) in webdav {
        let binding = WebDavPasswordContext::new(workspace, credential, generation);
        let context = binding.context();
        if let Some(next) = transformed(
            &sealed,
            &context,
            source,
            target,
            verify_only,
            "webdav_credentials",
        )? && execute
        {
            let written = sqlx::query_scalar(
                "UPDATE facai.webdav_credentials SET encrypted_app_password = $1
                 WHERE workspace_id = $2 AND id = $3 AND generation = $4 AND encrypted_app_password = $5
                 RETURNING encrypted_app_password",
            )
            .bind(&next)
            .bind(workspace)
            .bind(credential)
            .bind(generation)
            .bind(sealed)
            .fetch_one(&mut *tx)
            .await?;
            verify_written(written, &next, target, &context, "webdav_credentials")?;
        }
    }
    let wechat: Vec<(Uuid, Uuid, Uuid, String, Option<String>)> = sqlx::query_as(
        "SELECT workspace_id, connection_id, credential_id, encrypted_token, encrypted_context
         FROM facai.wechat_bot_accounts",
    )
    .fetch_all(&mut *tx)
    .await?;
    for (workspace, connection, credential, token, reply) in wechat {
        let binding = crate::wechat_bot::WechatBinding::new(workspace, connection, credential);
        for (context, sealed, column) in [
            (binding.token(), Some(token), "encrypted_token"),
            (binding.context(), reply, "encrypted_context"),
        ] {
            let Some(sealed) = sealed else { continue };
            report.wechat_secrets += 1;
            if let Some(next) = transformed(
                &sealed,
                &context,
                source,
                target,
                verify_only,
                "wechat_bot_accounts",
            )? && execute
            {
                let written = sqlx::query_scalar(&format!(
                    "UPDATE facai.wechat_bot_accounts SET {column}=$1
                     WHERE connection_id=$2 AND credential_id=$3 AND {column}=$4 RETURNING {column}"
                ))
                .bind(&next)
                .bind(connection)
                .bind(credential)
                .bind(sealed)
                .fetch_one(&mut *tx)
                .await?;
                verify_written(written, &next, target, &context, "wechat_bot_accounts")?;
            }
        }
    }
    report.instagram_messages =
        rotate_instagram_history(&mut tx, source, target, verify_only, execute).await?;
    let push:Vec<(Uuid,Option<String>,String)>=sqlx::query_as(
        "SELECT s.id,u.auth_subject,s.encrypted_subscription FROM facai.mail_push_subscriptions s JOIN facai.users u ON u.id=s.user_id",
    ).fetch_all(&mut *tx).await?;
    report.push_subscriptions = push.len();
    for (device, subject, sealed) in push {
        let device_id = device.to_string();
        let context = EncryptionContext {
            purpose: "mail-web-push",
            workspace_id: push_scope(subject.as_deref())?,
            record_id: &device_id,
        };
        if let Some(next) = transformed(
            &sealed,
            &context,
            source,
            target,
            verify_only,
            "mail_push_subscriptions",
        )? && execute
        {
            let written:String=sqlx::query_scalar("UPDATE facai.mail_push_subscriptions SET encrypted_subscription=$1 WHERE id=$2 AND encrypted_subscription=$3 RETURNING encrypted_subscription").bind(&next).bind(device).bind(sealed).fetch_one(&mut *tx).await?;
            verify_written(written, &next, target, &context, "mail_push_subscriptions")?;
        }
    }
    if execute {
        sqlx::query(
            "INSERT INTO facai.credential_key_state(singleton,encryption_key_id,stable_id_key_id,visitor_signing_key_id,separated)
            VALUES(true,$1,$2,$3,$4) ON CONFLICT(singleton) DO UPDATE SET
            encryption_key_id=excluded.encryption_key_id,stable_id_key_id=excluded.stable_id_key_id,
            visitor_signing_key_id=excluded.visitor_signing_key_id,separated=excluded.separated",
        ).bind(&to.0).bind(&to.1).bind(&to.2).bind(to.3).execute(&mut *tx).await?;
        ensure_offline(&mut tx).await?;
        tx.commit().await?;
    } else {
        tx.rollback().await?;
    }
    Ok(report)
}
