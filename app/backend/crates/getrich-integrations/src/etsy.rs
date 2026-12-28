use crate::oauth::{self, StandardTokenError};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

pub const ETSY_OAUTH_CONNECT_URL: &str = "https://www.etsy.com/oauth/connect";
pub const ETSY_API_DEFAULT_ORIGIN: &str = "https://api.etsy.com";
// Current Etsy Open API v3 authentication scope table (not retired OAuth 1.0 scopes).
pub const ETSY_SCOPES: &[&str] = &[
    "address_r",
    "address_w",
    "email_r",
    "listings_d",
    "listings_r",
    "listings_w",
    "profile_r",
    "profile_w",
    "shops_r",
    "shops_w",
    "transactions_r",
    "transactions_w",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EtsyApiError {
    InvalidCredentials(String),
    InsufficientAccess(String),
    RateLimited,
    Unavailable(String),
}

impl EtsyApiError {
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
            Self::RateLimited => "Etsy API 请求过于频繁，请稍后重试。",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EtsyShopSummary {
    pub shop_id: String,
    pub shop_name: String,
    pub currency_code: Option<String>,
    pub url: Option<String>,
}

#[derive(Clone)]
pub struct EtsyTokenBundle {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: i64,
    pub granted_scopes: Option<Vec<String>>,
}

impl std::fmt::Debug for EtsyTokenBundle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EtsyTokenBundle")
            .field("access_token", &"[REDACTED]")
            .field("refresh_token", &"[REDACTED]")
            .field("expires_in", &self.expires_in)
            .finish()
    }
}

#[derive(Deserialize)]
struct EtsyTokenRaw {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    token_type: Option<String>,
    scope: Option<String>,
}

pub use crate::oauth::pkce_s256_challenge;

pub fn all_etsy_scopes() -> Vec<String> {
    ETSY_SCOPES
        .iter()
        .map(|scope| (*scope).to_owned())
        .collect()
}

fn parse_granted_scopes(scope: &str) -> Vec<String> {
    // Only known scope names are retained; never infer privileges from the request.
    ETSY_SCOPES
        .iter()
        .filter(|s| scope.split_whitespace().any(|v| v == **s))
        .map(|s| (*s).to_owned())
        .collect()
}

pub fn build_etsy_authorize_url(
    connect_origin_override: Option<&str>,
    client_id: &str,
    redirect_uri: &str,
    scopes: &[String],
    state: &str,
    code_verifier: &str,
) -> Result<String, EtsyApiError> {
    let base = connect_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .map(|origin| format!("{origin}/oauth/connect"))
        .unwrap_or_else(|| ETSY_OAUTH_CONNECT_URL.to_owned());
    oauth::authorization_url(
        &base,
        client_id,
        redirect_uri,
        state,
        &scopes.join(" "),
        Some(&pkce_s256_challenge(code_verifier)),
        &[],
    )
    .map_err(|_| EtsyApiError::Unavailable("Etsy 授权地址无效。".to_owned()))
}

pub async fn exchange_etsy_code(
    client: &reqwest::Client,
    api_origin_override: Option<&str>,
    client_id: &str,
    redirect_uri: &str,
    code: &str,
    code_verifier: &str,
) -> Result<EtsyTokenBundle, EtsyApiError> {
    let base = api_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(ETSY_API_DEFAULT_ORIGIN);
    let endpoint = format!("{base}/v3/public/oauth/token");
    let res = client
        .post(&endpoint)
        .form(&oauth::code_token_form(
            client_id,
            None,
            redirect_uri,
            code,
            Some(code_verifier),
        ))
        .send()
        .await
        .map_err(|_| EtsyApiError::Unavailable("无法连接 Etsy OAuth 令牌服务。".to_owned()))?;
    parse_token_response(res).await
}

pub async fn refresh_etsy_token(
    client: &reqwest::Client,
    api_origin_override: Option<&str>,
    client_id: &str,
    refresh_token: &str,
) -> Result<EtsyTokenBundle, EtsyApiError> {
    let base = api_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(ETSY_API_DEFAULT_ORIGIN);
    let endpoint = format!("{base}/v3/public/oauth/token");
    let res = client
        .post(&endpoint)
        .form(&oauth::refresh_token_form(client_id, None, refresh_token))
        .send()
        .await
        .map_err(|_| EtsyApiError::Unavailable("无法连接 Etsy OAuth 刷新服务。".to_owned()))?;
    parse_token_response(res).await
}

async fn parse_token_response(res: reqwest::Response) -> Result<EtsyTokenBundle, EtsyApiError> {
    let status = res.status();
    let body = oauth::read_oauth_body(res).await;
    if !status.is_success() {
        return Err(map_token_error(
            status.as_u16(),
            body.as_deref().unwrap_or_default(),
        ));
    }
    let body =
        body.map_err(|_| EtsyApiError::Unavailable("Etsy OAuth 返回了无效响应。".to_owned()))?;
    parse_token_body(&body)
}

fn parse_token_body(body: &[u8]) -> Result<EtsyTokenBundle, EtsyApiError> {
    let parsed: EtsyTokenRaw = serde_json::from_slice(body)
        .map_err(|_| EtsyApiError::Unavailable("Etsy OAuth 返回了无效响应。".to_owned()))?;
    if parsed
        .token_type
        .as_deref()
        .is_some_and(|kind| !kind.eq_ignore_ascii_case("bearer"))
    {
        return Err(EtsyApiError::Unavailable(
            "Etsy OAuth 返回了无效的令牌类型。".to_owned(),
        ));
    }
    let access_token = parsed
        .access_token
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| EtsyApiError::Unavailable("Etsy OAuth 未返回 access_token。".to_owned()))?;
    let refresh_token = parsed
        .refresh_token
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| EtsyApiError::Unavailable("Etsy OAuth 未返回 refresh_token。".to_owned()))?;
    Ok(EtsyTokenBundle {
        access_token,
        refresh_token,
        granted_scopes: parsed.scope.as_deref().map(parse_granted_scopes),
        expires_in: parsed
            .expires_in
            .filter(|expires| (1..=86400).contains(expires))
            .ok_or_else(|| {
                EtsyApiError::Unavailable("Etsy OAuth 返回了无效的有效期。".to_owned())
            })?,
    })
}

fn map_token_error(status: u16, body: &[u8]) -> EtsyApiError {
    match oauth::standard_token_error(status, body) {
        StandardTokenError::InvalidGrant => {
            EtsyApiError::InvalidCredentials("Etsy OAuth 授权码或刷新令牌无效。".to_owned())
        }
        StandardTokenError::InvalidScope => {
            EtsyApiError::InsufficientAccess("Etsy OAuth 授权范围无效。".to_owned())
        }
        StandardTokenError::RateLimited => EtsyApiError::RateLimited,
        StandardTokenError::InvalidClient => {
            EtsyApiError::Unavailable("Etsy OAuth 应用配置无效。".to_owned())
        }
        _ => EtsyApiError::Unavailable(format!("Etsy OAuth 返回状态 {status}。")),
    }
}

#[derive(Deserialize)]
struct EtsyUserShopsEnvelope {
    results: Option<Vec<EtsyShopRaw>>,
    #[serde(flatten)]
    single: Option<EtsyShopRaw>,
}

#[derive(Deserialize)]
struct EtsyShopRaw {
    shop_id: Option<serde_json::Value>,
    shop_name: Option<String>,
    currency_code: Option<String>,
    url: Option<String>,
}

fn json_id_string(val: Option<&serde_json::Value>) -> Option<String> {
    match val? {
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        _ => None,
    }
}

pub async fn fetch_etsy_shops(
    client: &reqwest::Client,
    api_origin_override: Option<&str>,
    keystring: &str,
    shared_secret: &str,
    access_token: &str,
) -> Result<Vec<EtsyShopSummary>, EtsyApiError> {
    let base = api_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(ETSY_API_DEFAULT_ORIGIN);

    // The OAuth bearer token already identifies the consenting Etsy user.
    // Resolve their shop directly without requesting a profile scope.
    let Some((user_id, _)) = access_token.split_once('.').filter(|(id, token)| {
        !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()) && !token.is_empty()
    }) else {
        return Err(EtsyApiError::Unavailable(
            "无法识别 Etsy 用户 ID。".to_owned(),
        ));
    };

    let shops_res = client
        .get(format!("{base}/v3/application/users/{user_id}/shops"))
        .header("x-api-key", format!("{keystring}:{shared_secret}"))
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| EtsyApiError::Unavailable("无法读取 Etsy 店铺列表。".to_owned()))?;
    let shops_status = shops_res.status();
    if !shops_status.is_success() {
        return Err(match shops_status {
            StatusCode::UNAUTHORIZED => {
                EtsyApiError::InvalidCredentials("Etsy 访问令牌已失效，请重新授权。".to_owned())
            }
            StatusCode::FORBIDDEN => EtsyApiError::InsufficientAccess(
                "缺少读取 Etsy 店铺的只读权限 (shops_r)。".to_owned(),
            ),
            StatusCode::TOO_MANY_REQUESTS => EtsyApiError::RateLimited,
            _ => EtsyApiError::Unavailable(format!("Etsy 店铺接口返回状态 {shops_status}。")),
        });
    }
    let env: EtsyUserShopsEnvelope = shops_res
        .json()
        .await
        .map_err(|_| EtsyApiError::Unavailable("Etsy 店铺接口返回了无效响应。".to_owned()))?;

    let mut items = Vec::new();
    if let Some(results) = env.results {
        items.extend(results);
    } else if let Some(single) = env.single
        && single.shop_id.is_some()
    {
        items.push(single);
    }

    Ok(items
        .into_iter()
        .filter_map(|raw| {
            let shop_id = json_id_string(raw.shop_id.as_ref())?;
            let shop_name = raw
                .shop_name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("Shop {shop_id}"));
            Some(EtsyShopSummary {
                shop_id,
                shop_name,
                currency_code: raw.currency_code,
                url: raw.url,
            })
        })
        .collect())
}

#[cfg(test)]
mod token_debug_tests {
    use super::*;
    #[test]
    fn token_bundle_debug_never_exposes_tokens() {
        let bundle = EtsyTokenBundle {
            access_token: "ACCESS_MARKER".to_owned(),
            refresh_token: "REFRESH_MARKER".to_owned(),
            expires_in: 3600,
            granted_scopes: None,
        };
        let debug = format!("{bundle:?}");
        assert!(!debug.contains("ACCESS_MARKER") && !debug.contains("REFRESH_MARKER"));
        assert!(debug.contains("3600"));
    }
}

#[cfg(test)]
mod standard_oauth_tests {
    use super::*;

    #[test]
    fn only_authoritative_grant_failure_expires_etsy_credentials() {
        let grant = br#"{"error":"invalid_grant","error_description":"credential-secret"}"#;
        assert!(matches!(
            map_token_error(400, grant),
            EtsyApiError::InvalidCredentials(_)
        ));
        for (status, body) in [
            (401, b"gateway".as_slice()),
            (400, b"bad request"),
            (503, grant.as_slice()),
            (400, br#"{"error":"invalid_client"}"#),
        ] {
            let err = map_token_error(status, body);
            assert!(matches!(err, EtsyApiError::Unavailable(_)));
            assert!(!err.message().contains("credential-secret"));
        }
        assert!(matches!(
            map_token_error(429, grant),
            EtsyApiError::RateLimited
        ));
    }
    #[test]
    fn official_shaped_etsy_token_requires_valid_rotated_credentials_and_expiry() {
        let body=br#"{"access_token":"12345.synthetic-access","refresh_token":"12345.synthetic-refresh","token_type":"Bearer","expires_in":3600,"scope":"shops_r"}"#;
        let token = parse_token_body(body).unwrap();
        assert_eq!(token.expires_in, 3600);
        assert_eq!(token.refresh_token, "12345.synthetic-refresh");
        assert_eq!(token.granted_scopes, Some(vec!["shops_r".to_owned()]));
        assert_eq!(
            parse_granted_scopes("shops_r shops_r unknown listings_w"),
            vec!["listings_w", "shops_r"]
        );
        assert_eq!(
            parse_token_body(br#"{"access_token":"a","refresh_token":"r","expires_in":3600}"#)
                .unwrap()
                .granted_scopes,
            None
        );
        assert!(parse_token_body(br#"{"access_token":"a","expires_in":3600}"#).is_err());
        assert!(parse_token_body(br#"{"access_token":"a","refresh_token":"r"}"#).is_err());
        assert!(
            parse_token_body(br#"{"access_token":"a","refresh_token":"r","expires_in":-1}"#)
                .is_err()
        );
        assert!(parse_token_body(br#"{"access_token":"a","refresh_token":"r","expires_in":3600,"token_type":"wrong"}"#).is_err());
    }
}
