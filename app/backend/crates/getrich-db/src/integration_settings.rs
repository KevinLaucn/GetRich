use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use serde::{Serialize, de::DeserializeOwned};
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Clone, Copy)]
pub enum Provider {
    Nylas,
    Zernio,
}

impl Provider {
    fn context(self) -> EncryptionContext<'static> {
        EncryptionContext {
            purpose: "integration-settings",
            workspace_id: "studio",
            record_id: match self {
                Self::Nylas => "nylas",
                Self::Zernio => "zernio",
            },
        }
    }
}

#[derive(Clone)]
pub struct IntegrationSettingsStore {
    pool: PgPool,
    crypto: CredentialCrypto,
}

#[derive(Debug, thiserror::Error)]
pub enum IntegrationSettingsError {
    #[error("Integration settings storage is unavailable.")]
    Unavailable,
}

impl IntegrationSettingsStore {
    pub fn new(pool: PgPool, crypto: CredentialCrypto) -> Self {
        Self { pool, crypto }
    }

    pub async fn read<T: DeserializeOwned>(
        &self,
        provider: Provider,
    ) -> Result<Option<(Uuid, T)>, IntegrationSettingsError> {
        let context = provider.context();
        let row: Option<(Uuid, String)> = sqlx::query_as(
            "SELECT revision, encrypted_config FROM facai.integration_settings WHERE provider = $1",
        )
        .bind(context.record_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
        row.map(|(revision, sealed)| {
            let raw = self
                .crypto
                .decrypt(&sealed, &context)
                .map_err(|_| IntegrationSettingsError::Unavailable)?;
            serde_json::from_str(&raw)
                .map(|config| (revision, config))
                .map_err(|_| IntegrationSettingsError::Unavailable)
        })
        .transpose()
    }

    /// Compare-and-set: None inserts only if absent; an existing revision is
    /// required to update a record. Imports can never overwrite a saved value.
    /// Returns the newly committed revision on success, or None on conflict.
    pub async fn write<T: Serialize>(
        &self,
        provider: Provider,
        expected: Option<Uuid>,
        config: &T,
    ) -> Result<Option<Uuid>, IntegrationSettingsError> {
        let context = provider.context();
        let payload =
            serde_json::to_string(config).map_err(|_| IntegrationSettingsError::Unavailable)?;
        let sealed = self
            .crypto
            .encrypt(&payload, &context)
            .map_err(|_| IntegrationSettingsError::Unavailable)?;
        let query = if let Some(revision) = expected {
            sqlx::query_scalar::<_, Uuid>(
                "UPDATE facai.integration_settings SET revision = gen_random_uuid(),
                encrypted_config = $2 WHERE provider = $1 AND revision = $3
                RETURNING revision",
            )
            .bind(context.record_id)
            .bind(sealed)
            .bind(revision)
        } else {
            sqlx::query_scalar::<_, Uuid>(
                "INSERT INTO facai.integration_settings(provider, encrypted_config)
                VALUES ($1, $2) ON CONFLICT (provider) DO NOTHING
                RETURNING revision",
            )
            .bind(context.record_id)
            .bind(sealed)
        };
        query
            .fetch_optional(&self.pool)
            .await
            .map_err(|_| IntegrationSettingsError::Unavailable)
    }
}
