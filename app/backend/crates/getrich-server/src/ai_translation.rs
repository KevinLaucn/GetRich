//! Scoped credentials and authorization for the dedicated translation adapter.
use crate::state::AppState;
use getrich_db::integration_settings::Provider;
pub(crate) use getrich_integrations::openai_translate::AiTranslationError;
use getrich_integrations::openai_translate::translate_with;
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Settings {
    pub enabled: bool,
    pub api_key: String,
    pub model: String,
    pub verified: bool,
}

async fn load(state: &AppState) -> Result<(uuid::Uuid, Settings), AiTranslationError> {
    let admin = state
        .integrations
        .as_ref()
        .ok_or_else(|| AiTranslationError::permanent("missing_configuration"))?;
    let (revision, settings) = admin
        .store
        .read::<Settings>(Provider::OpenAiTranslate)
        .await
        .map_err(|_| AiTranslationError::transient("storage_unavailable"))?
        .ok_or_else(|| AiTranslationError::permanent("missing_configuration"))?;
    if !settings.enabled {
        return Err(AiTranslationError::permanent("integration_disabled"));
    }
    if !settings.verified {
        return Err(AiTranslationError::permanent("configuration_unverified"));
    }
    Ok((revision, settings))
}

pub(crate) async fn availability(state: &AppState) -> Result<(), AiTranslationError> {
    load(state).await.map(|_| ())
}

pub(crate) async fn translate(
    state: &AppState,
    text: &str,
    target: &str,
) -> Result<String, AiTranslationError> {
    let (revision, mut settings) = load(state).await?;
    let result = translate_with(&settings.api_key, &settings.model, text, target).await;
    // Do not keep submitting future incoming emails to an invalid key or inaccessible model.
    // CAS prevents an old request from disabling a newly saved configuration.
    if result
        .as_ref()
        .is_err_and(|error| matches!(error.code, "invalid_key" | "insufficient_access"))
        && let Some(admin) = state.integrations.as_ref()
    {
        settings.verified = false;
        let _ = admin
            .store
            .write(Provider::OpenAiTranslate, Some(revision), &settings)
            .await;
    }
    result
}
