mod oauth;
pub use oauth::{
    ConsumedOAuthIntent, INTEGRATION_OAUTH_TTL_SECONDS, OAuthIntentCreated, OAuthIntentStart,
};

use getrich_core::contracts::VaultwardenConfigurationResponse;
use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use serde::{Serialize, de::DeserializeOwned};
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Clone, Copy, Debug)]
pub enum Provider {
    Gmail,
    Zernio,
    MetaFacebook,
    MetaInstagram,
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
                Self::MetaFacebook => "meta-facebook",
                Self::MetaInstagram => "meta-instagram",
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

type VaultwardenPublicRow = (Uuid, String, bool, Option<String>, Option<String>, bool);
type WorkspaceShippingToolRow = (
    Uuid,
    bool,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// Connection write inputs must travel together; never format this struct as
/// Debug because it may contain a plaintext master password.
pub struct VaultwardenWrite<'a> {
    pub expected: Option<Uuid>,
    pub origin: &'a str,
    pub enabled: bool,
    pub verified_version: Option<&'a str>,
    pub owner: &'a str,
    pub vault_email: Option<&'a str>,
    pub master_password: Option<&'a str>,
}

#[derive(Debug, Clone, Default)]
pub struct WorkspaceShippingToolSettings {
    pub revision: Option<Uuid>,
    pub enabled: bool,
    pub origin_country: Option<String>,
    pub origin_postal_code: Option<String>,
    pub origin_city: Option<String>,
    pub origin_state_province: Option<String>,
}

impl IntegrationSettingsStore {
    // Integration connections currently belong to the authenticated studio workspace.
    // Never accept a workspace override from HTTP clients.
    pub async fn read_shipping_tool(
        &self,
    ) -> Result<WorkspaceShippingToolSettings, IntegrationSettingsError> {
        let row: Option<WorkspaceShippingToolRow> = sqlx::query_as(
            "SELECT t.revision,t.enabled,t.origin_country,t.origin_postal_code,t.origin_city,t.origin_state_province
            FROM facai.workspace_shipping_tool t JOIN facai.workspaces w ON w.id=t.workspace_id WHERE w.slug='studio'"
        ).fetch_optional(&self.pool).await.map_err(|_| IntegrationSettingsError::Unavailable)?;
        Ok(row
            .map(
                |(
                    revision,
                    enabled,
                    origin_country,
                    origin_postal_code,
                    origin_city,
                    origin_state_province,
                )| {
                    WorkspaceShippingToolSettings {
                        revision: Some(revision),
                        enabled,
                        origin_country,
                        origin_postal_code,
                        origin_city,
                        origin_state_province,
                    }
                },
            )
            .unwrap_or_default())
    }

    pub async fn write_shipping_tool(
        &self,
        settings: &WorkspaceShippingToolSettings,
    ) -> Result<Option<Uuid>, IntegrationSettingsError> {
        // Same CAS mechanism as integration credentials, with no plaintext secrets.
        let query = if let Some(revision) = settings.revision {
            sqlx::query_scalar::<_, Uuid>("UPDATE facai.workspace_shipping_tool t SET
                revision=gen_random_uuid(),enabled=$1,origin_country=$2,origin_postal_code=$3,origin_city=$4,origin_state_province=$5
                FROM facai.workspaces w WHERE w.id=t.workspace_id AND w.slug='studio' AND t.revision=$6
                RETURNING t.revision")
                .bind(settings.enabled).bind(&settings.origin_country).bind(&settings.origin_postal_code).bind(&settings.origin_city).bind(&settings.origin_state_province).bind(revision)
        } else {
            sqlx::query_scalar::<_, Uuid>("INSERT INTO facai.workspace_shipping_tool(workspace_id,enabled,origin_country,origin_postal_code,origin_city,origin_state_province)
                SELECT id,$1,$2,$3,$4,$5 FROM facai.workspaces WHERE slug='studio'
                ON CONFLICT (workspace_id) DO NOTHING RETURNING revision")
                .bind(settings.enabled).bind(&settings.origin_country).bind(&settings.origin_postal_code).bind(&settings.origin_city).bind(&settings.origin_state_province)
        };
        query
            .fetch_optional(&self.pool)
            .await
            .map_err(|_| IntegrationSettingsError::Unavailable)
    }

    pub fn new(pool: PgPool, crypto: CredentialCrypto) -> Self {
        Self { pool, crypto }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Public address and metadata. This read never opens the encrypted master password.
    pub async fn read_vaultwarden(
        &self,
    ) -> Result<VaultwardenConfigurationResponse, IntegrationSettingsError> {
        self.read_vaultwarden_for_owner(None).await
    }

    pub async fn read_vaultwarden_for_owner(
        &self,
        owner: Option<&str>,
    ) -> Result<VaultwardenConfigurationResponse, IntegrationSettingsError> {
        let row: Option<VaultwardenPublicRow> = sqlx::query_as(
            "SELECT revision, origin, enabled, verified_version, CASE WHEN credential_owner=$1 THEN vault_email ELSE NULL END, COALESCE(credential_owner=$1 AND encrypted_master_password IS NOT NULL,false) FROM facai.vaultwarden_connection WHERE singleton",
        ).bind(owner).fetch_optional(&self.pool).await.map_err(|_| IntegrationSettingsError::Unavailable)?;
        Ok(row
            .map(
                |(revision, origin, enabled, verified_version, vault_email, has_password)| {
                    VaultwardenConfigurationResponse {
                        revision: Some(revision.to_string()),
                        origin: Some(origin),
                        enabled,
                        verified_version,
                        vault_email,
                        has_password,
                    }
                },
            )
            .unwrap_or_default())
    }

    fn vault_context(revision: &str) -> EncryptionContext<'_> {
        EncryptionContext {
            purpose: "vaultwarden-master-password",
            workspace_id: "studio",
            record_id: revision,
        }
    }

    /// Owner, URL and revision must match before opening a password. No credential
    /// is read during normal capability/session/configuration listing.
    pub async fn read_vaultwarden_password(
        &self,
        revision: Uuid,
        owner: &str,
        origin: &str,
    ) -> Result<Option<(String, String)>, IntegrationSettingsError> {
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT vault_email, encrypted_master_password FROM facai.vaultwarden_connection
             WHERE singleton AND enabled AND revision=$1 AND credential_owner=$2 AND origin=$3
             AND encrypted_master_password IS NOT NULL",
        )
        .bind(revision)
        .bind(owner)
        .bind(origin)
        .fetch_optional(&self.pool)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
        row.map(|(email, sealed)| {
            let rev = revision.to_string();
            let password = self
                .crypto
                .decrypt(&sealed, &Self::vault_context(&rev))
                .map_err(|_| IntegrationSettingsError::Unavailable)?;
            Ok((email, password))
        })
        .transpose()
    }

    /// CAS changes connection and credentials together. New secrets are sealed
    /// against the new revision; unchanged identity re-seals existing credentials
    /// only on explicit edit. A changed identity cannot inherit a previous secret.
    pub async fn write_vaultwarden(
        &self,
        input: VaultwardenWrite<'_>,
    ) -> Result<Option<Uuid>, IntegrationSettingsError> {
        let VaultwardenWrite {
            expected,
            origin,
            enabled,
            verified_version,
            owner,
            vault_email,
            master_password,
        } = input;
        let revision = Uuid::new_v4();
        let rev = revision.to_string();
        let mut existing: Option<String> = None;
        if master_password.is_none()
            && let (Some(prior), Some(email)) = (expected, vault_email)
        {
            let sealed:Option<String>=sqlx::query_scalar(
                "SELECT encrypted_master_password FROM facai.vaultwarden_connection WHERE singleton AND revision=$1 AND credential_owner=$2 AND origin=$3 AND vault_email=$4 AND encrypted_master_password IS NOT NULL",
            ).bind(prior).bind(owner).bind(origin).bind(email).fetch_optional(&self.pool).await.map_err(|_| IntegrationSettingsError::Unavailable)?;
            if let Some(sealed) = sealed {
                existing = Some(
                    self.crypto
                        .decrypt(&sealed, &Self::vault_context(&prior.to_string()))
                        .map_err(|_| IntegrationSettingsError::Unavailable)?,
                );
            }
        }
        let password = master_password.or(existing.as_deref());
        let sealed = password
            .map(|p| self.crypto.encrypt(p, &Self::vault_context(&rev)))
            .transpose()
            .map_err(|_| IntegrationSettingsError::Unavailable)?;
        let saved_owner = sealed.as_ref().map(|_| owner);
        let saved_email = sealed.as_ref().and(vault_email);
        let query = if let Some(prior) = expected {
            sqlx::query_scalar::<_,Uuid>(
                "UPDATE facai.vaultwarden_connection SET revision=$1, origin=$2, enabled=$3, verified_version=$4, credential_owner=$5, vault_email=$6, encrypted_master_password=$7 WHERE singleton AND revision=$8 RETURNING revision",
            ).bind(revision).bind(origin).bind(enabled).bind(verified_version).bind(saved_owner).bind(saved_email).bind(sealed).bind(prior)
        } else {
            sqlx::query_scalar::<_,Uuid>(
                "INSERT INTO facai.vaultwarden_connection(revision,origin,enabled,verified_version,credential_owner,vault_email,encrypted_master_password) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(singleton) DO NOTHING RETURNING revision",
            ).bind(revision).bind(origin).bind(enabled).bind(verified_version).bind(saved_owner).bind(saved_email).bind(sealed)
        };
        query
            .fetch_optional(&self.pool)
            .await
            .map_err(|_| IntegrationSettingsError::Unavailable)
    }

    /// Change only lifecycle state. Preserve the credential owner and email,
    /// including when another authorized administrator toggles the service.
    /// The encrypted secret must be re-sealed because its AAD includes revision.
    pub async fn set_vaultwarden_enabled(
        &self,
        expected: Uuid,
        enabled: bool,
        verified_version: Option<&str>,
    ) -> Result<Option<Uuid>, IntegrationSettingsError> {
        let prior: Option<Option<String>> = sqlx::query_scalar(
            "SELECT encrypted_master_password FROM facai.vaultwarden_connection WHERE singleton AND revision=$1",
        )
        .bind(expected)
        .fetch_optional(&self.pool)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
        let Some(prior) = prior else { return Ok(None) };
        let revision = Uuid::new_v4();
        let sealed = prior
            .map(|encrypted| {
                let password = self
                    .crypto
                    .decrypt(&encrypted, &Self::vault_context(&expected.to_string()))
                    .map_err(|_| IntegrationSettingsError::Unavailable)?;
                self.crypto
                    .encrypt(&password, &Self::vault_context(&revision.to_string()))
                    .map_err(|_| IntegrationSettingsError::Unavailable)
            })
            .transpose()?;
        sqlx::query_scalar(
            "UPDATE facai.vaultwarden_connection SET revision=$1, enabled=$2, verified_version=$3, encrypted_master_password=$4 WHERE singleton AND revision=$5 RETURNING revision",
        )
        .bind(revision)
        .bind(enabled)
        .bind(verified_version)
        .bind(sealed)
        .bind(expected)
        .fetch_optional(&self.pool)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)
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
        self.write_on(&self.pool, provider, expected, config).await
    }

    /// Allows provider lifecycle rows and credentials to share the same CAS transaction.
    pub async fn write_within_tx<T: Serialize>(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        provider: Provider,
        expected: Option<Uuid>,
        config: &T,
    ) -> Result<Option<Uuid>, IntegrationSettingsError> {
        self.write_on(&mut **tx, provider, expected, config).await
    }

    async fn write_on<'e, T: Serialize>(
        &self,
        executor: impl sqlx::Executor<'e, Database = sqlx::Postgres>,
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
            .fetch_optional(executor)
            .await
            .map_err(|_| IntegrationSettingsError::Unavailable)
    }
}
