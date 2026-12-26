//! Provider-neutral translation foundation. Domain adapters own source identity,
//! persistence, retry policy and authorization; this layer selects the provider
//! and translates literal text nodes using the shared user-selected settings.
use std::sync::OnceLock;

use getrich_core::mail_translation_contracts::{
    MailTranslationPreferences, MailTranslationProvider,
};
use getrich_db::integration_settings::Provider;
use getrich_integrations::google_translate::{
    GoogleTranslateError, MAX_TRANSLATE_BATCH_ITEMS, MAX_TRANSLATE_TOTAL_CHARS,
    build_google_translate_client, translate_v2,
};

use crate::ai_translation::{TranslationNode, account_subject_from_scope};
use crate::integration_settings::SavedGoogleTranslateSettings;
use crate::state::AppState;

#[derive(Debug)]
pub(crate) struct TranslationError {
    pub code: &'static str,
    pub retryable: bool,
}

pub(crate) fn failed(code: &'static str) -> TranslationError {
    TranslationError {
        code,
        retryable: false,
    }
}
pub(crate) fn temporary(code: &'static str) -> TranslationError {
    TranslationError {
        code,
        retryable: true,
    }
}

// Reuse the same restricted network client for interactive/manual translations.
pub(crate) fn google_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(build_google_translate_client)
}

pub(crate) async fn translate_nodes(
    state: &AppState,
    google: &reqwest::Client,
    subject: &str,
    prefs: &MailTranslationPreferences,
    provider: MailTranslationProvider,
    nodes: &[TranslationNode],
    target: &str,
) -> Result<Vec<TranslationNode>, TranslationError> {
    if nodes.is_empty() || nodes.iter().all(|node| node.text.trim().is_empty()) {
        return Err(failed("empty_text"));
    }
    if nodes
        .iter()
        .map(|node| node.text.chars().count())
        .sum::<usize>()
        > MAX_TRANSLATE_TOTAL_CHARS
    {
        return Err(failed("text_too_long"));
    }
    match provider {
        MailTranslationProvider::Google => {
            let admin = state
                .integrations
                .as_ref()
                .ok_or_else(|| failed("missing_configuration"))?;
            let (revision, settings) = admin
                .store
                .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
                .await
                .map_err(|_| temporary("storage_error"))?
                .ok_or_else(|| failed("missing_configuration"))?;
            if !settings.enabled {
                return Err(failed("integration_disabled"));
            }
            let validate_revision = || async {
                let (current, latest) = admin
                    .store
                    .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
                    .await
                    .map_err(|_| temporary("storage_error"))?
                    .ok_or_else(|| failed("missing_configuration"))?;
                if !latest.enabled {
                    return Err(failed("integration_disabled"));
                }
                if current != revision {
                    return Err(failed("settings_changed"));
                }
                Ok(())
            };
            let mut translated = Vec::with_capacity(nodes.len());
            // V2 limits the number of text items per request. Preserve the
            // original order/IDs across batches; return no partial result.
            for (index, batch) in nodes.chunks(MAX_TRANSLATE_BATCH_ITEMS).enumerate() {
                // An already-running request may finish after a switch/key
                // change. Never use those credentials for the next batch.
                if index > 0 {
                    validate_revision().await?;
                }
                let raw: Vec<String> = batch.iter().map(|node| node.text.clone()).collect();
                let result = translate_v2(
                    google,
                    admin.google_translate_origin_override.as_deref(),
                    &settings.api_key,
                    &raw,
                    None,
                    target,
                )
                .await
                .map_err(|err| match err {
                    GoogleTranslateError::RateLimited(_) | GoogleTranslateError::Unavailable(_) => {
                        temporary(err.code())
                    }
                    _ => failed(err.code()),
                })?;
                if result.translations.len() != batch.len() {
                    return Err(temporary("invalid_response"));
                }
                translated.extend(batch.iter().zip(result.translations).map(|(node, item)| {
                    TranslationNode {
                        id: node.id.clone(),
                        text: item.translated_text,
                    }
                }));
            }
            // Do not commit results from a retired provider configuration.
            validate_revision().await?;
            Ok(translated)
        }
        MailTranslationProvider::Ai => crate::ai_translation::translate_nodes(
            state,
            account_subject_from_scope(subject),
            prefs,
            nodes,
            target,
        )
        .await
        .map_err(|err| TranslationError {
            code: err.code,
            retryable: err.retryable,
        }),
    }
}
