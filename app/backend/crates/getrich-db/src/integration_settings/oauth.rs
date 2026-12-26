//! Durable one-use consent state. No raw browser state, session credential, or
//! provider-specific secret is stored in plaintext.
use super::{IntegrationSettingsError, IntegrationSettingsStore, Provider};
use chrono::{DateTime, Utc};
use getrich_core::crypto::EncryptionContext;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const MAX_PENDING_PER_PROVIDER: i64 = 256;
pub const INTEGRATION_OAUTH_TTL_SECONDS: i64 = 600;

pub struct OAuthIntentStart<'a> {
    pub provider: Provider,
    pub state_digest: &'a str,
    pub session_binding: &'a str,
    pub configuration_revision: Uuid,
    pub origin: &'a str,
    pub redirect_uri: &'a str,
    pub code_verifier: Option<&'a str>,
    pub scopes: &'a [String],
}

#[derive(PartialEq, Eq, Debug)]
pub enum OAuthIntentCreated {
    Created,
    ConfigurationChanged,
    CapacityReached,
}

#[derive(Serialize, Deserialize)]
struct IntentPayload {
    redirect_uri: String,
    code_verifier: Option<String>,
    scopes: Vec<String>,
}

pub struct ConsumedOAuthIntent {
    pub configuration_revision: Uuid,
    pub redirect_uri: String,
    pub code_verifier: Option<String>,
    pub scopes: Vec<String>,
    pub expires_at: DateTime<Utc>,
}

fn payload_context(state_digest: &str) -> EncryptionContext<'_> {
    EncryptionContext {
        purpose: "integration-oauth-intent",
        workspace_id: "studio",
        record_id: state_digest,
    }
}

impl IntegrationSettingsStore {
    pub async fn create_integration_oauth_intent(
        &self,
        intent: OAuthIntentStart<'_>,
    ) -> Result<OAuthIntentCreated, IntegrationSettingsError> {
        let provider = intent.provider.context().record_id;
        let payload = serde_json::to_string(&IntentPayload {
            redirect_uri: intent.redirect_uri.to_owned(),
            code_verifier: intent.code_verifier.map(str::to_owned),
            scopes: intent.scopes.to_vec(),
        })
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
        let sealed = self
            .crypto
            .encrypt(&payload, &payload_context(intent.state_digest))
            .map_err(|_| IntegrationSettingsError::Unavailable)?;
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|_| IntegrationSettingsError::Unavailable)?;
        // Pin the configured revision and serialize the provider's tiny
        // create/count operation. No remote network call is made under this lock.
        let current: Option<Uuid> = sqlx::query_scalar(
            "SELECT revision FROM facai.integration_settings WHERE provider=$1 AND revision=$2 FOR UPDATE"
        ).bind(provider).bind(intent.configuration_revision).fetch_optional(&mut *tx).await.map_err(|_| IntegrationSettingsError::Unavailable)?;
        if current.is_none() {
            return Ok(OAuthIntentCreated::ConfigurationChanged);
        }
        sqlx::query("DELETE FROM facai.integration_oauth_intents WHERE provider=$1 AND expires_at<=clock_timestamp()")
            .bind(provider).execute(&mut *tx).await.map_err(|_| IntegrationSettingsError::Unavailable)?;
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM facai.integration_oauth_intents WHERE provider=$1",
        )
        .bind(provider)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
        if count >= MAX_PENDING_PER_PROVIDER {
            return Ok(OAuthIntentCreated::CapacityReached);
        }
        sqlx::query("INSERT INTO facai.integration_oauth_intents
            (state_digest, provider, configuration_revision, session_binding, origin, encrypted_payload, expires_at)
            VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+make_interval(secs=>$7::bigint::double precision))")
            .bind(intent.state_digest).bind(provider).bind(intent.configuration_revision)
            .bind(intent.session_binding).bind(intent.origin).bind(sealed).bind(INTEGRATION_OAUTH_TTL_SECONDS)
            .execute(&mut *tx).await.map_err(|_| IntegrationSettingsError::Unavailable)?;
        tx.commit()
            .await
            .map_err(|_| IntegrationSettingsError::Unavailable)?;
        Ok(OAuthIntentCreated::Created)
    }

    /// Only the exact verified callback can consume. Wrong origin, session,
    /// provider, expired intent or concurrent replay cannot remove its record.
    pub async fn consume_integration_oauth_intent(
        &self,
        provider: Provider,
        state_digest: &str,
        session_binding: &str,
        origin: &str,
    ) -> Result<Option<ConsumedOAuthIntent>, IntegrationSettingsError> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|_| IntegrationSettingsError::Unavailable)?;
        let row: Option<(Uuid, String, DateTime<Utc>)> = sqlx::query_as(
            "DELETE FROM facai.integration_oauth_intents WHERE state_digest=$1 AND provider=$2
             AND session_binding=$3 AND origin=$4 AND expires_at>clock_timestamp()
             RETURNING configuration_revision,encrypted_payload,expires_at",
        )
        .bind(state_digest)
        .bind(provider.context().record_id)
        .bind(session_binding)
        .bind(origin)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
        let Some((configuration_revision, payload, expires_at)) = row else {
            return Ok(None);
        };
        let plaintext = self
            .crypto
            .decrypt(&payload, &payload_context(state_digest))
            .map_err(|_| IntegrationSettingsError::Unavailable)?;
        let payload: IntentPayload =
            serde_json::from_str(&plaintext).map_err(|_| IntegrationSettingsError::Unavailable)?;
        tx.commit()
            .await
            .map_err(|_| IntegrationSettingsError::Unavailable)?;
        Ok(Some(ConsumedOAuthIntent {
            configuration_revision,
            redirect_uri: payload.redirect_uri,
            code_verifier: payload.code_verifier,
            scopes: payload.scopes,
            expires_at,
        }))
    }
}
