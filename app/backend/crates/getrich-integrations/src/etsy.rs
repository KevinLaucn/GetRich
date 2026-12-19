use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const ETSY_OAUTH_CONNECT_URL: &str = "https://www.etsy.com/oauth/connect";
pub const ETSY_API_DEFAULT_ORIGIN: &str = "https://api.etsy.com";
pub const ETSY_READONLY_SCOPES: &[&str] = &["shops_r", "listings_r", "transactions_r"];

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

#[derive(Debug, Clone)]
pub struct EtsyTokenBundle {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: i64,
}

#[derive(Deserialize)]
struct EtsyTokenRaw {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
}

pub fn pkce_s256_challenge(code_verifier: &str) -> String {
    let digest = Sha256::digest(code_verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

pub fn sanitize_readonly_scopes(requested: Option<&[String]>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(items) = requested {
        for item in items {
            let s = item.trim();
            if ETSY_READONLY_SCOPES.contains(&s) && !out.iter().any(|existing| existing == s) {
                out.push(s.to_owned());
            }
        }
    }
    if out.is_empty() {
        out.push("shops_r".to_owned());
    }
    out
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
    let mut url = reqwest::Url::parse(&base)
        .map_err(|_| EtsyApiError::Unavailable("Etsy 授权地址无效。".to_owned()))?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("scope", &scopes.join(" "))
        .append_pair("state", state)
        .append_pair("code_challenge", &pkce_s256_challenge(code_verifier))
        .append_pair("code_challenge_method", "S256");
    Ok(url.to_string())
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
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", client_id),
            ("redirect_uri", redirect_uri),
            ("code", code),
            ("code_verifier", code_verifier),
        ])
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
        .form(&[
            ("grant_type", "refresh_token"),
            ("client_id", client_id),
            ("refresh_token", refresh_token),
        ])
        .send()
        .await
        .map_err(|_| EtsyApiError::Unavailable("无法连接 Etsy OAuth 刷新服务。".to_owned()))?;
    parse_token_response(res).await
}

async fn parse_token_response(res: reqwest::Response) -> Result<EtsyTokenBundle, EtsyApiError> {
    let status = res.status();
    if !status.is_success() {
        return Err(match status {
            StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED => {
                EtsyApiError::InvalidCredentials("Etsy OAuth 授权码或刷新令牌无效。".to_owned())
            }
            StatusCode::TOO_MANY_REQUESTS => EtsyApiError::RateLimited,
            _ => EtsyApiError::Unavailable(format!("Etsy OAuth 返回状态 {status}。")),
        });
    }
    let parsed: EtsyTokenRaw = res
        .json()
        .await
        .map_err(|_| EtsyApiError::Unavailable("Etsy OAuth 返回了无效响应。".to_owned()))?;
    let access_token = parsed
        .access_token
        .filter(|v| !v.is_empty())
        .ok_or_else(|| EtsyApiError::Unavailable("Etsy OAuth 未返回 access_token。".to_owned()))?;
    let refresh_token = parsed
        .refresh_token
        .filter(|v| !v.is_empty())
        .ok_or_else(|| EtsyApiError::Unavailable("Etsy OAuth 未返回 refresh_token。".to_owned()))?;
    Ok(EtsyTokenBundle {
        access_token,
        refresh_token,
        expires_in: parsed.expires_in.unwrap_or(3600).max(60),
    })
}

#[derive(Deserialize)]
struct EtsyUserMe {
    user_id: Option<serde_json::Value>,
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
    access_token: &str,
) -> Result<Vec<EtsyShopSummary>, EtsyApiError> {
    let base = api_origin_override
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(ETSY_API_DEFAULT_ORIGIN);

    // Etsy v3 access tokens carry the numeric user_id prefix (`{user_id}.xxx`), and `/users/me` confirms it.
    let mut user_id = access_token
        .split('.')
        .next()
        .filter(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
        .map(str::to_owned);

    let me_res = client
        .get(format!("{base}/v3/application/users/me"))
        .header("x-api-key", keystring)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| EtsyApiError::Unavailable("无法连接 Etsy API。".to_owned()))?;
    let me_status = me_res.status();
    if !me_status.is_success() {
        return Err(match me_status {
            StatusCode::UNAUTHORIZED => {
                EtsyApiError::InvalidCredentials("Etsy 访问令牌已失效，请重新授权。".to_owned())
            }
            StatusCode::FORBIDDEN => {
                EtsyApiError::InsufficientAccess("Etsy 应用或令牌缺少只读权限。".to_owned())
            }
            StatusCode::TOO_MANY_REQUESTS => EtsyApiError::RateLimited,
            _ => EtsyApiError::Unavailable(format!("Etsy API 返回状态 {me_status}。")),
        });
    }
    if let Ok(me) = me_res.json::<EtsyUserMe>().await
        && let Some(uid) = json_id_string(me.user_id.as_ref())
    {
        user_id = Some(uid);
    }

    let Some(user_id) = user_id else {
        return Err(EtsyApiError::Unavailable(
            "无法识别 Etsy 用户 ID。".to_owned(),
        ));
    };

    let shops_res = client
        .get(format!("{base}/v3/application/users/{user_id}/shops"))
        .header("x-api-key", keystring)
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
