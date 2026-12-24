use base64::{Engine as _, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use reqwest::StatusCode;
use reqwest::redirect::Policy;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CACHE_ENTRIES: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShippingEnvMode {
    Sandbox,
    Production,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WeightUnit {
    Kg,
    Lb,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DimensionUnit {
    Cm,
    In,
}

#[derive(Debug, Clone)]
pub struct RateQueryInput {
    pub origin_country: String,
    pub origin_postal_code: Option<String>,
    pub origin_city: Option<String>,
    pub destination_country: String,
    pub destination_postal_code: Option<String>,
    pub destination_city: Option<String>,
    pub destination_state_province: Option<String>,
    pub weight: f64,
    pub weight_unit: WeightUnit,
    pub length: Option<f64>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub dimension_unit: DimensionUnit,
    pub ship_date: Option<String>,
}

impl RateQueryInput {
    pub fn weight_kg(&self) -> f64 {
        match self.weight_unit {
            WeightUnit::Kg => self.weight,
            WeightUnit::Lb => self.weight * 0.45359237,
        }
    }

    pub fn weight_lb(&self) -> f64 {
        match self.weight_unit {
            WeightUnit::Kg => self.weight * 2.20462262,
            WeightUnit::Lb => self.weight,
        }
    }

    pub fn dim_cm(&self, val: Option<f64>) -> Option<f64> {
        val.map(|v| match self.dimension_unit {
            DimensionUnit::Cm => v,
            DimensionUnit::In => v * 2.54,
        })
    }

    pub fn dim_in(&self, val: Option<f64>) -> Option<f64> {
        val.map(|v| match self.dimension_unit {
            DimensionUnit::Cm => v / 2.54,
            DimensionUnit::In => v,
        })
    }
}

#[derive(Debug, Clone)]
pub struct FeeLine {
    pub label: String,
    pub amount: Option<String>,
    pub currency: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NormalizedQuote {
    pub provider_id: &'static str,
    pub carrier_name: &'static str,
    pub service_name: String,
    pub service_code: Option<String>,
    pub rate_kind: &'static str,
    pub total_amount: Option<String>,
    pub currency: Option<String>,
    pub transit_days: Option<String>,
    pub delivery_date: Option<String>,
    pub surcharges: Vec<FeeLine>,
    pub is_sandbox: bool,
}

#[derive(Debug, Clone)]
pub struct CarrierQuoteResult {
    pub provider_id: &'static str,
    pub carrier_name: &'static str,
    pub success: bool,
    pub error: Option<String>,
    pub duration_ms: u64,
    pub quotes: Vec<NormalizedQuote>,
}

struct CachedToken {
    token: String,
    expires_at: Instant,
}

pub struct ShippingTokenCache {
    entries: Mutex<HashMap<String, CachedToken>>,
}

impl Default for ShippingTokenCache {
    fn default() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }
}

impl ShippingTokenCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn get(&self, key: &str) -> Option<String> {
        let mut guard = self.entries.lock().await;
        let now = Instant::now();
        if let Some(entry) = guard.get(key) {
            if entry.expires_at > now {
                return Some(entry.token.clone());
            }
            guard.remove(key);
        }
        None
    }

    pub async fn put(&self, key: String, token: String, ttl_secs: u64) {
        if ttl_secs == 0 {
            return;
        }
        let mut guard = self.entries.lock().await;
        let now = Instant::now();
        guard.retain(|_, item| item.expires_at > now);
        if guard.len() >= MAX_CACHE_ENTRIES
            && let Some(first_key) = guard.keys().next().cloned()
        {
            guard.remove(&first_key);
        }
        guard.insert(
            key,
            CachedToken {
                token,
                expires_at: now + Duration::from_secs(ttl_secs),
            },
        );
    }

    pub async fn invalidate(&self, key: &str) {
        let mut guard = self.entries.lock().await;
        guard.remove(key);
    }
}

pub fn build_shipping_client() -> reqwest::Client {
    crate::http_client_builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(Policy::none())
        .build()
        .expect("shipping reqwest client")
}

fn cache_key_hash(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for p in parts {
        hasher.update(p.as_bytes());
        hasher.update(b"\x1f");
    }
    hex::encode(hasher.finalize())
}

fn format_money(val: f64) -> Option<String> {
    if val.is_finite() {
        Some(format!("{val:.2}"))
    } else {
        None
    }
}

fn parse_money_value(val: Option<&serde_json::Value>) -> Option<f64> {
    match val? {
        serde_json::Value::Number(n) => n.as_f64().filter(|v| v.is_finite()),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
        _ => None,
    }
}

fn normalize_currency(raw: Option<&str>) -> Option<String> {
    let code = raw?.trim().to_ascii_uppercase();
    if code.is_empty() {
        return None;
    }
    if code == "RMB" {
        Some("CNY".to_owned())
    } else {
        Some(code)
    }
}

// ============================================================================
// FedEx (OAuth + Rate and Transit Times)
// ============================================================================

#[derive(Clone)]
pub struct FedExCredentials {
    pub env: ShippingEnvMode,
    pub api_key: String,
    pub secret_key: String,
    pub account_number: String,
}

impl FedExCredentials {
    fn base_url(&self, override_origin: Option<&str>) -> String {
        override_origin
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| match self.env {
                ShippingEnvMode::Production => "https://apis.fedex.com".to_owned(),
                ShippingEnvMode::Sandbox => "https://apis-sandbox.fedex.com".to_owned(),
            })
    }
}

pub async fn fetch_fedex_token(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &FedExCredentials,
    origin_override: Option<&str>,
    force_refresh: bool,
) -> Result<String, String> {
    let base = creds.base_url(origin_override);
    let key = cache_key_hash(&["fedex", &base, &creds.api_key, &creds.account_number]);
    if !force_refresh && let Some(cached) = cache.get(&key).await {
        return Ok(cached);
    }

    let res = client
        .post(format!("{base}/oauth/token"))
        .form(&[
            ("grant_type", "client_credentials"),
            ("client_id", creds.api_key.as_str()),
            ("client_secret", creds.secret_key.as_str()),
        ])
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                "FedEx OAuth 请求超时。".to_owned()
            } else {
                "无法连接 FedEx OAuth 服务。".to_owned()
            }
        })?;

    let status = res.status();
    let payload: serde_json::Value = res.json().await.unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let msg = payload
            .pointer("/errors/0/message")
            .and_then(|v| v.as_str())
            .unwrap_or("FedEx OAuth 认证失败。");
        return Err(format!("FedEx 认证失败 ({status})：{msg}"));
    }
    let token = payload
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "FedEx OAuth 未返回 access_token。".to_owned())?
        .to_owned();
    let expires_in = payload
        .get("expires_in")
        .and_then(|v| v.as_u64())
        .unwrap_or(3600);
    cache
        .put(key, token.clone(), expires_in.saturating_sub(60).max(60))
        .await;
    Ok(token)
}

pub async fn query_fedex_rates(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &FedExCredentials,
    origin_override: Option<&str>,
    input: &RateQueryInput,
) -> CarrierQuoteResult {
    let start = Instant::now();
    let base = creds.base_url(origin_override);

    let token = match fetch_fedex_token(client, cache, creds, origin_override, false).await {
        Ok(t) => t,
        Err(err) => {
            return CarrierQuoteResult {
                provider_id: "fedex",
                carrier_name: "FedEx",
                success: false,
                error: Some(err),
                duration_ms: start.elapsed().as_millis() as u64,
                quotes: Vec::new(),
            };
        }
    };

    let weight_lb = (input.weight_lb() * 100.0).round() / 100.0;
    let mut pkg = serde_json::json!({
        "groupPackageCount": 1,
        "weight": { "units": "LB", "value": weight_lb.max(0.1) }
    });
    if let (Some(l), Some(w), Some(h)) = (
        input.dim_in(input.length),
        input.dim_in(input.width),
        input.dim_in(input.height),
    ) {
        pkg["dimensions"] = serde_json::json!({
            "length": l.ceil().max(1.0) as i64,
            "width": w.ceil().max(1.0) as i64,
            "height": h.ceil().max(1.0) as i64,
            "units": "IN"
        });
    }

    let mut shipper_addr = serde_json::Map::new();
    shipper_addr.insert(
        "countryCode".to_owned(),
        serde_json::Value::String(input.origin_country.clone()),
    );
    if let Some(ref pc) = input.origin_postal_code {
        shipper_addr.insert(
            "postalCode".to_owned(),
            serde_json::Value::String(pc.clone()),
        );
    }
    if let Some(ref city) = input.origin_city {
        shipper_addr.insert("city".to_owned(), serde_json::Value::String(city.clone()));
    }

    let mut recipient_addr = serde_json::Map::new();
    recipient_addr.insert(
        "countryCode".to_owned(),
        serde_json::Value::String(input.destination_country.clone()),
    );
    if let Some(ref pc) = input.destination_postal_code {
        recipient_addr.insert(
            "postalCode".to_owned(),
            serde_json::Value::String(pc.clone()),
        );
    }
    if let Some(ref city) = input.destination_city {
        recipient_addr.insert("city".to_owned(), serde_json::Value::String(city.clone()));
    }
    if let Some(ref state) = input.destination_state_province {
        recipient_addr.insert(
            "stateOrProvinceCode".to_owned(),
            serde_json::Value::String(state.clone()),
        );
    }

    let mut requested_shipment = serde_json::json!({
        "shipper": { "address": shipper_addr },
        "recipient": { "address": recipient_addr },
        "pickupType": "USE_SCHEDULED_PICKUP",
        "rateRequestType": ["ACCOUNT", "PREFERRED", "LIST"],
        "requestedPackageLineItems": [pkg]
    });
    if let Some(ref date) = input.ship_date {
        requested_shipment["shipDateStamp"] = serde_json::Value::String(date.clone());
    }

    let body = serde_json::json!({
        "accountNumber": { "value": creds.account_number },
        "rateRequestControlParameters": { "returnTransitTimes": true },
        "requestedShipment": requested_shipment
    });

    let res = client
        .post(format!("{base}/rate/v1/rates/quotes"))
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await;

    let elapsed = start.elapsed().as_millis() as u64;
    let res = match res {
        Ok(r) => r,
        Err(err) => {
            return CarrierQuoteResult {
                provider_id: "fedex",
                carrier_name: "FedEx",
                success: false,
                error: Some(if err.is_timeout() {
                    "FedEx 报价请求超时。".to_owned()
                } else {
                    "无法连接 FedEx 报价服务。".to_owned()
                }),
                duration_ms: elapsed,
                quotes: Vec::new(),
            };
        }
    };

    let status = res.status();
    let payload: serde_json::Value = res.json().await.unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let msg = payload
            .pointer("/errors/0/message")
            .and_then(|v| v.as_str())
            .unwrap_or("FedEx 报价接口返回错误。");
        return CarrierQuoteResult {
            provider_id: "fedex",
            carrier_name: "FedEx",
            success: false,
            error: Some(format!("FedEx ({status})：{msg}")),
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let details = payload
        .pointer("/output/rateReplyDetails")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    if details.is_empty() {
        return CarrierQuoteResult {
            provider_id: "fedex",
            carrier_name: "FedEx",
            success: false,
            error: Some("FedEx 未返回可报价服务。".to_owned()),
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let is_sandbox = creds.env == ShippingEnvMode::Sandbox;
    let quotes = details
        .into_iter()
        .map(|item| {
            let service_code = item
                .get("serviceType")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            let service_name = item
                .get("serviceName")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
                .or_else(|| service_code.clone())
                .unwrap_or_else(|| "FedEx 服务".to_owned());

            let rated = item
                .get("ratedShipmentDetails")
                .and_then(|v| v.as_array())
                .map(Vec::as_slice)
                .unwrap_or(&[]);

            let chosen = rated
                .iter()
                .find(|d| d.get("rateType").and_then(|v| v.as_str()) == Some("PREFERRED"))
                .or_else(|| {
                    rated
                        .iter()
                        .find(|d| d.get("rateType").and_then(|v| v.as_str()) == Some("ACCOUNT"))
                })
                .or_else(|| rated.first());

            let rate_kind = match chosen
                .and_then(|d| d.get("rateType"))
                .and_then(|v| v.as_str())
            {
                Some("PREFERRED" | "ACCOUNT") => "negotiated",
                Some("LIST") => "public",
                _ => "unknown",
            };

            let currency = chosen
                .and_then(|d| d.get("currency"))
                .and_then(|v| v.as_str())
                .and_then(|s| normalize_currency(Some(s)));

            let total_amount = chosen
                .and_then(|d| {
                    parse_money_value(d.get("totalNetChargeWithDutiesAndTaxes"))
                        .or_else(|| parse_money_value(d.get("totalNetCharge")))
                })
                .and_then(format_money);

            let mut surcharges = Vec::new();
            if let Some(base_charge) =
                chosen.and_then(|d| parse_money_value(d.get("totalBaseCharge")))
            {
                surcharges.push(FeeLine {
                    label: "基础运费".to_owned(),
                    amount: format_money(base_charge),
                    currency: currency.clone(),
                });
            }
            if let Some(list) = chosen
                .and_then(|d| d.pointer("/shipmentRateDetail/surCharges"))
                .and_then(|v| v.as_array())
            {
                for sc in list {
                    let label = sc
                        .get("description")
                        .or_else(|| sc.get("type"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("附加费")
                        .to_owned();
                    let amt = parse_money_value(sc.get("amount")).and_then(format_money);
                    surcharges.push(FeeLine {
                        label,
                        amount: amt,
                        currency: currency.clone(),
                    });
                }
            }

            let commit = item.get("commit").or_else(|| item.get("commitment"));
            let delivery_date = commit
                .and_then(|c| c.pointer("/dateDetail/dayFormat"))
                .and_then(|v| v.as_str())
                .map(|s| s.split('T').next().unwrap_or(s).to_owned());
            let transit_days = commit
                .and_then(|c| c.get("transitDays"))
                .and_then(|t| t.get("description").or(Some(t)))
                .and_then(|v| match v {
                    serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    _ => None,
                });

            NormalizedQuote {
                provider_id: "fedex",
                carrier_name: "FedEx",
                service_name,
                service_code,
                rate_kind,
                total_amount,
                currency,
                transit_days,
                delivery_date,
                surcharges,
                is_sandbox,
            }
        })
        .collect();

    CarrierQuoteResult {
        provider_id: "fedex",
        carrier_name: "FedEx",
        success: true,
        error: None,
        duration_ms: elapsed,
        quotes,
    }
}

// ============================================================================
// UPS (OAuth + Rating Shop)
// ============================================================================

#[derive(Clone)]
pub struct UpsCredentials {
    pub env: ShippingEnvMode,
    pub client_id: String,
    pub client_secret: String,
    pub account_number: String,
}

impl UpsCredentials {
    fn base_url(&self, override_origin: Option<&str>) -> String {
        override_origin
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| match self.env {
                ShippingEnvMode::Production => "https://onlinetools.ups.com".to_owned(),
                ShippingEnvMode::Sandbox => "https://wwwcie.ups.com".to_owned(),
            })
    }
}

pub async fn fetch_ups_token(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &UpsCredentials,
    origin_override: Option<&str>,
    force_refresh: bool,
) -> Result<String, String> {
    let base = creds.base_url(origin_override);
    let key = cache_key_hash(&["ups", &base, &creds.client_id, &creds.account_number]);
    if !force_refresh && let Some(cached) = cache.get(&key).await {
        return Ok(cached);
    }

    let basic = STANDARD.encode(format!("{}:{}", creds.client_id, creds.client_secret));
    let res = client
        .post(format!("{base}/security/v1/oauth/token"))
        .header("Authorization", format!("Basic {basic}"))
        .header("x-merchant-id", &creds.account_number)
        .form(&[("grant_type", "client_credentials")])
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                "UPS OAuth 请求超时。".to_owned()
            } else {
                "无法连接 UPS OAuth 服务。".to_owned()
            }
        })?;

    let status = res.status();
    let payload: serde_json::Value = res.json().await.unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let msg = payload
            .pointer("/response/errors/0/message")
            .and_then(|v| v.as_str())
            .unwrap_or("UPS OAuth 认证失败。");
        return Err(format!("UPS 认证失败 ({status})：{msg}"));
    }
    let token = payload
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "UPS OAuth 未返回 access_token。".to_owned())?
        .to_owned();
    let expires_in = payload
        .get("expires_in")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
        })
        .unwrap_or(3600);
    cache
        .put(key, token.clone(), expires_in.saturating_sub(300).max(60))
        .await;
    Ok(token)
}

pub async fn query_ups_rates(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &UpsCredentials,
    origin_override: Option<&str>,
    input: &RateQueryInput,
) -> CarrierQuoteResult {
    let start = Instant::now();
    let base = creds.base_url(origin_override);

    let mut token = match fetch_ups_token(client, cache, creds, origin_override, false).await {
        Ok(t) => t,
        Err(err) => {
            return CarrierQuoteResult {
                provider_id: "ups",
                carrier_name: "UPS",
                success: false,
                error: Some(err),
                duration_ms: start.elapsed().as_millis() as u64,
                quotes: Vec::new(),
            };
        }
    };

    let weight_kg = (input.weight_kg() * 100.0).round() / 100.0;
    let mut pkg = serde_json::json!({
        "PackagingType": { "Code": "02", "Description": "Package" },
        "PackageWeight": {
            "UnitOfMeasurement": { "Code": "KGS", "Description": "Kilograms" },
            "Weight": format!("{:.2}", weight_kg.max(0.1))
        }
    });
    let l = input.dim_cm(input.length);
    let w = input.dim_cm(input.width);
    let h = input.dim_cm(input.height);
    if l.is_some() || w.is_some() || h.is_some() {
        pkg["Dimensions"] = serde_json::json!({
            "UnitOfMeasurement": { "Code": "CM", "Description": "Centimeters" },
            "Length": format!("{:.1}", l.unwrap_or(1.0).max(1.0)),
            "Width": format!("{:.1}", w.unwrap_or(1.0).max(1.0)),
            "Height": format!("{:.1}", h.unwrap_or(1.0).max(1.0))
        });
    }

    let mut ship_from = serde_json::Map::new();
    ship_from.insert(
        "CountryCode".to_owned(),
        serde_json::Value::String(input.origin_country.clone()),
    );
    if let Some(ref pc) = input.origin_postal_code {
        ship_from.insert(
            "PostalCode".to_owned(),
            serde_json::Value::String(pc.clone()),
        );
    }
    if let Some(ref city) = input.origin_city {
        ship_from.insert("City".to_owned(), serde_json::Value::String(city.clone()));
    }

    let mut ship_to = serde_json::Map::new();
    ship_to.insert(
        "CountryCode".to_owned(),
        serde_json::Value::String(input.destination_country.clone()),
    );
    if let Some(ref pc) = input.destination_postal_code {
        ship_to.insert(
            "PostalCode".to_owned(),
            serde_json::Value::String(pc.clone()),
        );
    }
    if let Some(ref city) = input.destination_city {
        ship_to.insert("City".to_owned(), serde_json::Value::String(city.clone()));
    }
    if let Some(ref state) = input.destination_state_province {
        ship_to.insert(
            "StateProvinceCode".to_owned(),
            serde_json::Value::String(state.clone()),
        );
    }

    let body = serde_json::json!({
        "RateRequest": {
            "Request": {
                "RequestOption": "Shop",
                "TransactionReference": { "CustomerContext": "getrich" }
            },
            "Shipment": {
                "Shipper": {
                    "ShipperNumber": creds.account_number,
                    "Address": ship_from.clone()
                },
                "ShipTo": {
                    "Address": ship_to
                },
                "ShipFrom": {
                    "Address": ship_from
                },
                "PaymentDetails": {
                    "ShipmentCharge": [{
                        "Type": "01",
                        "BillShipper": { "AccountNumber": creds.account_number }
                    }]
                },
                "ShipmentRatingOptions": { "NegotiatedRatesIndicator": "Y" },
                "Package": pkg
            }
        }
    });

    let mut res = client
        .post(format!("{base}/api/rating/v2409/Shop"))
        .bearer_auth(&token)
        .header("transactionSrc", "getrich")
        .json(&body)
        .send()
        .await;

    if let Ok(ref resp) = res
        && resp.status() == StatusCode::UNAUTHORIZED
        && let Ok(refreshed) = fetch_ups_token(client, cache, creds, origin_override, true).await
    {
        token = refreshed;
        res = client
            .post(format!("{base}/api/rating/v2409/Shop"))
            .bearer_auth(&token)
            .header("transactionSrc", "getrich")
            .json(&body)
            .send()
            .await;
    }

    let elapsed = start.elapsed().as_millis() as u64;
    let res = match res {
        Ok(r) => r,
        Err(err) => {
            return CarrierQuoteResult {
                provider_id: "ups",
                carrier_name: "UPS",
                success: false,
                error: Some(if err.is_timeout() {
                    "UPS 报价请求超时。".to_owned()
                } else {
                    "无法连接 UPS 报价服务。".to_owned()
                }),
                duration_ms: elapsed,
                quotes: Vec::new(),
            };
        }
    };

    let status = res.status();
    let payload: serde_json::Value = res.json().await.unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let msg = payload
            .pointer("/response/errors/0/message")
            .and_then(|v| v.as_str())
            .unwrap_or("UPS 报价接口返回错误。");
        return CarrierQuoteResult {
            provider_id: "ups",
            carrier_name: "UPS",
            success: false,
            error: Some(format!("UPS ({status})：{msg}")),
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let rated = payload.pointer("/RateResponse/RatedShipment");
    let rows = match rated {
        Some(serde_json::Value::Array(arr)) => arr.clone(),
        Some(obj @ serde_json::Value::Object(_)) => vec![obj.clone()],
        _ => Vec::new(),
    };
    if rows.is_empty() {
        return CarrierQuoteResult {
            provider_id: "ups",
            carrier_name: "UPS",
            success: false,
            error: Some("UPS 未返回可报价服务。".to_owned()),
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let is_sandbox = creds.env == ShippingEnvMode::Sandbox;
    let quotes = rows
        .into_iter()
        .map(|row| {
            let service_code = row
                .pointer("/Service/Code")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            let service_name = ups_service_name(service_code.as_deref())
                .or_else(|| {
                    row.pointer("/Service/Description")
                        .and_then(|v| v.as_str())
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| "UPS 服务".to_owned());

            let negotiated = row.pointer("/NegotiatedRateCharges/TotalCharge");
            let negotiated_amount = negotiated
                .and_then(|c| parse_money_value(c.get("MonetaryValue")))
                .and_then(format_money);
            let public = row.get("TotalCharges");
            let public_amount = public
                .and_then(|c| parse_money_value(c.get("MonetaryValue")))
                .and_then(format_money);
            let (charge_obj, rate_kind, total_amount) = if negotiated_amount.is_some() {
                (negotiated, "negotiated", negotiated_amount)
            } else if public_amount.is_some() {
                (public, "public", public_amount)
            } else {
                (negotiated.or(public), "unknown", None)
            };

            let currency = charge_obj
                .and_then(|c| c.get("CurrencyCode"))
                .and_then(|v| v.as_str())
                .and_then(|s| normalize_currency(Some(s)));

            let mut surcharges = Vec::new();
            if let Some(base_amt) =
                parse_money_value(row.pointer("/TransportationCharges/MonetaryValue"))
            {
                surcharges.push(FeeLine {
                    label: "基础运费".to_owned(),
                    amount: format_money(base_amt),
                    currency: normalize_currency(
                        row.pointer("/TransportationCharges/CurrencyCode")
                            .and_then(|v| v.as_str()),
                    )
                    .or_else(|| currency.clone()),
                });
            }
            if let Some(opt_amt) =
                parse_money_value(row.pointer("/ServiceOptionsCharges/MonetaryValue"))
                && opt_amt > 0.0
            {
                surcharges.push(FeeLine {
                    label: "服务附加费".to_owned(),
                    amount: format_money(opt_amt),
                    currency: currency.clone(),
                });
            }

            let transit_days = row
                .pointer("/TimeInTransit/ServiceSummary/EstimatedArrival/BusinessDaysInTransit")
                .or_else(|| row.pointer("/GuaranteedDelivery/BusinessDaysInTransit"))
                .and_then(|v| match v {
                    serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    _ => None,
                });
            let delivery_date = row
                .pointer("/TimeInTransit/ServiceSummary/EstimatedArrival/Arrival/Date")
                .and_then(|v| v.as_str())
                .map(str::to_owned);

            NormalizedQuote {
                provider_id: "ups",
                carrier_name: "UPS",
                service_name,
                service_code,
                rate_kind,
                total_amount,
                currency,
                transit_days,
                delivery_date,
                surcharges,
                is_sandbox,
            }
        })
        .collect();

    CarrierQuoteResult {
        provider_id: "ups",
        carrier_name: "UPS",
        success: true,
        error: None,
        duration_ms: elapsed,
        quotes,
    }
}

fn ups_service_name(code: Option<&str>) -> Option<String> {
    let label = match code? {
        "01" => "UPS Next Day Air",
        "02" => "UPS 2nd Day Air",
        "03" => "UPS Ground",
        "07" => "UPS Worldwide Express",
        "08" => "UPS Worldwide Expedited",
        "11" => "UPS Standard",
        "12" => "UPS 3 Day Select",
        "13" => "UPS Next Day Air Saver",
        "14" => "UPS Next Day Air Early",
        "54" => "UPS Worldwide Express Plus",
        "65" => "UPS Worldwide Saver",
        "72" => "UPS Worldwide Economy DDU",
        "96" => "UPS Worldwide Express Freight",
        _ => return None,
    };
    Some(label.to_owned())
}

// ============================================================================
// YunTu 云途 (OAuth + /v1/price-trial/get)
// ============================================================================

#[derive(Clone)]
pub struct YunTuCredentials {
    pub env: ShippingEnvMode,
    pub app_id: String,
    pub app_secret: String,
    pub source_key: Option<String>,
    pub origin_code: Option<String>,
}

impl YunTuCredentials {
    fn base_url(&self, override_origin: Option<&str>) -> String {
        override_origin
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| match self.env {
                ShippingEnvMode::Production => "https://openapi.yunexpress.cn".to_owned(),
                ShippingEnvMode::Sandbox => "https://openapi-sbx.yunexpress.cn".to_owned(),
            })
    }
}

pub async fn fetch_yuntu_token(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &YunTuCredentials,
    origin_override: Option<&str>,
    force_refresh: bool,
) -> Result<String, String> {
    let base = creds.base_url(origin_override);
    let source = creds.source_key.as_deref().unwrap_or("");
    let key = cache_key_hash(&["yuntu", &base, &creds.app_id, source]);
    if !force_refresh && let Some(cached) = cache.get(&key).await {
        return Ok(cached);
    }

    let mut body = serde_json::json!({
        "grantType": "client_credentials",
        "appId": creds.app_id,
        "appSecret": creds.app_secret,
    });
    if let Some(sk) = creds.source_key.as_deref().filter(|s| !s.is_empty()) {
        body["sourceKey"] = serde_json::Value::String(sk.to_owned());
    }

    let res = client
        .post(format!("{base}/openapi/oauth2/token"))
        .json(&body)
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                "云途 OAuth 请求超时。".to_owned()
            } else {
                "无法连接云途 OAuth 服务。".to_owned()
            }
        })?;

    let status = res.status();
    let payload: serde_json::Value = res.json().await.unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let msg = payload
            .get("msg")
            .or_else(|| payload.get("message"))
            .and_then(|v| v.as_str())
            .unwrap_or("云途认证失败。");
        return Err(format!("云途认证失败 ({status})：{msg}"));
    }
    let token = payload
        .get("accessToken")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "云途 OAuth 未返回 accessToken。".to_owned())?
        .to_owned();
    let expires_in = payload
        .get("expiresIn")
        .and_then(|v| v.as_u64())
        .unwrap_or(3600);
    if expires_in > 60 {
        cache.put(key, token.clone(), expires_in - 60).await;
    }
    Ok(token)
}

fn yuntu_sign(app_secret: &str, date_ms: &str, uri: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(app_secret.as_bytes()).expect("HMAC accepts any key size");
    let message = format!("date={date_ms}&method=GET&uri={uri}");
    mac.update(message.as_bytes());
    STANDARD.encode(mac.finalize().into_bytes())
}

pub async fn query_yuntu_rates(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &YunTuCredentials,
    origin_override: Option<&str>,
    input: &RateQueryInput,
) -> CarrierQuoteResult {
    let start = Instant::now();
    if !input.origin_country.eq_ignore_ascii_case("CN") {
        return CarrierQuoteResult {
            provider_id: "yuntu",
            carrier_name: "YunTu",
            success: false,
            error: Some("云途小包专线仅支持中国 (CN) 始发。".to_owned()),
            duration_ms: start.elapsed().as_millis() as u64,
            quotes: Vec::new(),
        };
    }

    let base = creds.base_url(origin_override);
    let mut token = match fetch_yuntu_token(client, cache, creds, origin_override, false).await {
        Ok(t) => t,
        Err(err) => {
            return CarrierQuoteResult {
                provider_id: "yuntu",
                carrier_name: "YunTu",
                success: false,
                error: Some(err),
                duration_ms: start.elapsed().as_millis() as u64,
                quotes: Vec::new(),
            };
        }
    };

    let uri = "/v1/price-trial/get";
    let weight_kg = format!("{:.3}", input.weight_kg().max(0.001));
    let mut params = vec![
        ("country_code", input.destination_country.clone()),
        ("weight", weight_kg),
        ("weight_unit", "KG".to_owned()),
        ("package_type", "C".to_owned()),
        ("size_unit", "CM".to_owned()),
        ("pieces", "1".to_owned()),
    ];
    if let Some(ref pc) = input.destination_postal_code {
        params.push(("postal_code", pc.clone()));
    }
    if let Some(l) = input.dim_cm(input.length) {
        params.push(("length", format!("{:.1}", l.max(0.1))));
    }
    if let Some(w) = input.dim_cm(input.width) {
        params.push(("width", format!("{:.1}", w.max(0.1))));
    }
    if let Some(h) = input.dim_cm(input.height) {
        params.push(("height", format!("{:.1}", h.max(0.1))));
    }
    if let Some(ref origin_code) = creds.origin_code {
        params.push(("origin", origin_code.clone()));
    }

    let mut attempt = 0;
    let (status, payload) = loop {
        attempt += 1;
        let date_ms = chrono::Utc::now().timestamp_millis().to_string();
        let sign = yuntu_sign(&creds.app_secret, &date_ms, uri);
        let res = client
            .get(format!("{base}{uri}"))
            .query(&params)
            .header("token", &token)
            .header("date", &date_ms)
            .header("sign", &sign)
            .header("Accept-Language", "zh-CN")
            .send()
            .await;
        match res {
            Ok(r) => {
                let st = r.status();
                let body: serde_json::Value = r.json().await.unwrap_or(serde_json::Value::Null);
                let err_code = body.get("code").and_then(|v| v.as_str());
                if attempt == 1
                    && st == StatusCode::UNAUTHORIZED
                    && err_code == Some("0200401002")
                    && let Ok(refreshed) =
                        fetch_yuntu_token(client, cache, creds, origin_override, true).await
                {
                    token = refreshed;
                    continue;
                }
                break (st, body);
            }
            Err(err) => {
                return CarrierQuoteResult {
                    provider_id: "yuntu",
                    carrier_name: "YunTu",
                    success: false,
                    error: Some(if err.is_timeout() {
                        "云途报价请求超时。".to_owned()
                    } else {
                        "无法连接云途报价服务。".to_owned()
                    }),
                    duration_ms: start.elapsed().as_millis() as u64,
                    quotes: Vec::new(),
                };
            }
        }
    };

    let elapsed = start.elapsed().as_millis() as u64;
    let success_flag = payload
        .get("success")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !status.is_success() || !success_flag {
        let msg = payload
            .get("msg")
            .or_else(|| payload.get("message"))
            .and_then(|v| v.as_str())
            .unwrap_or("云途报价接口返回错误。");
        return CarrierQuoteResult {
            provider_id: "yuntu",
            carrier_name: "YunTu",
            success: false,
            error: Some(format!("云途：{msg}")),
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let rows = payload
        .get("result")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if rows.is_empty() {
        return CarrierQuoteResult {
            provider_id: "yuntu",
            carrier_name: "YunTu",
            success: false,
            error: Some("云途未返回可报价服务。".to_owned()),
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let mut groups: Vec<(String, Vec<serde_json::Value>, Option<String>)> = Vec::new();
    for row in rows {
        let convert_currency =
            normalize_currency(row.get("convert_currency").and_then(|v| v.as_str()));
        let currency = convert_currency
            .clone()
            .or_else(|| normalize_currency(row.get("currency").and_then(|v| v.as_str())));
        let group_key = serde_json::json!([
            row.get("product_code"),
            row.get("price_name"),
            row.get("price_type"),
            row.get("origin"),
            currency
        ])
        .to_string();
        if let Some((_, list, _)) = groups.iter_mut().find(|(k, _, _)| k == &group_key) {
            list.push(row);
        } else {
            groups.push((group_key, vec![row], currency));
        }
    }

    let is_sandbox = creds.env == ShippingEnvMode::Sandbox;
    let quotes = groups
        .into_iter()
        .map(|(_, fees, currency)| {
            let first = &fees[0];
            let service_code = first
                .get("product_code")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            let service_name = first
                .get("product_name")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| "云途小包专线".to_owned());
            let transit_days = first
                .get("interval_day")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);

            let mut total = 0.0_f64;
            let mut all_amounts_valid = !fees.is_empty() && currency.is_some();
            let mut surcharges = Vec::new();
            for fee in &fees {
                let use_converted = fee
                    .get("convert_currency")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| !s.trim().is_empty());
                let raw_amt = if use_converted {
                    fee.get("convert_amount")
                } else {
                    fee.get("calculate_amount")
                };
                let amt = parse_money_value(raw_amt);
                if let Some(val) = amt {
                    total += val;
                } else {
                    all_amounts_valid = false;
                }
                let code = fee.get("fee_name").and_then(|v| v.as_str()).unwrap_or("");
                let label = yuntu_fee_label(code);
                surcharges.push(FeeLine {
                    label,
                    amount: amt.and_then(format_money),
                    currency: currency.clone(),
                });
            }

            NormalizedQuote {
                provider_id: "yuntu",
                carrier_name: "YunTu",
                service_name,
                service_code,
                rate_kind: "negotiated",
                total_amount: if all_amounts_valid {
                    format_money(total)
                } else {
                    None
                },
                currency,
                transit_days,
                delivery_date: None,
                surcharges,
                is_sandbox,
            }
        })
        .collect();

    CarrierQuoteResult {
        provider_id: "yuntu",
        carrier_name: "YunTu",
        success: true,
        error: None,
        duration_ms: elapsed,
        quotes,
    }
}

fn yuntu_fee_label(code: &str) -> String {
    match code {
        "E1" => "运费".to_owned(),
        "E2" => "挂号费".to_owned(),
        "E4" => "保险费".to_owned(),
        "M1" => "偏远地区附加费".to_owned(),
        "H6" => "偏远燃油附加费".to_owned(),
        "P6" => "增值税".to_owned(),
        "P8" => "关税".to_owned(),
        "L8" => "DDP手续费".to_owned(),
        "PW" => "旺季附加费".to_owned(),
        "Ls0057" => "偏远费".to_owned(),
        "" => "费用".to_owned(),
        other => format!("费用（{other}）"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn currency_normalizes_rmb_to_cny() {
        assert_eq!(normalize_currency(Some("rmb")), Some("CNY".to_owned()));
        assert_eq!(normalize_currency(Some("USD")), Some("USD".to_owned()));
        assert_eq!(normalize_currency(Some("")), None);
    }

    #[test]
    fn yuntu_hmac_signature_is_deterministic() {
        let sig = yuntu_sign("secret123", "1700000000000", "/v1/price-trial/get");
        assert!(!sig.is_empty());
        assert_eq!(
            sig,
            yuntu_sign("secret123", "1700000000000", "/v1/price-trial/get")
        );
    }
}
