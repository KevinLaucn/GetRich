use crate::outbound::{
    OutboundUrlError, normalize_strict_https_origin, resolve_pinned_https_client,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::StatusCode;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MedusaApiError {
    InvalidUrl(String),
    ForbiddenTarget(String),
    InvalidKey(String),
    Unavailable(String),
}

impl MedusaApiError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidUrl(_) => "invalid_url",
            Self::ForbiddenTarget(_) => "forbidden_outbound_target",
            Self::InvalidKey(_) => "invalid_key",
            Self::Unavailable(_) => "unavailable",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::InvalidUrl(msg)
            | Self::ForbiddenTarget(msg)
            | Self::InvalidKey(msg)
            | Self::Unavailable(msg) => msg,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MedusaStoreSummary {
    pub id: String,
    pub name: String,
    pub default_currency_code: Option<String>,
}

#[derive(Deserialize)]
struct MedusaStoresEnvelope {
    stores: Option<Vec<MedusaStoreRaw>>,
}

#[derive(Deserialize)]
struct MedusaStoreRaw {
    id: String,
    name: Option<String>,
    default_currency_code: Option<String>,
}

pub fn validate_admin_secret_key(secret_key: &str) -> Result<(), MedusaApiError> {
    let trimmed = secret_key.trim();
    if trimmed.is_empty() {
        return Err(MedusaApiError::InvalidKey(
            "请填写 Medusa v2 Admin Secret API Key。".to_owned(),
        ));
    }
    if trimmed.starts_with("pk_") {
        return Err(MedusaApiError::InvalidKey(
            "检测到 Storefront Publishable Key (pk_...)；请使用 Admin Secret API Key (sk_...)。"
                .to_owned(),
        ));
    }
    Ok(())
}

pub async fn verify_medusa_admin(
    raw_base_url: &str,
    isolated_origin_override: Option<&str>,
    secret_api_key: &str,
) -> Result<(String, Vec<MedusaStoreSummary>), MedusaApiError> {
    validate_admin_secret_key(secret_api_key)?;

    let (origin, request_origin, client) = if let Some(test_origin) = isolated_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
    {
        let (normalized_origin, _) =
            normalize_strict_https_origin(raw_base_url).map_err(|err| match err {
                OutboundUrlError::InvalidUrl(msg) => MedusaApiError::InvalidUrl(msg.to_owned()),
                OutboundUrlError::ForbiddenTarget(msg) => {
                    MedusaApiError::ForbiddenTarget(msg.to_owned())
                }
                OutboundUrlError::DnsResolutionFailed => {
                    MedusaApiError::Unavailable(err.message().to_owned())
                }
            })?;
        let client = crate::http_client_builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(Policy::none())
            .build()
            .map_err(|_| {
                MedusaApiError::Unavailable("无法初始化 Medusa HTTP 客户端。".to_owned())
            })?;
        (normalized_origin, test_origin.to_owned(), client)
    } else {
        let (normalized_origin, client) =
            resolve_pinned_https_client(raw_base_url, REQUEST_TIMEOUT)
                .await
                .map_err(|err| match err {
                    OutboundUrlError::InvalidUrl(msg) => MedusaApiError::InvalidUrl(msg.to_owned()),
                    OutboundUrlError::ForbiddenTarget(msg) => {
                        MedusaApiError::ForbiddenTarget(msg.to_owned())
                    }
                    OutboundUrlError::DnsResolutionFailed => {
                        MedusaApiError::Unavailable(err.message().to_owned())
                    }
                })?;
        (normalized_origin.clone(), normalized_origin, client)
    };

    // Medusa v2 Secret API Key uses HTTP Basic auth with `<secret_key>:`
    let basic_token = STANDARD.encode(format!("{}:", secret_api_key.trim()));
    let endpoint = format!("{request_origin}/admin/stores");
    let res = client
        .get(&endpoint)
        .header("Authorization", format!("Basic {basic_token}"))
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                MedusaApiError::Unavailable("连接 Medusa Admin API 超时。".to_owned())
            } else {
                MedusaApiError::Unavailable("无法连接指定的 Medusa Admin 服务。".to_owned())
            }
        })?;

    let status = res.status();
    if status.is_redirection() {
        return Err(MedusaApiError::ForbiddenTarget(
            "安全策略禁止 Medusa 服务地址自动跳转。".to_owned(),
        ));
    }
    if !status.is_success() {
        return Err(match status {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                MedusaApiError::InvalidKey("Medusa 拒绝了此 Admin Secret API Key。".to_owned())
            }
            _ => MedusaApiError::Unavailable(format!("Medusa Admin API 返回状态 {status}。")),
        });
    }

    let parsed: MedusaStoresEnvelope = res
        .json()
        .await
        .map_err(|_| MedusaApiError::Unavailable("Medusa Admin API 返回了无效响应。".to_owned()))?;
    let stores = parsed
        .stores
        .unwrap_or_default()
        .into_iter()
        .map(|s| MedusaStoreSummary {
            id: s.id.clone(),
            name: s.name.unwrap_or(s.id),
            default_currency_code: s.default_currency_code,
        })
        .collect();

    Ok((origin, stores))
}
