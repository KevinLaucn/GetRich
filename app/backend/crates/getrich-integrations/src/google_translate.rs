use reqwest::StatusCode;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const GOOGLE_TRANSLATE_DEFAULT_ORIGIN: &str = "https://translation.googleapis.com";
pub const MAX_TRANSLATE_BATCH_ITEMS: usize = 16;
pub const MAX_TRANSLATE_TOTAL_CHARS: usize = 10_000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GoogleTranslateError {
    InvalidKey,
    InsufficientAccess,
    RateLimited(Option<String>),
    InvalidRequest(String),
    Unavailable(String),
}

impl GoogleTranslateError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidKey => "invalid_key",
            Self::InsufficientAccess => "insufficient_access",
            Self::RateLimited(_) => "rate_limited",
            Self::InvalidRequest(_) => "invalid_request",
            Self::Unavailable(_) => "unavailable",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::InvalidKey => {
                "Google Cloud Translation API Key 无效或未启用 Cloud Translation API。".to_owned()
            }
            Self::InsufficientAccess => "此 API Key 权限不足或受来源/API 限制拦截。".to_owned(),
            Self::RateLimited(detail) => detail
                .as_deref()
                .filter(|d| !d.is_empty())
                .map(|d| format!("Google Cloud Translation 上游限额已触发：{d}"))
                .unwrap_or_else(|| {
                    "Google Cloud Translation 请求过于频繁或配额已达上限，请稍后重试。".to_owned()
                }),
            Self::InvalidRequest(detail) => detail.clone(),
            Self::Unavailable(detail) => detail.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranslatedSegment {
    pub translated_text: String,
    pub detected_source_language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleTranslateResponse {
    pub target_language: String,
    pub translations: Vec<TranslatedSegment>,
}

#[derive(Serialize)]
struct V2TranslateRequest<'a> {
    q: &'a [String],
    target: &'a str,
    format: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<&'a str>,
}

#[derive(Deserialize)]
struct V2TranslateEnvelope {
    data: Option<V2TranslateData>,
    error: Option<V2ErrorBody>,
}

#[derive(Deserialize)]
struct V2TranslateData {
    translations: Vec<V2TranslationItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct V2TranslationItem {
    translated_text: String,
    detected_source_language: Option<String>,
}

#[derive(Deserialize)]
struct V2ErrorBody {
    message: Option<String>,
    errors: Option<Vec<V2ErrorDetail>>,
}

#[derive(Deserialize)]
struct V2ErrorDetail {
    reason: Option<String>,
    message: Option<String>,
}

pub fn build_google_translate_client() -> reqwest::Client {
    crate::http_client_builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(Policy::none())
        .build()
        .expect("google translate reqwest client")
}

pub fn validate_language_code(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 16
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub fn validate_translate_batch(texts: &[String]) -> Result<(), GoogleTranslateError> {
    if texts.is_empty() {
        return Err(GoogleTranslateError::InvalidRequest(
            "请提供至少一段待翻译文本。".to_owned(),
        ));
    }
    if texts.len() > MAX_TRANSLATE_BATCH_ITEMS {
        return Err(GoogleTranslateError::InvalidRequest(format!(
            "单次最多翻译 {MAX_TRANSLATE_BATCH_ITEMS} 段文本。"
        )));
    }
    let total_chars: usize = texts.iter().map(|item| item.chars().count()).sum();
    if total_chars == 0 || texts.iter().all(|item| item.trim().is_empty()) {
        return Err(GoogleTranslateError::InvalidRequest(
            "待翻译文本不能为空。".to_owned(),
        ));
    }
    if total_chars > MAX_TRANSLATE_TOTAL_CHARS {
        return Err(GoogleTranslateError::InvalidRequest(format!(
            "单次翻译总字符数不能超过 {MAX_TRANSLATE_TOTAL_CHARS}。"
        )));
    }
    Ok(())
}

pub async fn translate_v2(
    client: &reqwest::Client,
    origin_override: Option<&str>,
    api_key: &str,
    texts: &[String],
    source: Option<&str>,
    target: &str,
) -> Result<GoogleTranslateResponse, GoogleTranslateError> {
    validate_translate_batch(texts)?;
    let target_trimmed = target.trim();
    if !validate_language_code(target_trimmed) {
        return Err(GoogleTranslateError::InvalidRequest(
            "目标语言代码格式无效。".to_owned(),
        ));
    }
    let source_trimmed = source.map(str::trim).filter(|value| !value.is_empty());
    if let Some(src) = source_trimmed
        && !validate_language_code(src)
    {
        return Err(GoogleTranslateError::InvalidRequest(
            "源语言代码格式无效。".to_owned(),
        ));
    }

    let base = origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(GOOGLE_TRANSLATE_DEFAULT_ORIGIN);
    let endpoint = format!("{base}/language/translate/v2");

    let payload = V2TranslateRequest {
        q: texts,
        target: target_trimmed,
        format: "text",
        source: source_trimmed,
    };

    let response = client
        .post(&endpoint)
        .header("x-goog-api-key", api_key)
        .json(&payload)
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                GoogleTranslateError::Unavailable("连接 Google Cloud Translation 超时。".to_owned())
            } else {
                GoogleTranslateError::Unavailable(
                    "无法连接 Google Cloud Translation 服务。".to_owned(),
                )
            }
        })?;

    let status = response.status();
    let parsed: Option<V2TranslateEnvelope> = response.json().await.ok();

    if !status.is_success() {
        return Err(classify_error(status, parsed.and_then(|e| e.error)));
    }

    let Some(data) = parsed.and_then(|e| e.data) else {
        return Err(GoogleTranslateError::Unavailable(
            "Google Cloud Translation 返回了无效响应。".to_owned(),
        ));
    };

    let translations = data
        .translations
        .into_iter()
        .map(|item| TranslatedSegment {
            translated_text: item.translated_text,
            detected_source_language: item.detected_source_language,
        })
        .collect();

    Ok(GoogleTranslateResponse {
        target_language: target_trimmed.to_owned(),
        translations,
    })
}

fn classify_error(status: StatusCode, error: Option<V2ErrorBody>) -> GoogleTranslateError {
    let reason = error
        .as_ref()
        .and_then(|body| body.errors.as_ref())
        .and_then(|list| list.first())
        .and_then(|item| item.reason.as_deref())
        .unwrap_or("");
    let detail_msg = error
        .as_ref()
        .and_then(|body| body.message.as_deref())
        .or_else(|| {
            error
                .as_ref()
                .and_then(|body| body.errors.as_ref())
                .and_then(|list| list.first())
                .and_then(|item| item.message.as_deref())
        })
        .unwrap_or("");

    if status == StatusCode::TOO_MANY_REQUESTS
        || matches!(
            reason,
            "rateLimitExceeded" | "userRateLimitExceeded" | "dailyLimitExceeded" | "quotaExceeded"
        )
    {
        return GoogleTranslateError::RateLimited(
            (!detail_msg.is_empty()).then(|| detail_msg.chars().take(180).collect()),
        );
    }

    if status == StatusCode::BAD_REQUEST
        && (reason == "keyInvalid"
            || detail_msg
                .to_ascii_lowercase()
                .contains("api key not valid"))
    {
        return GoogleTranslateError::InvalidKey;
    }

    if status == StatusCode::UNAUTHORIZED {
        return GoogleTranslateError::InvalidKey;
    }

    if status == StatusCode::FORBIDDEN {
        if reason == "accessNotConfigured"
            || detail_msg
                .to_ascii_lowercase()
                .contains("has not been used")
        {
            return GoogleTranslateError::InsufficientAccess;
        }
        if reason == "keyInvalid" {
            return GoogleTranslateError::InvalidKey;
        }
        return GoogleTranslateError::InsufficientAccess;
    }

    if status == StatusCode::BAD_REQUEST {
        return GoogleTranslateError::InvalidRequest(if detail_msg.is_empty() {
            "Google Cloud Translation 拒绝了请求参数。".to_owned()
        } else {
            detail_msg.chars().take(180).collect()
        });
    }

    GoogleTranslateError::Unavailable(format!("Google Cloud Translation 返回状态 {status}。"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_validation_enforces_limits() {
        assert!(validate_translate_batch(&[]).is_err());
        assert!(validate_translate_batch(&["   ".to_owned()]).is_err());
        let too_many: Vec<String> = (0..17).map(|i| format!("text {i}")).collect();
        assert!(validate_translate_batch(&too_many).is_err());
        let too_long = vec!["a".repeat(MAX_TRANSLATE_TOTAL_CHARS + 1)];
        assert!(validate_translate_batch(&too_long).is_err());
        assert!(validate_translate_batch(&["Hello".to_owned()]).is_ok());
    }
}
