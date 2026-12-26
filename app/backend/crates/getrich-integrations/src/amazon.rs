use crate::oauth::{self, StandardTokenError};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

pub const LWA_TOKEN_URL: &str = "https://api.amazon.com/auth/o2/token";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AmazonRegion {
    Na,
    Eu,
    Fe,
}

impl AmazonRegion {
    pub fn sp_api_origin(self) -> &'static str {
        match self {
            Self::Na => "https://sellingpartnerapi-na.amazon.com",
            Self::Eu => "https://sellingpartnerapi-eu.amazon.com",
            Self::Fe => "https://sellingpartnerapi-fe.amazon.com",
        }
    }

    pub fn ads_api_origin(self) -> &'static str {
        match self {
            Self::Na => "https://advertising-api.amazon.com",
            Self::Eu => "https://advertising-api-eu.amazon.com",
            Self::Fe => "https://advertising-api-fe.amazon.com",
        }
    }

    pub fn ads_authorize_url(self) -> &'static str {
        match self {
            Self::Na => "https://www.amazon.com/ap/oa",
            Self::Eu => "https://eu.account.amazon.com/ap/oa",
            Self::Fe => "https://apac.account.amazon.com/ap/oa",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AmazonApiError {
    InvalidCredentials(String),
    InsufficientAccess(String),
    RateLimited,
    Unavailable(String),
}

impl AmazonApiError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidCredentials(_) => "invalid_credentials",
            Self::InsufficientAccess(_) => "insufficient_access",
            Self::RateLimited => "rate_limited",
            Self::Unavailable(_) => "unavailable",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::InvalidCredentials(msg)
            | Self::InsufficientAccess(msg)
            | Self::Unavailable(msg) => msg,
            Self::RateLimited => "Amazon API 请求过于频繁，请稍后重试。",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmazonMarketplaceSummary {
    pub marketplace_id: String,
    pub name: String,
    pub country_code: String,
    pub default_currency_code: Option<String>,
    pub is_participating: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmazonAdsProfileSummary {
    pub profile_id: String,
    pub country_code: String,
    pub currency_code: Option<String>,
    pub account_name: String,
    pub account_type: Option<String>,
    pub marketplace_string_id: Option<String>,
}

#[derive(Deserialize)]
struct LwaTokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
}

fn map_lwa_token_error(status: u16, body: &[u8], refreshing: bool) -> AmazonApiError {
    match oauth::standard_token_error(status, body) {
        StandardTokenError::InvalidGrant => {
            AmazonApiError::InvalidCredentials("Amazon LWA 授权码或刷新令牌无效。".to_owned())
        }
        StandardTokenError::InvalidClient if !refreshing => {
            AmazonApiError::InvalidCredentials("Amazon LWA 应用凭据无效。".to_owned())
        }
        StandardTokenError::InvalidClient => {
            AmazonApiError::Unavailable("Amazon LWA 应用配置无效。".to_owned())
        }
        StandardTokenError::InvalidScope => {
            AmazonApiError::InsufficientAccess("Amazon LWA 授权范围无效。".to_owned())
        }
        StandardTokenError::RateLimited => AmazonApiError::RateLimited,
        _ => AmazonApiError::Unavailable(format!("Amazon LWA 返回状态 {status}。")),
    }
}

async fn read_lwa_response(
    res: reqwest::Response,
    refreshing: bool,
) -> Result<LwaTokenResponse, AmazonApiError> {
    let status = res.status();
    let body = oauth::read_oauth_body(res).await;
    if !status.is_success() {
        return Err(map_lwa_token_error(
            status.as_u16(),
            body.as_deref().unwrap_or_default(),
            refreshing,
        ));
    }
    let body =
        body.map_err(|_| AmazonApiError::Unavailable("Amazon LWA 返回了无效响应。".to_owned()))?;
    serde_json::from_slice(&body)
        .map_err(|_| AmazonApiError::Unavailable("Amazon LWA 返回了无效响应。".to_owned()))
}

pub async fn exchange_lwa_authorization_code(
    client: &reqwest::Client,
    lwa_origin_override: Option<&str>,
    client_id: &str,
    client_secret: &str,
    code: &str,
    redirect_uri: &str,
) -> Result<(String, String), AmazonApiError> {
    let base = lwa_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty());
    let endpoint = match base {
        Some(origin) => format!("{origin}/auth/o2/token"),
        None => LWA_TOKEN_URL.to_owned(),
    };
    let res = client
        .post(&endpoint)
        .form(&oauth::code_token_form(
            client_id,
            Some(client_secret),
            redirect_uri,
            code,
            None,
        ))
        .send()
        .await
        .map_err(|_| AmazonApiError::Unavailable("无法连接 Amazon LWA 授权服务。".to_owned()))?;
    let parsed = read_lwa_response(res, false).await?;
    let access_token = parsed
        .access_token
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            AmazonApiError::Unavailable("Amazon LWA 未返回 access_token。".to_owned())
        })?;
    let refresh_token = parsed
        .refresh_token
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            AmazonApiError::Unavailable("Amazon LWA 未返回 refresh_token。".to_owned())
        })?;
    Ok((access_token, refresh_token))
}

pub async fn refresh_lwa_access_token(
    client: &reqwest::Client,
    lwa_origin_override: Option<&str>,
    client_id: &str,
    client_secret: &str,
    refresh_token: &str,
) -> Result<String, AmazonApiError> {
    let base = lwa_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty());
    let endpoint = match base {
        Some(origin) => format!("{origin}/auth/o2/token"),
        None => LWA_TOKEN_URL.to_owned(),
    };
    let res = client
        .post(&endpoint)
        .form(&oauth::refresh_token_form(
            client_id,
            Some(client_secret),
            refresh_token,
        ))
        .send()
        .await
        .map_err(|_| AmazonApiError::Unavailable("无法连接 Amazon LWA 令牌服务。".to_owned()))?;
    let parsed = read_lwa_response(res, true).await?;
    parsed
        .access_token
        .filter(|v| !v.is_empty())
        .ok_or_else(|| AmazonApiError::Unavailable("Amazon LWA 未返回 access_token。".to_owned()))
}

#[derive(Deserialize)]
struct SpParticipationsEnvelope {
    payload: Option<Vec<SpParticipationItem>>,
}

#[derive(Deserialize)]
struct SpParticipationItem {
    marketplace: SpMarketplace,
    participation: Option<SpParticipation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpMarketplace {
    id: String,
    name: Option<String>,
    country_code: Option<String>,
    default_currency_code: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpParticipation {
    is_participating: Option<bool>,
}

pub async fn fetch_sp_api_marketplaces(
    client: &reqwest::Client,
    sp_origin_override: Option<&str>,
    region: AmazonRegion,
    access_token: &str,
) -> Result<Vec<AmazonMarketplaceSummary>, AmazonApiError> {
    let base = sp_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| region.sp_api_origin());
    let endpoint = format!("{base}/sellers/v1/marketplaceParticipations");
    let res = client
        .get(&endpoint)
        .header("x-amz-access-token", access_token)
        .send()
        .await
        .map_err(|_| AmazonApiError::Unavailable("无法连接 Amazon SP-API。".to_owned()))?;
    let status = res.status();
    if !status.is_success() {
        return Err(match status {
            StatusCode::UNAUTHORIZED => {
                AmazonApiError::InvalidCredentials("SP-API 访问令牌无效或已过期。".to_owned())
            }
            StatusCode::FORBIDDEN => {
                AmazonApiError::InsufficientAccess("SP-API 应用缺少卖家市场只读权限。".to_owned())
            }
            StatusCode::TOO_MANY_REQUESTS => AmazonApiError::RateLimited,
            _ => AmazonApiError::Unavailable(format!("Amazon SP-API 返回状态 {status}。")),
        });
    }
    let parsed: SpParticipationsEnvelope = res
        .json()
        .await
        .map_err(|_| AmazonApiError::Unavailable("Amazon SP-API 返回了无效响应。".to_owned()))?;
    let list = parsed
        .payload
        .unwrap_or_default()
        .into_iter()
        .map(|item| AmazonMarketplaceSummary {
            marketplace_id: item.marketplace.id.clone(),
            name: item
                .marketplace
                .name
                .unwrap_or_else(|| item.marketplace.id.clone()),
            country_code: item.marketplace.country_code.unwrap_or_default(),
            default_currency_code: item.marketplace.default_currency_code,
            is_participating: item
                .participation
                .and_then(|p| p.is_participating)
                .unwrap_or(true),
        })
        .collect();
    Ok(list)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdsProfileRaw {
    profile_id: serde_json::Value,
    country_code: Option<String>,
    currency_code: Option<String>,
    account_info: Option<AdsAccountInfoRaw>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdsAccountInfoRaw {
    name: Option<String>,
    #[serde(rename = "type")]
    account_type: Option<String>,
    marketplace_string_id: Option<String>,
}

pub async fn fetch_ads_profiles(
    client: &reqwest::Client,
    ads_origin_override: Option<&str>,
    region: AmazonRegion,
    client_id: &str,
    access_token: &str,
) -> Result<Vec<AmazonAdsProfileSummary>, AmazonApiError> {
    let base = ads_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| region.ads_api_origin());
    let endpoint = format!("{base}/v2/profiles");
    let res = client
        .get(&endpoint)
        .bearer_auth(access_token)
        .header("Amazon-Advertising-API-ClientId", client_id)
        .send()
        .await
        .map_err(|_| AmazonApiError::Unavailable("无法连接 Amazon Ads API。".to_owned()))?;
    let status = res.status();
    if !status.is_success() {
        return Err(match status {
            StatusCode::UNAUTHORIZED => {
                AmazonApiError::InvalidCredentials("Amazon Ads 授权令牌无效或已过期。".to_owned())
            }
            StatusCode::FORBIDDEN => AmazonApiError::InsufficientAccess(
                "Amazon Ads 应用缺少 Profile 只读权限。".to_owned(),
            ),
            StatusCode::TOO_MANY_REQUESTS => AmazonApiError::RateLimited,
            _ => AmazonApiError::Unavailable(format!("Amazon Ads API 返回状态 {status}。")),
        });
    }
    let rows: Vec<AdsProfileRaw> = res
        .json()
        .await
        .map_err(|_| AmazonApiError::Unavailable("Amazon Ads API 返回了无效响应。".to_owned()))?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let profile_id = match row.profile_id {
                serde_json::Value::Number(n) => n.to_string(),
                serde_json::Value::String(s) if !s.trim().is_empty() => s,
                _ => return None,
            };
            let info = row.account_info;
            let account_name = info
                .as_ref()
                .and_then(|i| i.name.clone())
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| format!("Profile {profile_id}"));
            Some(AmazonAdsProfileSummary {
                profile_id,
                country_code: row.country_code.unwrap_or_default(),
                currency_code: row.currency_code,
                account_name,
                account_type: info.as_ref().and_then(|i| i.account_type.clone()),
                marketplace_string_id: info.and_then(|i| i.marketplace_string_id),
            })
        })
        .collect())
}

#[cfg(test)]
mod lwa_secret_redaction_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn refresh_does_not_expose_upstream_error_description() {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", server.local_addr().unwrap());
        let listen = tokio::spawn(async move {
            let (mut socket, _) = server.accept().await.unwrap();
            let mut received = Vec::new();
            loop {
                let mut buf = [0_u8; 1024];
                let n = socket.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                received.extend_from_slice(&buf[..n]);
                if received.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let body = r#"{"error":"invalid_grant","error_description":"SECRET_MARKER echoed credential"}"#;
            let response = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let client = crate::http_client_builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(3))
            .build()
            .unwrap();
        let err = refresh_lwa_access_token(
            &client,
            Some(&origin),
            "fixture-id",
            "fixture-secret",
            "fixture-refresh",
        )
        .await
        .unwrap_err();
        assert_eq!(err.code(), "invalid_credentials");
        assert!(!err.message().contains("SECRET_MARKER"));
        assert!(!format!("{err:?}").contains("SECRET_MARKER"));
        listen.await.unwrap();
    }
}

#[cfg(test)]
mod oauth_standard_error_tests {
    use super::*;
    #[test]
    fn lwa_refresh_does_not_invalidate_existing_grant_on_client_or_transient_error() {
        let invalid_grant = br#"{"error":"invalid_grant"}"#;
        let invalid_client = br#"{"error":"invalid_client","error_description":"secret"}"#;
        assert!(matches!(
            map_lwa_token_error(400, invalid_grant, true),
            AmazonApiError::InvalidCredentials(_)
        ));
        assert!(matches!(
            map_lwa_token_error(400, invalid_client, true),
            AmazonApiError::Unavailable(_)
        ));
        assert!(matches!(
            map_lwa_token_error(400, invalid_client, false),
            AmazonApiError::InvalidCredentials(_)
        ));
        assert!(matches!(
            map_lwa_token_error(503, invalid_grant, true),
            AmazonApiError::Unavailable(_)
        ));
        assert!(matches!(
            map_lwa_token_error(400, b"bad gateway", true),
            AmazonApiError::Unavailable(_)
        ));
        assert!(matches!(
            map_lwa_token_error(429, invalid_grant, true),
            AmazonApiError::RateLimited
        ));
    }
}
