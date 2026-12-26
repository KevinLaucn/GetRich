use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, ToSchema, Default)]
#[serde(rename_all = "snake_case")]
pub enum MailTranslationMode {
    #[default]
    Manual,
    Automatic,
}

impl MailTranslationMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Automatic => "automatic",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, ToSchema, Default)]
#[serde(rename_all = "snake_case")]
pub enum MailTranslationProvider {
    #[default]
    Google,
    Ai,
}

impl MailTranslationProvider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Ai => "ai",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailTranslationPreferences {
    pub enabled: bool,
    pub mode: MailTranslationMode,
    pub provider: MailTranslationProvider,
    pub target_language: String,
    #[serde(default)]
    pub ai_provider_id: Option<String>,
    #[serde(default)]
    pub ai_model_id: Option<String>,
}

impl Default for MailTranslationPreferences {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: MailTranslationMode::Manual,
            provider: MailTranslationProvider::Google,
            target_language: "zh-CN".to_owned(),
            ai_provider_id: None,
            ai_model_id: None,
        }
    }
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct MailTranslationMessageQuery {
    pub account_id: String,
    pub thread_id: String,
    pub message_id: String,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailTranslationMessageRequest {
    pub account_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub retry: Option<bool>,
}

impl MailTranslationMessageQuery {
    pub fn is_valid(&self) -> bool {
        [&self.account_id, &self.thread_id, &self.message_id]
            .iter()
            .all(|s| {
                (1..=128).contains(&s.len())
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, ToSchema, Default)]
#[serde(rename_all = "snake_case")]
pub enum MailTranslationStatus {
    #[default]
    Missing,
    Pending,
    Ready,
    Failed,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MailTranslationMessageResponse {
    pub status: MailTranslationStatus,
    pub translated_text: Option<String>,
    pub error_code: Option<String>,
}

/// Manual translation for authorized text in chat and other views.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextTranslationRequest {
    pub text: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TextTranslationResponse {
    pub translated_text: String,
    pub target_language: String,
    pub provider: MailTranslationProvider,
}
