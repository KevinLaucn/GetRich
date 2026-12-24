use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use serde::{Serialize, de::DeserializeOwned};
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Clone, Copy)]
pub enum Provider {
    Gmail,
    Zernio,
    OpenAiCodex,
    OpenAiTranslate,
    GoogleTranslate,
    AmazonSpApi,
    AmazonAds,
    Etsy,
    Medusa,
    FedEx,
    Ups,
    YunTu,
}

impl Provider {
    fn context(self) -> EncryptionContext<'static> {
        EncryptionContext {
            purpose: "integration-settings",
            workspace_id: "studio",
            record_id: match self {
                Self::Gmail => "gmail",
                Self::Zernio => "zernio",
                Self::OpenAiCodex => "openai-codex",
                Self::OpenAiTranslate => "openai-translate",
                Self::GoogleTranslate => "google-translate",
                Self::AmazonSpApi => "amazon-sp-api",
                Self::AmazonAds => "amazon-ads",
                Self::Etsy => "etsy",
                Self::Medusa => "medusa",
                Self::FedEx => "fedex",
                Self::Ups => "ups",
                Self::YunTu => "yuntu",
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

    pub async fn record_social_inbox_receipt(
        &self,
        revision: Uuid,
        generation: Uuid,
        event_id: &str,
        account_id: Option<&str>,
    ) -> Result<(), IntegrationSettingsError> {
        sqlx::query(
            "INSERT INTO facai.social_inbox_webhook_receipts (hook_generation, event_id, account_id)
             SELECT $2, $3, $4 FROM facai.integration_settings
             WHERE provider = 'zernio' AND revision = $1
             ON CONFLICT (hook_generation, event_id) DO NOTHING",
        )
        .bind(revision)
        .bind(generation)
        .bind(event_id)
        .bind(account_id)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(|_| IntegrationSettingsError::Unavailable)
    }

    pub async fn social_inbox_receipts(
        &self,
        generation: Uuid,
        account_ids: &[String],
    ) -> Result<(i64, Option<String>, Option<String>), IntegrationSettingsError> {
        sqlx::query_as(
            r#"SELECT count(*) FILTER (WHERE account_id IS NOT NULL),
                    to_char(max(received_at) FILTER (WHERE account_id IS NOT NULL) AT TIME ZONE 'UTC',
                            'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                    to_char(max(received_at) FILTER (WHERE account_id IS NULL) AT TIME ZONE 'UTC',
                            'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
             FROM facai.social_inbox_webhook_receipts
             WHERE hook_generation = $1 AND (account_id = ANY($2) OR account_id IS NULL)"#,
        )
        .bind(generation)
        .bind(account_ids)
        .fetch_one(&self.pool)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)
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
