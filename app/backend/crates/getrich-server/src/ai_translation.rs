//! System AI foundation adapter for mail translation.
//!
//! Routes AI mail translation requests through `AgentRuntime` so any connected
//! system AI provider (Codex, Gemini, etc.) and its models are automatically
//! discovered and used without maintaining separate translation credentials.
use crate::state::AppState;
use getrich_agent::error::AgentError;
use getrich_agent::runtime::AgentRunInput;
use getrich_core::agent::ProviderHealthState;
use getrich_core::mail_translation_contracts::MailTranslationPreferences;
pub(crate) use getrich_integrations::openai_translate::AiTranslationError;
use uuid::Uuid;

pub(crate) fn account_subject_from_scope(subject: &str) -> &str {
    subject
        .strip_prefix("local-preview:")
        .or_else(|| subject.strip_prefix("production-admin:"))
        .unwrap_or(subject)
}

async fn resolve_connected_ai_target(
    state: &AppState,
    account_subject: &str,
    prefs: &MailTranslationPreferences,
) -> Result<(String, String), AiTranslationError> {
    let providers = state.agent_runtime.health(account_subject).await;
    let connected: Vec<_> = providers
        .into_iter()
        .filter(|p| p.enabled && p.state == ProviderHealthState::Connected)
        .collect();
    if connected.is_empty() {
        return Err(AiTranslationError::permanent("missing_configuration"));
    }

    let requested_provider = prefs
        .ai_provider_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());

    let provider_id = if let Some(pid) = requested_provider {
        if !connected.iter().any(|p| p.provider_id == pid) {
            return Err(AiTranslationError::permanent("missing_configuration"));
        }
        pid.to_owned()
    } else if let Some(store) = state.agent_store.as_ref()
        && let Ok(agent_prefs) = store.read_preferences(account_subject).await
        && let Some(default_pid) = agent_prefs.default_provider_id
        && connected.iter().any(|p| p.provider_id == default_pid)
    {
        default_pid
    } else {
        connected[0].provider_id.clone()
    };

    let models = state
        .agent_runtime
        .models(account_subject, Some(&provider_id))
        .await
        .map_err(map_agent_error)?;

    let requested_model = prefs
        .ai_model_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());

    let model_id = if let Some(mid) = requested_model {
        mid.to_owned()
    } else if let Some(store) = state.agent_store.as_ref()
        && let Ok(agent_prefs) = store.read_preferences(account_subject).await
        && agent_prefs.default_provider_id.as_deref() == Some(provider_id.as_str())
        && let Some(default_mid) = agent_prefs.default_model_id
        && !default_mid.trim().is_empty()
    {
        default_mid
    } else if let Some(first) = models.into_iter().next() {
        first.model_id
    } else {
        return Err(AiTranslationError::permanent("missing_configuration"));
    };

    Ok((provider_id, model_id))
}

fn map_agent_error(err: AgentError) -> AiTranslationError {
    match err {
        AgentError::ProviderNotFound(_)
        | AgentError::ProviderDisabled(_)
        | AgentError::ProviderDisconnected(_) => {
            AiTranslationError::permanent("missing_configuration")
        }
        AgentError::ModelUnavailable(_) | AgentError::UnsupportedCapability(_) => {
            AiTranslationError::permanent("model_unavailable")
        }
        AgentError::QuotaExhausted(_) => AiTranslationError::transient("rate_limited"),
        AgentError::ConcurrencyLimit | AgentError::Timeout | AgentError::Upstream(_) => {
            AiTranslationError::transient("unavailable")
        }
        AgentError::InvalidRequest(_) => AiTranslationError::permanent("invalid_request"),
        AgentError::SessionBusy | AgentError::Cancelled => {
            AiTranslationError::transient("unavailable")
        }
    }
}

pub(crate) async fn availability(
    state: &AppState,
    account_subject: &str,
    prefs: &MailTranslationPreferences,
) -> Result<(), AiTranslationError> {
    resolve_connected_ai_target(state, account_subject, prefs)
        .await
        .map(|_| ())
}

pub(crate) async fn translate(
    state: &AppState,
    account_subject: &str,
    prefs: &MailTranslationPreferences,
    text: &str,
    target: &str,
) -> Result<String, AiTranslationError> {
    let (provider_id, model_id) =
        resolve_connected_ai_target(state, account_subject, prefs).await?;
    let system_instructions = format!(
        "You are a professional email translator. Translate the user's email text accurately into {target}. \
         Preserve formatting, line breaks, numbers, order IDs, URLs, and brand names. \
         Output ONLY the translated text with no explanations, prefixes, or markdown wrappers."
    );
    let result = state
        .agent_runtime
        .generate(AgentRunInput {
            run_id: Uuid::new_v4(),
            session_id: Uuid::new_v4(),
            message_id: Uuid::new_v4(),
            account_subject: account_subject.to_owned(),
            provider_id,
            model_id,
            reasoning_effort: None,
            prompt: text.to_owned(),
            system_instructions: Some(system_instructions),
            history: Vec::new(),
            provider_session_ref: None,
        })
        .await
        .map_err(map_agent_error)?;

    let translated = result.content.trim().to_owned();
    if translated.is_empty() {
        return Err(AiTranslationError::transient("invalid_response"));
    }
    Ok(translated)
}

#[cfg(test)]
mod tests {
    use super::{account_subject_from_scope, map_agent_error};
    use getrich_agent::error::AgentError;

    #[test]
    fn scope_subject_strips_environment_prefix() {
        assert_eq!(
            account_subject_from_scope("local-preview:admin@example.com"),
            "admin@example.com"
        );
        assert_eq!(
            account_subject_from_scope("production-admin:admin@example.com"),
            "admin@example.com"
        );
        assert_eq!(
            account_subject_from_scope("admin@example.com"),
            "admin@example.com"
        );
    }

    #[test]
    fn agent_errors_map_to_expected_translation_retry_policy() {
        let disconnected = map_agent_error(AgentError::ProviderDisconnected("codex".into()));
        assert_eq!(disconnected.code, "missing_configuration");
        assert!(!disconnected.retryable);

        let quota = map_agent_error(AgentError::QuotaExhausted("limit".into()));
        assert_eq!(quota.code, "rate_limited");
        assert!(quota.retryable);

        let timeout = map_agent_error(AgentError::Timeout);
        assert_eq!(timeout.code, "unavailable");
        assert!(timeout.retryable);
    }
}
