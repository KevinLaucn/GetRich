use base64::{Engine as _, engine::general_purpose::STANDARD};
use getrich_core::contracts::{ShippingCustomsDeclaration, ShippingDutiesPayer};
use hmac::{Hmac, Mac};
use reqwest::StatusCode;
use reqwest::redirect::Policy;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, OnceCell};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CACHE_ENTRIES: usize = 128;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

async fn bounded_json(mut response: reqwest::Response) -> serde_json::Value {
    if response
        .content_length()
        .is_some_and(|size| size > MAX_RESPONSE_BYTES as u64)
    {
        return serde_json::Value::Null;
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len().saturating_add(chunk.len()) <= MAX_RESPONSE_BYTES => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => break,
            _ => return serde_json::Value::Null,
        }
    }
    serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null)
}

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
    pub origin_state_province: Option<String>,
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
    pub customs_declaration: Option<ShippingCustomsDeclaration>,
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
    pub billed_weight: Option<String>,
    pub billed_weight_unit: Option<String>,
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
    pub warning: Option<String>,
    pub duration_ms: u64,
    pub quotes: Vec<NormalizedQuote>,
}

struct CachedToken {
    token: String,
    expires_at: Instant,
}

type TokenFlight = OnceCell<Result<String, String>>;

pub struct ShippingTokenCache {
    flights: Mutex<HashMap<String, Weak<TokenFlight>>>,
    entries: Mutex<HashMap<String, CachedToken>>,
}

impl Default for ShippingTokenCache {
    fn default() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            flights: Mutex::new(HashMap::new()),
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

    // Coalesce both cache misses and explicit refreshes by credential identity.
    // Weak entries don't retain completed tokens or errors indefinitely.
    async fn fetch(
        &self,
        key: String,
        force_refresh: bool,
        rejected_token: Option<&str>,
        load: impl Future<Output = Result<(String, u64), String>>,
    ) -> Result<String, String> {
        let usable = |token: &str| {
            !force_refresh || rejected_token.is_some_and(|rejected| token != rejected)
        };
        if let Some(token) = self.get(&key).await
            && usable(&token)
        {
            return Ok(token);
        }
        let flight = {
            let mut flights = self.flights.lock().await;
            flights.retain(|_, flight| flight.strong_count() > 0);
            if let Some(flight) = flights.get(&key).and_then(Weak::upgrade)
                // A completed flight may still have waiters. A late 401 must
                // not join that flight if its result is the rejected token.
                && !flight.get().is_some_and(|result| {
                    result.as_ref().is_ok_and(|token| rejected_token == Some(token.as_str()))
                })
            {
                flight
            } else {
                let flight = Arc::new(TokenFlight::new());
                flights.insert(key.clone(), Arc::downgrade(&flight));
                flight
            }
        };
        flight
            .get_or_init(|| async {
                if let Some(token) = self.get(&key).await
                    && usable(&token)
                {
                    return Ok(token);
                }
                // Do not retain a known rejected token or a failed forced verification.
                self.entries.lock().await.remove(&key);
                let (token, ttl) = load.await?;
                self.put(key, token.clone(), ttl).await;
                Ok(token)
            })
            .await
            .clone()
    }
}

pub fn build_shipping_client() -> reqwest::Client {
    crate::http_client_builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(Policy::none())
        .build()
        .expect("shipping reqwest client")
}

fn quote_http_error(provider: &str, status: StatusCode) -> String {
    let hint = match status {
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            "请求条件不符合承运商要求，请检查地址、邮编及包裹信息"
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => "认证或账号授权失败，请检查服务集成",
        StatusCode::TOO_MANY_REQUESTS => "请求过多，请稍后重试",
        _ if status.is_server_error() => "承运商服务暂时不可用，请稍后重试",
        _ => "报价接口返回错误",
    };
    format!("{provider} ({status})：{hint}。")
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

// Only expose a provider-reported billing weight with an explicitly reported unit.
fn parse_billed_weight(
    value: Option<&serde_json::Value>,
    unit: Option<&str>,
) -> (Option<String>, Option<String>) {
    let unit = match unit.map(str::trim).map(str::to_ascii_uppercase).as_deref() {
        Some("KG" | "KGS") => "kg",
        Some("LB" | "LBS") => "lb",
        _ => return (None, None),
    };
    match parse_money_value(value).filter(|n| *n > 0.0) {
        Some(n) => (Some(n.to_string()), Some(unit.to_owned())),
        None => (None, None),
    }
}

fn normalize_delivery_date(raw: &str) -> Option<String> {
    let day = raw.split('T').next()?;
    chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .or_else(|_| chrono::NaiveDate::parse_from_str(day, "%Y%m%d"))
        .ok()
        .map(|date| date.format("%Y-%m-%d").to_string())
}

fn normalize_currency(raw: Option<&str>) -> Option<String> {
    let code = raw?.trim().to_ascii_uppercase();
    if code.len() != 3 || !code.bytes().all(|c| c.is_ascii_alphabetic()) {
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
    fetch_fedex_token_inner(client, cache, creds, origin_override, force_refresh, None).await
}

async fn fetch_fedex_token_inner(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &FedExCredentials,
    origin_override: Option<&str>,
    force_refresh: bool,
    rejected_token: Option<&str>,
) -> Result<String, String> {
    let base = creds.base_url(origin_override);
    let key = cache_key_hash(&[
        "fedex",
        &base,
        &creds.api_key,
        &creds.secret_key,
        &creds.account_number,
    ]);
    cache
        .fetch(key, force_refresh, rejected_token, async {
            let res = client
                .post(format!("{base}/oauth/token"))
                .form(&[
                    ("grant_type", "client_credentials"),
                    ("client_id", creds.api_key.as_str()),
                    ("client_secret", creds.secret_key.as_str()),
                ])
                .timeout(REQUEST_TIMEOUT)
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
            let payload: serde_json::Value = bounded_json(res).await;
            if !status.is_success() {
                return Err(format!("FedEx 认证失败 ({status})。"));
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
                .unwrap_or(0);
            Ok((token, expires_in.min(86_400).saturating_sub(60)))
        })
        .await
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

    if let Some(error) = validate_fedex_input(input) {
        return CarrierQuoteResult {
            provider_id: "fedex",
            carrier_name: "FedEx",
            success: false,
            error: Some(error.to_owned()),
            warning: None,
            duration_ms: start.elapsed().as_millis() as u64,
            quotes: Vec::new(),
        };
    }
    let mut token = match fetch_fedex_token(client, cache, creds, origin_override, false).await {
        Ok(t) => t,
        Err(err) => {
            return CarrierQuoteResult {
                provider_id: "fedex",
                carrier_name: "FedEx",
                success: false,
                error: Some(err),
                warning: None,
                duration_ms: start.elapsed().as_millis() as u64,
                quotes: Vec::new(),
            };
        }
    };

    let weight_unit = match input.weight_unit {
        WeightUnit::Kg => "KG",
        WeightUnit::Lb => "LB",
    };
    let mut pkg = serde_json::json!({
        "groupPackageCount": 1,
        "weight": { "units": weight_unit, "value": input.weight }
    });
    if let (Some(l), Some(w), Some(h)) = (input.length, input.width, input.height) {
        pkg["dimensions"] = serde_json::json!({
            "length": l.ceil().max(1.0) as i64,
            "width": w.ceil().max(1.0) as i64,
            "height": h.ceil().max(1.0) as i64,
            "units": match input.dimension_unit { DimensionUnit::Cm => "CM", DimensionUnit::In => "IN" }
        });
    }

    let mut shipper_addr = serde_json::Map::new();
    shipper_addr.insert(
        "countryCode".to_owned(),
        serde_json::Value::String(input.origin_country.clone()),
    );
    if input.origin_postal_code.is_some() || input.origin_city.is_some() {
        shipper_addr.insert(
            "postalCode".to_owned(),
            serde_json::Value::String(input.origin_postal_code.clone().unwrap_or_default()),
        );
    }
    if let Some(ref city) = input.origin_city {
        shipper_addr.insert("city".to_owned(), serde_json::Value::String(city.clone()));
    }

    if let Some(ref state) = input.origin_state_province {
        shipper_addr.insert(
            "stateOrProvinceCode".to_owned(),
            serde_json::Value::String(state.clone()),
        );
    }

    let mut recipient_addr = serde_json::Map::new();
    recipient_addr.insert(
        "countryCode".to_owned(),
        serde_json::Value::String(input.destination_country.clone()),
    );
    if input.destination_postal_code.is_some() || input.destination_city.is_some() {
        recipient_addr.insert(
            "postalCode".to_owned(),
            serde_json::Value::String(input.destination_postal_code.clone().unwrap_or_default()),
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
        "rateRequestType": ["ACCOUNT", "LIST"],
        "packagingType": "YOUR_PACKAGING",
        "requestedPackageLineItems": [pkg]
    });
    if let Some(ref date) = input.ship_date {
        requested_shipment["shipDateStamp"] = serde_json::Value::String(date.clone());
    }
    // OPS-style quotation estimates only. Never store these assumptions as
    // actual shipment/customs data or send them to any shipment-creation API.
    let estimated_customs = (input.origin_country != input.destination_country
        && input.customs_declaration.is_none()
        && input.ship_date.is_some())
    .then(|| ShippingCustomsDeclaration {
        description: "General merchandise".to_owned(),
        country_of_manufacture: input.origin_country.clone(),
        quantity: 1,
        net_weight_kg: input.weight_kg(),
        declared_value: 10.0,
        declared_currency: "USD".to_owned(),
        duties_payer: ShippingDutiesPayer::Sender,
    });
    let customs = input
        .customs_declaration
        .as_ref()
        .or(estimated_customs.as_ref());
    if input.origin_country != input.destination_country
        && let Some(declaration) = customs
    {
        requested_shipment["customsClearanceDetail"] = fedex_customs_clearance(declaration);
    }

    let mut return_transit_times =
        input.origin_country == input.destination_country || customs.is_some();
    let mut body = serde_json::json!({
        "accountNumber": { "value": creds.account_number },
        "rateRequestControlParameters": { "returnTransitTimes": return_transit_times },
        "requestedShipment": requested_shipment
    });

    let mut res = client
        .post(format!("{base}/rate/v1/rates/quotes"))
        .bearer_auth(&token)
        .json(&body)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await;

    if let Ok(ref response) = res
        && response.status() == StatusCode::UNAUTHORIZED
        && let Ok(refreshed) =
            fetch_fedex_token_inner(client, cache, creds, origin_override, true, Some(&token)).await
    {
        token = refreshed;
        res = client
            .post(format!("{base}/rate/v1/rates/quotes"))
            .bearer_auth(&token)
            .json(&body)
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await;
    }
    // If the optional estimate is rejected, try the plain rate request with
    // the same address and parcel. Do not conceal a rejected user declaration.
    if estimated_customs.is_some()
        && res
            .as_ref()
            .is_ok_and(|response| response.status() == StatusCode::BAD_REQUEST)
    {
        return_transit_times = false;
        body["rateRequestControlParameters"]["returnTransitTimes"] = serde_json::json!(false);
        if let Some(shipment) = body["requestedShipment"].as_object_mut() {
            shipment.remove("customsClearanceDetail");
        }
        res = client
            .post(format!("{base}/rate/v1/rates/quotes"))
            .bearer_auth(&token)
            .json(&body)
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await;
    }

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
                warning: None,
                duration_ms: elapsed,
                quotes: Vec::new(),
            };
        }
    };

    let status = res.status();
    let payload: serde_json::Value = bounded_json(res).await;
    let elapsed = start.elapsed().as_millis() as u64;
    if !status.is_success() {
        return CarrierQuoteResult {
            provider_id: "fedex",
            carrier_name: "FedEx",
            success: false,
            error: Some(
                if status == StatusCode::BAD_REQUEST
                    && payload
                        .get("errors")
                        .and_then(|v| v.as_array())
                        .is_some_and(|errors| {
                            errors.iter().any(|e| {
                                e.get("code").and_then(|v| v.as_str())
                                    == Some("RATE.PAYMENTTYPE.NOTALLOWED")
                            })
                        })
                {
                    "FedEx 当前账号不支持所选税费承担方，请核对申报条件。".to_owned()
                } else {
                    quote_http_error("FedEx", status)
                },
            ),
            warning: None,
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
            warning: None,
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let is_sandbox = creds.env == ShippingEnvMode::Sandbox;
    let quotes = parse_fedex_quotes(details, is_sandbox);
    let has_valid_quote = quotes.iter().any(|quote| quote.total_amount.is_some());

    CarrierQuoteResult {
        provider_id: "fedex",
        carrier_name: "FedEx",
        success: has_valid_quote,
        error: (!has_valid_quote).then(|| "FedEx 返回服务但没有有效的运费金额及币种。".to_owned()),
        warning: Some(if return_transit_times && estimated_customs.is_some() {
            "FedEx 时效按 10 USD 货值估算，仅供询价；运费不含独立关税和税费。"
        } else if return_transit_times {
            "FedEx 按计划取件及自备包装估算运输运费；展示金额未包含独立报列的关税和税费，也不保证指定日期的实际服务可用性。"
        } else {
            "FedEx 已返回普通运费，暂未提供预计时效；报价不含独立关税和税费。"
        }.to_owned()),
        duration_ms: elapsed,
        quotes,
    }
}

// FedEx requires commodity details for cross-border transit-time estimates,
// but returns ordinary rates without them (verified against Rate v1).
fn fedex_customs_clearance(declaration: &ShippingCustomsDeclaration) -> serde_json::Value {
    serde_json::json!({
        "documentContent": "NON_DOCUMENTS",
        "dutiesPayment": {
            "paymentType": match declaration.duties_payer {
                ShippingDutiesPayer::Sender => "SENDER",
                ShippingDutiesPayer::Recipient => "RECIPIENT",
            }
        },
        "customsValue": {"amount":declaration.declared_value,"currency":declaration.declared_currency},
        "commodities": [{
            "description": declaration.description,
            "countryOfManufacture": declaration.country_of_manufacture,
            "quantity": declaration.quantity,
            "quantityUnits": "PCS",
            "weight": {"units":"KG","value":declaration.net_weight_kg},
            "customsValue": {"amount":declaration.declared_value,"currency":declaration.declared_currency},
            "unitPrice": {"amount":declaration.declared_value / f64::from(declaration.quantity),"currency":declaration.declared_currency}
        }]
    })
}

/// FedEx Rate v1 official Address_2: postalCode up to 10, stateOrProvinceCode up to 2.
/// Requiredness varies by country; official minimum examples use postal code only.
pub fn validate_fedex_address(
    postal: Option<&str>,
    province: Option<&str>,
) -> Result<(), &'static str> {
    if postal.is_some_and(|value| value.len() > 10) {
        return Err("FedEx 邮编最多支持 10 个字符。");
    }
    if province.is_some_and(|value| value.len() > 2) {
        return Err("FedEx 州/省字段最多支持 2 位代码，请勿填写全称。");
    }
    Ok(())
}

/// Rate API can use a valid postal code OR city in non-postal-aware areas.
/// HK and AE production rating accept city with an explicit empty postal field.
pub fn validate_fedex_location(
    postal: Option<&str>,
    city: Option<&str>,
    province: Option<&str>,
) -> Result<(), &'static str> {
    if postal.is_none() && city.is_none() {
        return Err("FedEx 地址至少需要邮编或城市。");
    }
    validate_fedex_address(postal, province)
}

// The exact ten-day window is evaluated in the shipper's local time zone.
// Only reject dates outside the window in every UTC offset.
fn validate_fedex_input(input: &RateQueryInput) -> Option<&'static str> {
    if let Err(error) = validate_fedex_location(
        input.origin_postal_code.as_deref(),
        input.origin_city.as_deref(),
        input.origin_state_province.as_deref(),
    )
    .and_then(|()| {
        validate_fedex_location(
            input.destination_postal_code.as_deref(),
            input.destination_city.as_deref(),
            input.destination_state_province.as_deref(),
        )
    }) {
        return Some(error);
    }
    if let Some(date) = input.ship_date.as_deref() {
        let Ok(date) = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d") else {
            return Some("FedEx 发货日期必须采用 YYYY-MM-DD 格式。");
        };
        if !(-1..=11).contains(&(date - chrono::Utc::now().date_naive()).num_days()) {
            return Some("FedEx 发货日期须为始发地当地日期至未来 10 天。");
        }
    }
    None
}

// ShipmentRateDetail.currency is the documented field. The official examples
// also echo it at the top level. Conflicting currencies are ambiguous.
fn fedex_rate_currency(rate: &serde_json::Value) -> Option<String> {
    let shipment = normalize_currency(
        rate.pointer("/shipmentRateDetail/currency")
            .and_then(|v| v.as_str()),
    );
    let top = normalize_currency(rate.get("currency").and_then(|v| v.as_str()));
    match (shipment, top) {
        (Some(a), Some(b)) if a != b => None,
        (Some(a), _) | (_, Some(a)) => Some(a),
        _ => None,
    }
}

fn fedex_transit_code_days(code: &str) -> Option<u8> {
    let code = code
        .strip_suffix("_DAYS")
        .or_else(|| code.strip_suffix("_DAY"))?;
    Some(match code {
        "ONE" => 1,
        "TWO" => 2,
        "THREE" => 3,
        "FOUR" => 4,
        "FIVE" => 5,
        "SIX" => 6,
        "SEVEN" => 7,
        "EIGHT" => 8,
        "NINE" => 9,
        "TEN" => 10,
        "ELEVEN" => 11,
        "TWELVE" => 12,
        "THIRTEEN" => 13,
        "FOURTEEN" => 14,
        "FIFTEEN" => 15,
        "SIXTEEN" => 16,
        "SEVENTEEN" => 17,
        "EIGHTEEN" => 18,
        "NINETEEN" => 19,
        "TWENTY" => 20,
        _ => return None,
    })
}

fn fedex_transit_days(
    item: &serde_json::Value,
    commit: Option<&serde_json::Value>,
) -> Option<String> {
    let days = commit.and_then(|c| c.get("transitDays"));
    if let Some(description) = days
        .and_then(|d| d.get("description").or(Some(d)))
        .and_then(|d| match d {
            serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
            serde_json::Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
    {
        return Some(description);
    }
    if let Some(min) = days
        .and_then(|d| d.get("minimumTransitTime"))
        .and_then(|d| d.as_str())
        .and_then(fedex_transit_code_days)
    {
        let max = days
            .and_then(|d| d.get("maximumTransitTime"))
            .and_then(|d| d.as_str())
            .and_then(fedex_transit_code_days);
        if let Some(max) = max
            && max > min
        {
            return Some(format!("{min}–{max} 天"));
        }
        return Some(min.to_string());
    }
    commit
        .and_then(|c| c.get("daysInTransit"))
        .and_then(|d| d.as_str())
        .and_then(fedex_transit_code_days)
        .or_else(|| {
            item.pointer("/operationalDetail/transitTime")
                .and_then(|d| d.as_str())
                .and_then(fedex_transit_code_days)
        })
        .map(|d| d.to_string())
}

fn parse_fedex_quotes(details: Vec<serde_json::Value>, is_sandbox: bool) -> Vec<NormalizedQuote> {
    details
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

            let rate_type = |d: &serde_json::Value| match d.get("rateType").and_then(|v| v.as_str())
            {
                Some("ACCOUNT") => 0,
                Some("LIST") => 1,
                // Preferred currency does not prove a negotiated account rate.
                _ => 2,
            };
            let usable = |d: &&serde_json::Value| {
                parse_money_value(d.get("totalNetCharge")).is_some_and(|v| v >= 0.0)
                    && fedex_rate_currency(d).is_some()
            };
            let chosen = rated
                .iter()
                .filter(usable)
                .min_by_key(|d| rate_type(d))
                .or_else(|| rated.iter().min_by_key(|d| rate_type(d)));

            let rate_kind = match chosen
                .and_then(|d| d.get("rateType"))
                .and_then(|v| v.as_str())
            {
                Some("ACCOUNT") => "negotiated",
                Some("LIST") => "public",
                _ => "unknown",
            };

            let currency = chosen.and_then(fedex_rate_currency);

            let total_amount = chosen
                .and_then(|d| parse_money_value(d.get("totalNetCharge")))
                .filter(|amount| currency.is_some() && *amount >= 0.0)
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
            let delivery_date = [
                commit.and_then(|c| c.pointer("/dateDetail/dayFormat")),
                // Alternate spelling exists in an official FedEx example.
                commit.and_then(|c| c.pointer("/dateDetail/dayCxsFormat")),
                item.pointer("/operationalDetail/deliveryDate"),
                item.pointer("/operationalDetail/commitDate"),
            ]
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
            .find_map(normalize_delivery_date);
            let transit_days = fedex_transit_days(&item, commit);
            let billing_weight =
                chosen.and_then(|d| d.pointer("/shipmentRateDetail/totalBillingWeight"));
            let (mut billed_weight, mut billed_weight_unit) = parse_billed_weight(
                billing_weight.and_then(|w| w.get("value")),
                billing_weight
                    .and_then(|w| w.get("units"))
                    .and_then(|v| v.as_str()),
            );
            // One-package requests can use the exact provider-reported billing
            // weight of the sole rated package when the shipment-level field is absent.
            if billed_weight.is_none()
                && let Some(packages) = chosen
                    .and_then(|d| d.get("ratedPackages"))
                    .and_then(|v| v.as_array())
                && packages.len() == 1
                && let Some(weight) = packages[0].pointer("/packageRateDetail/billingWeight")
            {
                (billed_weight, billed_weight_unit) = parse_billed_weight(
                    weight.get("value"),
                    weight.get("units").and_then(|v| v.as_str()),
                );
            }

            NormalizedQuote {
                provider_id: "fedex",
                carrier_name: "FedEx",
                service_name,
                service_code,
                rate_kind,
                total_amount,
                currency,
                billed_weight,
                billed_weight_unit,
                transit_days,
                delivery_date,
                surcharges,
                is_sandbox,
            }
        })
        .collect()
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
    fetch_ups_token_inner(client, cache, creds, origin_override, force_refresh, None).await
}

async fn fetch_ups_token_inner(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &UpsCredentials,
    origin_override: Option<&str>,
    force_refresh: bool,
    rejected_token: Option<&str>,
) -> Result<String, String> {
    let base = creds.base_url(origin_override);
    let key = cache_key_hash(&[
        "ups",
        &base,
        &creds.client_id,
        &creds.client_secret,
        &creds.account_number,
    ]);
    cache
        .fetch(key, force_refresh, rejected_token, async {
            let basic = STANDARD.encode(format!("{}:{}", creds.client_id, creds.client_secret));
            let res = client
                .post(format!("{base}/security/v1/oauth/token"))
                .header("Authorization", format!("Basic {basic}"))
                .header("x-merchant-id", &creds.account_number)
                .form(&[("grant_type", "client_credentials")])
                .timeout(REQUEST_TIMEOUT)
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
            let payload: serde_json::Value = bounded_json(res).await;
            if !status.is_success() {
                return Err(format!("UPS 认证失败 ({status})。"));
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
                .unwrap_or(0);
            Ok((token, expires_in.min(86_400).saturating_sub(300)))
        })
        .await
}

// The Rating API accepts at most six characters for PackageWeight.Weight.
// Preserve the supplied weight where possible; otherwise round upward at the
// finest available precision so that a small parcel is never quoted as zero.
fn ups_weight_string(weight: f64) -> Option<String> {
    if !weight.is_finite() || weight <= 0.0 {
        return None;
    }
    for precision in (0..=4).rev() {
        let scale = 10_f64.powi(precision);
        let rounded = format!("{weight:.precision$}", precision = precision as usize);
        let value = if rounded.parse::<f64>().ok()? < weight {
            format!(
                "{:.precision$}",
                (weight * scale).ceil() / scale,
                precision = precision as usize
            )
        } else {
            rounded
        };
        let value = if value.contains('.') {
            value.trim_end_matches('0').trim_end_matches('.')
        } else {
            &value
        };
        if value.len() <= 6 && value.parse::<f64>().ok()? > 0.0 {
            return Some(value.to_owned());
        }
    }
    None
}

fn ups_dimension_string(value: f64) -> String {
    let rounded = format!("{value:.2}");
    if rounded
        .parse::<f64>()
        .is_ok_and(|rounded_value| rounded_value < value)
    {
        format!("{:.2}", (value * 100.0).ceil() / 100.0)
    } else {
        rounded
    }
}

fn ups_postal_code(country: &str, code: &str) -> String {
    if matches!(country, "US" | "PR")
        && code.len() == 10
        && code.as_bytes()[5] == b'-'
        && code
            .bytes()
            .enumerate()
            .all(|(i, value)| i == 5 || value.is_ascii_digit())
    {
        code.replace('-', "")
    } else {
        code.to_owned()
    }
}

pub fn validate_ups_address(
    country: &str,
    postal_code: Option<&str>,
    city: Option<&str>,
    state: Option<&str>,
) -> Result<(), &'static str> {
    if postal_code.is_none() && city.is_none() {
        return Err("UPS 地址至少需要邮编或城市。");
    }
    if postal_code.is_some_and(|code| ups_postal_code(country, code).chars().count() > 9) {
        return Err("UPS 邮编最长为 9 个字符。");
    }
    if city.is_some_and(|name| name.chars().count() > 30) {
        return Err("UPS 城市最长为 30 个字符。");
    }
    if state.is_some_and(|code| code.len() != 2 || !code.bytes().all(|c| c.is_ascii_alphanumeric()))
    {
        return Err("UPS 州或省需要两个字符的代码。");
    }
    Ok(())
}

fn ups_address(
    country: &str,
    postal_code: Option<&str>,
    city: Option<&str>,
    state: Option<&str>,
) -> Result<serde_json::Value, String> {
    validate_ups_address(country, postal_code, city, state)?;
    let mut address = serde_json::json!({ "CountryCode": country });
    if let Some(code) = postal_code {
        address["PostalCode"] = serde_json::json!(ups_postal_code(country, code));
    }
    if let Some(name) = city {
        address["City"] = serde_json::json!(name);
    }
    if let Some(code) = state {
        address["StateProvinceCode"] = serde_json::json!(code.to_ascii_uppercase());
    }
    Ok(address)
}

fn ups_rate_request(
    creds: &UpsCredentials,
    input: &RateQueryInput,
) -> Result<(&'static str, serde_json::Value), String> {
    let (weight_unit, weight_unit_description) = match input.weight_unit {
        WeightUnit::Kg => ("KGS", "Kilograms"),
        WeightUnit::Lb => ("LBS", "Pounds"),
    };
    let mut pkg = serde_json::json!({
        "PackagingType": { "Code": "02", "Description": "Package" },
        "PackageWeight": {
            "UnitOfMeasurement": { "Code": weight_unit, "Description": weight_unit_description },
            "Weight": ups_weight_string(input.weight)
                .ok_or_else(|| "UPS 包裹重量超出接口支持的格式。".to_owned())?
        }
    });
    let l = input.dim_cm(input.length);
    let w = input.dim_cm(input.width);
    let h = input.dim_cm(input.height);
    if let (Some(l), Some(w), Some(h)) = (l, w, h) {
        pkg["Dimensions"] = serde_json::json!({
            "UnitOfMeasurement": { "Code": "CM", "Description": "Centimeters" },
            "Length": ups_dimension_string(l),
            "Width": ups_dimension_string(w),
            "Height": ups_dimension_string(h)
        });
    } else if input.origin_country == input.destination_country
        && matches!(input.origin_country.as_str(), "GB" | "PL")
    {
        return Err("UPS 英国、波兰境内报价需要完整包裹尺寸。".to_owned());
    }

    let ship_from = ups_address(
        &input.origin_country,
        input.origin_postal_code.as_deref(),
        input.origin_city.as_deref(),
        input.origin_state_province.as_deref(),
    )?;
    let ship_to = ups_address(
        &input.destination_country,
        input.destination_postal_code.as_deref(),
        input.destination_city.as_deref(),
        input.destination_state_province.as_deref(),
    )?;

    let mut body = serde_json::json!({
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
                "Package": [pkg]
            }
        }
    });

    // The rating-only endpoint requires invoice value for international
    // transit estimates. Use the approved OPS 100 CNY assumption only when
    // the caller has not supplied a specific quote declaration.
    let international = input.origin_country != input.destination_country;
    let request_option = if !(input.destination_country == "US" && input.destination_city.is_none())
        && let Some(ref date) = input.ship_date
    {
        if international {
            body["RateRequest"]["Shipment"]["InvoiceLineTotal"] = match &input.customs_declaration {
                Some(declaration) => serde_json::json!({
                    "CurrencyCode": declaration.declared_currency,
                    "MonetaryValue": declaration.declared_value.to_string()
                }),
                None => serde_json::json!({"CurrencyCode":"CNY", "MonetaryValue":"100"}),
            };
            body["RateRequest"]["Shipment"]["ShipmentTotalWeight"] = serde_json::json!({
                "UnitOfMeasurement": {"Code":weight_unit,"Description":weight_unit_description},
                "Weight": ups_weight_string(input.weight).ok_or_else(|| "UPS 包裹重量超出接口支持的格式。".to_owned())?
            });
        }
        body["RateRequest"]["Request"]["RequestOption"] = serde_json::json!("Shoptimeintransit");
        body["RateRequest"]["Shipment"]["DeliveryTimeInformation"] = serde_json::json!({
            "PackageBillType": "03", "Pickup": { "Date": date.replace('-', "") }
        });
        "Shoptimeintransit"
    } else {
        "Shop"
    };
    Ok((request_option, body))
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
    let (mut request_option, mut body) = match ups_rate_request(creds, input) {
        Ok(request) => request,
        Err(err) => {
            return CarrierQuoteResult {
                provider_id: "ups",
                carrier_name: "UPS",
                success: false,
                error: Some(err),
                warning: None,
                duration_ms: start.elapsed().as_millis() as u64,
                quotes: Vec::new(),
            };
        }
    };
    let mut token = match fetch_ups_token(client, cache, creds, origin_override, false).await {
        Ok(t) => t,
        Err(err) => {
            return CarrierQuoteResult {
                provider_id: "ups",
                carrier_name: "UPS",
                success: false,
                error: Some(err),
                warning: None,
                duration_ms: start.elapsed().as_millis() as u64,
                quotes: Vec::new(),
            };
        }
    };

    let mut res = client
        .post(format!("{base}/api/rating/v2409/{request_option}"))
        .bearer_auth(&token)
        .header("transId", hex::encode(rand::random::<[u8; 16]>()))
        .header("transactionSrc", "getrich")
        .json(&body)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await;

    if let Ok(ref resp) = res
        && resp.status() == StatusCode::UNAUTHORIZED
        && let Ok(refreshed) =
            fetch_ups_token_inner(client, cache, creds, origin_override, true, Some(&token)).await
    {
        token = refreshed;
        res = client
            .post(format!("{base}/api/rating/v2409/{request_option}"))
            .bearer_auth(&token)
            .header("transId", hex::encode(rand::random::<[u8; 16]>()))
            .header("transactionSrc", "getrich")
            .json(&body)
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await;
    }
    if request_option == "Shoptimeintransit"
        && input.customs_declaration.is_none()
        && res
            .as_ref()
            .is_ok_and(|response| response.status() == StatusCode::BAD_REQUEST)
    {
        request_option = "Shop";
        body["RateRequest"]["Request"]["RequestOption"] = serde_json::json!("Shop");
        if let Some(shipment) = body["RateRequest"]["Shipment"].as_object_mut() {
            shipment.remove("InvoiceLineTotal");
            shipment.remove("ShipmentTotalWeight");
            shipment.remove("DeliveryTimeInformation");
        }
        res = client
            .post(format!("{base}/api/rating/v2409/{request_option}"))
            .bearer_auth(&token)
            .header("transId", hex::encode(rand::random::<[u8; 16]>()))
            .header("transactionSrc", "getrich")
            .json(&body)
            .timeout(REQUEST_TIMEOUT)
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
                warning: None,
                duration_ms: elapsed,
                quotes: Vec::new(),
            };
        }
    };

    let status = res.status();
    let payload: serde_json::Value = bounded_json(res).await;
    let elapsed = start.elapsed().as_millis() as u64;
    if !status.is_success() {
        return CarrierQuoteResult {
            provider_id: "ups",
            carrier_name: "UPS",
            success: false,
            error: Some(quote_http_error("UPS", status)),
            warning: None,
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    if payload
        .pointer("/RateResponse/Response/ResponseStatus/Code")
        .is_some_and(|code| code.as_str() != Some("1") && code.as_i64() != Some(1))
    {
        return CarrierQuoteResult {
            provider_id: "ups",
            carrier_name: "UPS",
            success: false,
            error: Some("UPS 未确认报价成功。".to_owned()),
            warning: None,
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
            warning: None,
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let is_sandbox = creds.env == ShippingEnvMode::Sandbox;
    let quotes = parse_ups_quotes(rows, is_sandbox);
    let has_valid_quote = quotes.iter().any(|quote| quote.total_amount.is_some());
    let warning = if request_option == "Shop"
        && input.ship_date.is_some()
        && input.destination_country == "US"
        && input.destination_city.is_none()
    {
        "UPS 美国路线填写收货城市可查询预计时效；已返回普通运费。"
    } else if request_option == "Shop" && input.ship_date.is_some() {
        "UPS 已返回普通运费，暂未提供指定日期的预计时效。"
    } else if request_option == "Shoptimeintransit"
        && input.origin_country != input.destination_country
        && input.customs_declaration.is_none()
    {
        "UPS 时效按 100 CNY 货值估算，仅供询价；住宅派送可能产生额外费用。"
    } else if input.origin_country != input.destination_country
        && input.customs_declaration.is_some()
    {
        "UPS 使用申报金额及商业收货地址估算运输时效和运费，未包含独立关税和税费；住宅派送可能产生额外费用。"
    } else {
        "UPS 按商业收货地址试算，住宅派送可能产生额外费用。"
    };
    CarrierQuoteResult {
        provider_id: "ups",
        carrier_name: "UPS",
        success: has_valid_quote,
        error: (!has_valid_quote).then(|| "UPS 返回服务但没有有效的运费金额及币种。".to_owned()),
        warning: Some(warning.to_owned()),
        duration_ms: elapsed,
        quotes,
    }
}

fn parse_ups_quotes(rows: Vec<serde_json::Value>, is_sandbox: bool) -> Vec<NormalizedQuote> {
    rows.into_iter()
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
                .and_then(|c| {
                    normalize_currency(c.get("CurrencyCode").and_then(|v| v.as_str()))?;
                    parse_money_value(c.get("MonetaryValue"))
                })
                .filter(|v| *v >= 0.0)
                .and_then(format_money);
            let public = row.get("TotalCharges");
            let public_amount = public
                .and_then(|c| {
                    normalize_currency(c.get("CurrencyCode").and_then(|v| v.as_str()))?;
                    parse_money_value(c.get("MonetaryValue"))
                })
                .filter(|v| *v >= 0.0)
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
            if rate_kind == "public"
                && let Some(base_amt) =
                    parse_money_value(row.pointer("/TransportationCharges/MonetaryValue"))
            {
                surcharges.push(FeeLine {
                    label: "基础运费".to_owned(),
                    amount: format_money(base_amt),
                    currency: normalize_currency(
                        row.pointer("/TransportationCharges/CurrencyCode")
                            .and_then(|v| v.as_str()),
                    ),
                });
            }
            if rate_kind == "public"
                && let Some(opt_amt) =
                    parse_money_value(row.pointer("/ServiceOptionsCharges/MonetaryValue"))
                && opt_amt > 0.0
            {
                surcharges.push(FeeLine {
                    label: "服务附加费".to_owned(),
                    amount: format_money(opt_amt),
                    currency: normalize_currency(
                        row.pointer("/ServiceOptionsCharges/CurrencyCode")
                            .and_then(|v| v.as_str()),
                    ),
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
                .and_then(normalize_delivery_date);

            let (billed_weight, billed_weight_unit) = parse_billed_weight(
                row.pointer("/BillingWeight/Weight"),
                row.pointer("/BillingWeight/UnitOfMeasurement/Code")
                    .and_then(|v| v.as_str()),
            );

            NormalizedQuote {
                provider_id: "ups",
                carrier_name: "UPS",
                service_name,
                service_code,
                rate_kind,
                total_amount,
                currency,
                billed_weight,
                billed_weight_unit,
                transit_days,
                delivery_date,
                surcharges,
                is_sandbox,
            }
        })
        .collect()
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
    fetch_yuntu_token_inner(client, cache, creds, origin_override, force_refresh, None).await
}

async fn fetch_yuntu_token_inner(
    client: &reqwest::Client,
    cache: &ShippingTokenCache,
    creds: &YunTuCredentials,
    origin_override: Option<&str>,
    force_refresh: bool,
    rejected_token: Option<&str>,
) -> Result<String, String> {
    let base = creds.base_url(origin_override);
    let source = creds.source_key.as_deref().unwrap_or("");
    let key = cache_key_hash(&["yuntu", &base, &creds.app_id, &creds.app_secret, source]);
    cache
        .fetch(key, force_refresh, rejected_token, async {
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
                .timeout(REQUEST_TIMEOUT)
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
            let payload: serde_json::Value = bounded_json(res).await;
            if !status.is_success() {
                return Err(format!("云途认证失败 ({status})。"));
            }
            let token = payload
                .get("accessToken")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "云途 OAuth 未返回 accessToken。".to_owned())?
                .to_owned();
            let expires_in = payload
                .get("expiresIn")
                .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
                .unwrap_or(0);
            Ok((token, expires_in.min(86_400).saturating_sub(60)))
        })
        .await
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
            warning: None,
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
                warning: None,
                duration_ms: start.elapsed().as_millis() as u64,
                quotes: Vec::new(),
            };
        }
    };

    let uri = "/v1/price-trial/get";
    let weight_kg = input.weight_kg().to_string();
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
        params.push(("length", l.to_string()));
    }
    if let Some(w) = input.dim_cm(input.width) {
        params.push(("width", w.to_string()));
    }
    if let Some(h) = input.dim_cm(input.height) {
        params.push(("height", h.to_string()));
    }
    if let Some(origin_code) = creds
        .origin_code
        .as_deref()
        .map(str::trim)
        .filter(|code| !code.is_empty())
    {
        params.push(("origin", origin_code.to_owned()));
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
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await;
        match res {
            Ok(r) => {
                let st = r.status();
                let body: serde_json::Value = bounded_json(r).await;
                let err_code = body.get("code").and_then(|v| v.as_str());
                if attempt == 1
                    && st == StatusCode::UNAUTHORIZED
                    && err_code == Some("0200401002")
                    && let Ok(refreshed) = fetch_yuntu_token_inner(
                        client,
                        cache,
                        creds,
                        origin_override,
                        true,
                        Some(&token),
                    )
                    .await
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
                    warning: None,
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
        return CarrierQuoteResult {
            provider_id: "yuntu",
            carrier_name: "YunTu",
            success: false,
            error: Some(if status.is_success() {
                "云途拒绝报价，请检查查询条件及服务集成。".to_owned()
            } else {
                quote_http_error("云途", status)
            }),
            warning: None,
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
            warning: None,
            duration_ms: elapsed,
            quotes: Vec::new(),
        };
    }

    let groups = group_yuntu_fees(rows);
    let is_sandbox = creds.env == ShippingEnvMode::Sandbox;
    let quotes = parse_yuntu_quotes(groups, is_sandbox);
    let success = quotes.iter().any(|quote| quote.total_amount.is_some());

    CarrierQuoteResult {
        provider_id: "yuntu",
        carrier_name: "YunTu",
        success,
        error: (!success).then(|| "云途报价缺少有效金额、币种或物流渠道代码。".to_owned()),
        warning: Some({
            let origin_note = if creds
                .origin_code
                .as_deref()
                .is_some_and(|code| !code.trim().is_empty())
            {
                "云途依据服务集成中的始发地区代码报价，不使用工具设置中的发货城市、邮编或州/省。"
            } else {
                "云途依据账户配置的默认始发渠道报价，不使用工具设置中的发货城市、邮编或州/省。"
            };
            if input.ship_date.is_some() {
                format!("{origin_note} 当前接口不传递指定发货日期；报价仅反映查询时可用资费。")
            } else {
                origin_note.to_owned()
            }
        }),
        duration_ms: elapsed,
        quotes,
    }
}

fn yuntu_currency(row: &serde_json::Value) -> Option<String> {
    let converted = row.get("convert_currency").and_then(|v| v.as_str());
    if converted.is_some_and(|code| !code.trim().is_empty()) {
        normalize_currency(converted)
    } else {
        normalize_currency(row.get("currency").and_then(|v| v.as_str()))
    }
}

fn group_yuntu_fees(rows: Vec<serde_json::Value>) -> Vec<Vec<serde_json::Value>> {
    let mut groups: Vec<(String, Vec<serde_json::Value>)> = Vec::new();
    for row in rows {
        let key = serde_json::json!([
            row.get("product_code"),
            row.get("price_name"),
            row.get("price_type"),
            row.get("origin")
        ])
        .to_string();
        if let Some((_, group)) = groups.iter_mut().find(|(k, _)| k == &key) {
            group.push(row);
        } else {
            groups.push((key, vec![row]));
        }
    }
    groups.into_iter().map(|(_, group)| group).collect()
}

fn parse_yuntu_quotes(
    groups: Vec<Vec<serde_json::Value>>,
    is_sandbox: bool,
) -> Vec<NormalizedQuote> {
    groups
        .into_iter()
        .map(|fees| {
            let first = &fees[0];
            let currency = yuntu_currency(first);
            let currency_consistent =
                currency.is_some() && fees.iter().all(|fee| yuntu_currency(fee) == currency);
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
            let mut all_amounts_valid = currency_consistent
                && service_code
                    .as_ref()
                    .is_some_and(|code| !code.trim().is_empty());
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
                    currency: yuntu_currency(fee),
                });
            }

            // The existing YunTu fixture/API contract does not identify a billing weight.
            let (billed_weight, billed_weight_unit) = (None, None);

            NormalizedQuote {
                provider_id: "yuntu",
                carrier_name: "YunTu",
                service_name,
                service_code,
                rate_kind: "unknown",
                total_amount: if all_amounts_valid {
                    format_money(total)
                } else {
                    None
                },
                currency: if currency_consistent { currency } else { None },
                billed_weight,
                billed_weight_unit,
                transit_days,
                delivery_date: None,
                surcharges,
                is_sandbox,
            }
        })
        .collect()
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

    #[tokio::test]
    async fn completed_shipping_flight_cannot_replay_a_rejected_token() {
        let cache = ShippingTokenCache::new();
        let old_flight = Arc::new(TokenFlight::new());
        old_flight.set(Ok("rejected".to_owned())).unwrap();
        cache
            .flights
            .lock()
            .await
            .insert("fixture".to_owned(), Arc::downgrade(&old_flight));
        cache
            .put("fixture".to_owned(), "rejected".to_owned(), 60)
            .await;
        let result = cache
            .fetch("fixture".to_owned(), true, Some("rejected"), async {
                Ok(("renewed".to_owned(), 60))
            })
            .await
            .unwrap();
        assert_eq!(result, "renewed");
        assert_eq!(cache.get("fixture").await.as_deref(), Some("renewed"));
        assert_eq!(old_flight.get().unwrap().as_ref().unwrap(), "rejected");
    }

    #[tokio::test]
    async fn oauth_cache_coalesces_concurrent_credentials_and_retries_failure() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let requests = Arc::new(AtomicUsize::new(0));
        let counter = requests.clone();
        let parallel = Arc::new(tokio::sync::Barrier::new(2));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let step = counter.fetch_add(1, Ordering::SeqCst);
                let parallel = parallel.clone();
                tokio::spawn(async move {
                    let mut request = vec![0; 4096];
                    let _ = socket.read(&mut request).await.unwrap();
                    // Overlap requests deterministically at the mock OAuth boundary.
                    if step == 2 || step == 3 {
                        tokio::time::timeout(Duration::from_secs(2), parallel.wait())
                            .await
                            .expect("different credentials must refresh independently");
                    } else {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    let (status, body) = if step == 0 {
                        ("503 Service Unavailable", "{}".to_owned())
                    } else {
                        (
                            "200 OK",
                            serde_json::json!({
                                "access_token": format!("fixture-token-{step}"),
                                "expires_in": 3600
                            })
                            .to_string(),
                        )
                    };
                    socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
                });
            }
        });
        let cache = ShippingTokenCache::new();
        let client = crate::http_client_builder().no_proxy().build().unwrap();
        let creds = FedExCredentials {
            env: ShippingEnvMode::Sandbox,
            api_key: "fixture-key".into(),
            secret_key: "fixture-secret".into(),
            account_number: "fixture-account".into(),
        };
        let fetch = || fetch_fedex_token(&client, &cache, &creds, Some(&base), false);
        let (a, b, c) = tokio::join!(fetch(), fetch(), fetch());
        assert!(a.is_err() && b.is_err() && c.is_err());
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        let (a, b, c) = tokio::join!(fetch(), fetch(), fetch());
        let token = a.unwrap();
        assert_eq!(b.unwrap(), token);
        assert_eq!(c.unwrap(), token);
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        let other = FedExCredentials {
            api_key: "other-fixture".into(),
            ..creds.clone()
        };
        let refresh =
            || fetch_fedex_token_inner(&client, &cache, &creds, Some(&base), true, Some(&token));
        let (a, b, other_token) = tokio::join!(
            refresh(),
            refresh(),
            fetch_fedex_token(&client, &cache, &other, Some(&base), false)
        );
        let refreshed = a.unwrap();
        assert_eq!(b.unwrap(), refreshed);
        assert_ne!(other_token.unwrap(), refreshed);
        assert_eq!(requests.load(Ordering::SeqCst), 4);
        // A late 401 for the old token must not invalidate the newer refresh.
        assert_eq!(refresh().await.unwrap(), refreshed);
        assert_eq!(requests.load(Ordering::SeqCst), 4);
        server.abort();
    }

    #[test]
    fn fedex_picks_usable_account_rate_and_uses_only_reported_weight() {
        let rows = vec![serde_json::json!({
            "serviceType": "INTERNATIONAL_PRIORITY",
            "ratedShipmentDetails": [
                {"rateType": "LIST", "currency": "USD", "totalNetCharge": 80,
                 "shipmentRateDetail": {"totalBillingWeight": {"units": "LB", "value": 8}}},
                {"rateType": "ACCOUNT", "currency": "USD", "totalNetCharge": 42.5,
                 "totalNetChargeWithDutiesAndTaxes": 70,
                 "shipmentRateDetail": {"totalBillingWeight": {"units": "KG", "value": 2.5}}}
            ],
            "commit": {"dateDetail": {"dayFormat": "2027-01-05T10:30:00"}}
        })];
        let quotes = parse_fedex_quotes(rows, true);
        let q = &quotes[0];
        assert_eq!(q.rate_kind, "negotiated");
        assert_eq!(q.total_amount.as_deref(), Some("42.50"));
        assert_eq!(q.billed_weight.as_deref(), Some("2.5"));
        assert_eq!(q.billed_weight_unit.as_deref(), Some("kg"));
        assert_eq!(q.delivery_date.as_deref(), Some("2027-01-05"));
        assert!(q.is_sandbox);
        let rows = vec![serde_json::json!({"ratedShipmentDetails": [
            {"rateType": "ACCOUNT", "currency": "USD"},
            {"rateType": "LIST", "currency": "USD", "totalNetCharge": 15}
        ]})];
        let q = &parse_fedex_quotes(rows, false)[0];
        assert_eq!(q.rate_kind, "public");
        assert_eq!(q.total_amount.as_deref(), Some("15.00"));
        assert!(q.billed_weight.is_none());
    }

    #[test]
    fn ups_rating_request_follows_package_array_and_transit_requirements() {
        let creds = UpsCredentials {
            env: ShippingEnvMode::Sandbox,
            client_id: "fixture".to_owned(),
            client_secret: "fixture".to_owned(),
            account_number: "123456".to_owned(),
        };
        let mut input = RateQueryInput {
            origin_country: "CN".to_owned(),
            origin_postal_code: Some("518000".to_owned()),
            origin_city: Some("Shenzhen".to_owned()),
            origin_state_province: None,
            destination_country: "US".to_owned(),
            destination_postal_code: Some("90210".to_owned()),
            destination_city: None,
            destination_state_province: Some("CA".to_owned()),
            weight: 1.23456789,
            weight_unit: WeightUnit::Kg,
            length: Some(10.001),
            width: Some(8.5),
            height: Some(1.0),
            dimension_unit: DimensionUnit::Cm,
            ship_date: Some("2027-01-05".to_owned()),
            customs_declaration: None,
        };
        let (option, request) = ups_rate_request(&creds, &input).unwrap();
        assert_eq!(option, "Shop");
        let shipment = &request["RateRequest"]["Shipment"];
        assert!(shipment.get("InvoiceLineTotal").is_none());
        assert!(shipment.get("DeliveryTimeInformation").is_none());
        assert_eq!(shipment["Package"].as_array().unwrap().len(), 1);
        assert_eq!(shipment["Package"][0]["PackagingType"]["Code"], "02");
        assert_eq!(shipment["Package"][0]["PackageWeight"]["Weight"], "1.2346");
        assert_eq!(shipment["Package"][0]["Dimensions"]["Length"], "10.01");
        assert_eq!(shipment["ShipTo"]["Address"]["StateProvinceCode"], "CA");
        assert_eq!(
            shipment["ShipmentRatingOptions"]["NegotiatedRatesIndicator"],
            "Y"
        );
        input.customs_declaration = Some(ShippingCustomsDeclaration {
            description: "Printed paper cards".to_owned(),
            country_of_manufacture: "CN".to_owned(),
            quantity: 2,
            net_weight_kg: 1.0,
            declared_value: 20.0,
            declared_currency: "USD".to_owned(),
            duties_payer: ShippingDutiesPayer::Recipient,
        });
        // Live US transit rejects postcode+state without city, but ordinary Shop succeeds.
        assert_eq!(ups_rate_request(&creds, &input).unwrap().0, "Shop");
        input.destination_city = Some("Los Angeles".to_owned());
        input.destination_state_province = None;
        let mut without_declaration = input.clone();
        without_declaration.customs_declaration = None;
        let (option, estimated_request) = ups_rate_request(&creds, &without_declaration).unwrap();
        assert_eq!(option, "Shoptimeintransit");
        assert_eq!(
            estimated_request["RateRequest"]["Shipment"]["InvoiceLineTotal"],
            serde_json::json!({"CurrencyCode":"CNY","MonetaryValue":"100"})
        );
        assert!(without_declaration.customs_declaration.is_none());
        let (option, request) = ups_rate_request(&creds, &input).unwrap();
        assert_eq!(option, "Shoptimeintransit");
        let shipment = &request["RateRequest"]["Shipment"];
        assert_eq!(
            shipment["InvoiceLineTotal"],
            serde_json::json!({"CurrencyCode":"USD","MonetaryValue":"20"})
        );
        assert_eq!(
            shipment["ShipmentTotalWeight"],
            serde_json::json!({"UnitOfMeasurement":{"Code":"KGS","Description":"Kilograms"},"Weight":"1.2346"})
        );
        assert_eq!(
            shipment["DeliveryTimeInformation"]["Pickup"]["Date"],
            "20270105"
        );
        let customs = fedex_customs_clearance(input.customs_declaration.as_ref().unwrap());
        assert_eq!(customs["documentContent"], "NON_DOCUMENTS");
        assert_eq!(customs["dutiesPayment"]["paymentType"], "RECIPIENT");
        assert_eq!(
            customs["customsValue"],
            serde_json::json!({"amount":20.0,"currency":"USD"})
        );
        assert_eq!(customs["commodities"][0]["quantity"], 2);
        assert_eq!(
            customs["commodities"][0]["unitPrice"],
            serde_json::json!({"amount":10.0,"currency":"USD"})
        );
        input.ship_date = None;
        let (option, request) = ups_rate_request(&creds, &input).unwrap();
        assert_eq!(option, "Shop");
        assert!(
            request["RateRequest"]["Shipment"]
                .get("InvoiceLineTotal")
                .is_none()
        );
        input.ship_date = Some("2027-01-05".to_owned());
        input.destination_country = "CN".to_owned();
        let (option, request) = ups_rate_request(&creds, &input).unwrap();
        assert_eq!(option, "Shoptimeintransit");
        let shipment = &request["RateRequest"]["Shipment"];
        assert_eq!(
            shipment["DeliveryTimeInformation"]["Pickup"]["Date"],
            "20270105"
        );
        assert_eq!(shipment["DeliveryTimeInformation"]["PackageBillType"], "03");
        assert!(shipment.get("InvoiceLineTotal").is_none());
        input.origin_country = "GB".to_owned();
        input.destination_country = "GB".to_owned();
        input.length = None;
        assert!(ups_rate_request(&creds, &input).is_err());
    }

    #[test]
    fn ups_weights_never_round_to_zero_or_exceed_provider_length() {
        for weight in [0.00001, 0.1, 1.23456789, 123.456789, 999.99, 10000.0] {
            let encoded = ups_weight_string(weight).unwrap();
            assert!(encoded.len() <= 6);
            assert!(encoded.parse::<f64>().unwrap() >= weight);
        }
        assert_eq!(ups_weight_string(2.0).as_deref(), Some("2"));
        assert!(ups_weight_string(0.0).is_none());
    }

    #[test]
    fn ups_address_validates_without_inventing_street_or_postcode() {
        assert!(ups_address("HK", None, None, None).is_err());
        assert_eq!(
            ups_address("HK", None, Some("Hong Kong"), None).unwrap(),
            serde_json::json!({"CountryCode":"HK", "City":"Hong Kong"})
        );
        assert_eq!(
            ups_address("US", Some("90210-1234"), None, Some("ca")).unwrap(),
            serde_json::json!({"CountryCode":"US", "PostalCode":"902101234", "StateProvinceCode":"CA"})
        );
        assert!(ups_address("CN", Some("518000"), None, Some("Guangdong")).is_err());
        assert!(ups_address("CA", Some("0123456789"), None, None).is_err());
    }

    #[test]
    fn fedex_official_rate_shapes_without_duplicate_top_level_currency() {
        // FedEx RateQuotes-Resource.json: documented nested currency and timing fields.
        let rows = vec![serde_json::json!({
            "serviceType": "INTERNATIONAL_FIRST",
            "ratedShipmentDetails": [
                {"rateType":"LIST","totalNetCharge": 125.0,"shipmentRateDetail":{"currency":"USD"}},
                {"rateType":"ACCOUNT","totalNetCharge":54.25,"shipmentRateDetail":{
                    "currency":"CAD","surCharges":[{"type":"FUEL","amount":2.50}],
                    "totalBillingWeight":{"units":"LB","value":22}
                }},
                {"rateType":"PREFERRED","totalNetCharge":41.0,"shipmentRateDetail":{"currency":"USD"}}
            ],
            "commit": {"transitDays":{"minimumTransitTime":"TWO_DAYS","maximumTransitTime":"FOUR_DAYS"}},
            "operationalDetail": {"deliveryDate":"2027-01-05T12:00:00"}
        })];
        let quote = &parse_fedex_quotes(rows, false)[0];
        assert_eq!(quote.rate_kind, "negotiated");
        assert_eq!(quote.total_amount.as_deref(), Some("54.25"));
        assert_eq!(quote.currency.as_deref(), Some("CAD"));
        assert_eq!(quote.billed_weight.as_deref(), Some("22"));
        assert_eq!(quote.billed_weight_unit.as_deref(), Some("lb"));
        assert_eq!(quote.delivery_date.as_deref(), Some("2027-01-05"));
        assert_eq!(quote.transit_days.as_deref(), Some("2–4 天"));
        assert_eq!(quote.surcharges[0].currency.as_deref(), Some("CAD"));
    }

    #[test]
    fn fedex_preferred_currency_is_not_account_rate_and_conflicts_stay_unknown() {
        let rows = vec![serde_json::json!({"ratedShipmentDetails":[
            {"rateType":"PREFERRED","totalNetCharge":20,"shipmentRateDetail":{"currency":"EUR"},
             "ratedPackages":[{"packageRateDetail":{"billingWeight":{"value":2.5,"units":"KG"}}}]}
        ], "commit":{"daysInTransit":"THREE_DAYS"}})];
        let q = &parse_fedex_quotes(rows, false)[0];
        assert_eq!(q.rate_kind, "unknown");
        assert_eq!(q.total_amount.as_deref(), Some("20.00"));
        assert_eq!(q.billed_weight.as_deref(), Some("2.5"));
        assert_eq!(q.transit_days.as_deref(), Some("3"));
        let rows = vec![serde_json::json!({"ratedShipmentDetails":[
            {"rateType":"ACCOUNT","totalNetCharge":30,"currency":"CAD","shipmentRateDetail":{"currency":"USD"}}
        ]})];
        let q = &parse_fedex_quotes(rows, false)[0];
        assert!(q.total_amount.is_none());
        assert!(q.currency.is_none());
    }

    #[test]
    fn fedex_address_schema_bounds() {
        assert!(validate_fedex_address(Some("12345-6789"), Some("CA")).is_ok());
        assert!(validate_fedex_address(Some("12345678901"), Some("CA")).is_err());
        assert!(validate_fedex_address(None, Some("California")).is_err());
        assert!(validate_fedex_address(None, None).is_ok());
    }

    #[test]
    fn ups_negotiated_rate_does_not_mix_published_fee_breakdown() {
        let rows = vec![serde_json::json!({
            "Service": {"Code": "65"},
            "BillingWeight": {"Weight": "7.0", "UnitOfMeasurement": {"Code": "LBS"}},
            "TransportationCharges": {"CurrencyCode": "USD", "MonetaryValue": "80"},
            "ServiceOptionsCharges": {"CurrencyCode": "USD", "MonetaryValue": "10"},
            "TotalCharges": {"CurrencyCode": "USD", "MonetaryValue": "90"},
            "NegotiatedRateCharges": {"TotalCharge": {"CurrencyCode": "USD", "MonetaryValue": "45.50"}},
            "TimeInTransit": {"ServiceSummary": {"EstimatedArrival": {"Arrival": {"Date": "20270105"}}}}
        })];
        let q = &parse_ups_quotes(rows, false)[0];
        assert_eq!(q.rate_kind, "negotiated");
        assert_eq!(q.total_amount.as_deref(), Some("45.50"));
        assert_eq!(q.billed_weight.as_deref(), Some("7"));
        assert_eq!(q.billed_weight_unit.as_deref(), Some("lb"));
        assert!(q.surcharges.is_empty());
        assert_eq!(q.delivery_date.as_deref(), Some("2027-01-05"));
    }

    #[test]
    fn yuntu_mixed_currency_cannot_be_presented_as_complete_quote() {
        let rows = vec![
            serde_json::json!({"product_code":"A","currency":"RMB","fee_name":"E1","calculate_amount":20}),
            serde_json::json!({"product_code":"A","currency":"USD","fee_name":"E2","calculate_amount":10}),
        ];
        let quotes = parse_yuntu_quotes(group_yuntu_fees(rows), false);
        assert_eq!(quotes.len(), 1);
        assert!(quotes[0].total_amount.is_none());
        assert!(quotes[0].currency.is_none());
        assert_eq!(quotes[0].surcharges[0].currency.as_deref(), Some("CNY"));
        assert_eq!(quotes[0].surcharges[1].currency.as_deref(), Some("USD"));
        assert!(quotes[0].billed_weight.is_none());
    }

    #[test]
    fn billed_weight_requires_positive_number_and_known_provider_unit() {
        let weight = serde_json::json!("1.25");
        assert_eq!(
            parse_billed_weight(Some(&weight), Some("KGS")),
            (Some("1.25".to_owned()), Some("kg".to_owned()))
        );
        assert_eq!(parse_billed_weight(Some(&weight), None), (None, None));
        assert_eq!(
            parse_billed_weight(Some(&serde_json::json!(0)), Some("KG")),
            (None, None)
        );
    }

    #[test]
    fn currency_normalizes_rmb_to_cny() {
        assert_eq!(normalize_currency(Some("rmb")), Some("CNY".to_owned()));
        assert_eq!(normalize_currency(Some("USD")), Some("USD".to_owned()));
        assert_eq!(normalize_currency(Some("")), None);
    }

    #[tokio::test]
    async fn optional_transit_estimate_rejection_retries_plain_rate_only() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for fedex in [true, false] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                for step in 0..3 {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut headers = Vec::new();
                    while !headers.ends_with(b"\r\n\r\n") {
                        headers.push(socket.read_u8().await.unwrap());
                    }
                    let headers = String::from_utf8(headers).unwrap();
                    let size = headers
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                        .unwrap()
                        .1
                        .trim()
                        .parse::<usize>()
                        .unwrap();
                    let mut bytes = vec![0; size];
                    socket.read_exact(&mut bytes).await.unwrap();
                    let (status, response) = if step == 0 {
                        (
                            "200 OK",
                            serde_json::json!({"access_token":"fixture-token","expires_in":3600}),
                        )
                    } else {
                        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                        if fedex {
                            assert!(headers.starts_with("POST /rate/v1/rates/quotes "));
                            assert_eq!(
                                body["rateRequestControlParameters"]["returnTransitTimes"],
                                step == 1
                            );
                            let shipment = &body["requestedShipment"];
                            assert_eq!(shipment["recipient"]["address"]["postalCode"], "90002");
                            if step == 1 {
                                assert_eq!(
                                    shipment["customsClearanceDetail"]["customsValue"],
                                    serde_json::json!({"amount":10.0,"currency":"USD"})
                                );
                            } else {
                                assert!(shipment.get("customsClearanceDetail").is_none());
                            }
                        } else {
                            let shipment = &body["RateRequest"]["Shipment"];
                            assert_eq!(shipment["ShipTo"]["Address"]["PostalCode"], "90002");
                            if step == 1 {
                                assert!(
                                    headers
                                        .starts_with("POST /api/rating/v2409/Shoptimeintransit ")
                                );
                                assert_eq!(
                                    shipment["InvoiceLineTotal"],
                                    serde_json::json!({"CurrencyCode":"CNY","MonetaryValue":"100"})
                                );
                            } else {
                                assert!(headers.starts_with("POST /api/rating/v2409/Shop "));
                                assert!(shipment.get("InvoiceLineTotal").is_none());
                                assert!(shipment.get("DeliveryTimeInformation").is_none());
                            }
                        }
                        if step == 1 {
                            ("400 Bad Request", serde_json::json!({}))
                        } else if fedex {
                            (
                                "200 OK",
                                serde_json::json!({"output":{"rateReplyDetails":[{"serviceType":"INTERNATIONAL_PRIORITY","ratedShipmentDetails":[{"rateType":"ACCOUNT","currency":"CNY","totalNetCharge":100}]}]}}),
                            )
                        } else {
                            (
                                "200 OK",
                                serde_json::json!({"RateResponse":{"RatedShipment":[{"Service":{"Code":"65"},"TotalCharges":{"CurrencyCode":"CNY","MonetaryValue":"100"}}]}}),
                            )
                        }
                    };
                    let response = response.to_string();
                    socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
                }
            });
            let input = RateQueryInput {
                origin_country: "CN".into(),
                origin_postal_code: Some("528000".into()),
                origin_city: None,
                origin_state_province: None,
                destination_country: "US".into(),
                destination_postal_code: Some("90002".into()),
                destination_city: Some("Los Angeles".into()),
                destination_state_province: None,
                weight: 1.0,
                weight_unit: WeightUnit::Kg,
                length: None,
                width: None,
                height: None,
                dimension_unit: DimensionUnit::Cm,
                ship_date: Some(chrono::Utc::now().date_naive().to_string()),
                customs_declaration: None,
            };
            let client = crate::http_client_builder().no_proxy().build().unwrap();
            let cache = ShippingTokenCache::new();
            let result = if fedex {
                query_fedex_rates(
                    &client,
                    &cache,
                    &FedExCredentials {
                        env: ShippingEnvMode::Sandbox,
                        api_key: "fixture".into(),
                        secret_key: "fixture".into(),
                        account_number: "fixture".into(),
                    },
                    Some(&base),
                    &input,
                )
                .await
            } else {
                query_ups_rates(
                    &client,
                    &cache,
                    &UpsCredentials {
                        env: ShippingEnvMode::Sandbox,
                        client_id: "fixture".into(),
                        client_secret: "fixture".into(),
                        account_number: "fixture".into(),
                    },
                    Some(&base),
                    &input,
                )
                .await
            };
            assert!(result.success, "{:?}", result.error);
            assert_eq!(result.quotes.len(), 1);
            assert_eq!(result.quotes[0].total_amount.as_deref(), Some("100.00"));
            assert!(result.quotes[0].delivery_date.is_none());
            assert!(result.warning.as_deref().unwrap().contains("普通运费"));
            assert!(input.customs_declaration.is_none());
            tokio::time::timeout(Duration::from_secs(2), server)
                .await
                .unwrap()
                .unwrap();
        }
    }

    #[tokio::test]
    async fn yuntu_real_http_contract_refreshes_rejected_token_and_preserves_input() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let endpoint = base.clone();
        let server = tokio::spawn(async move {
            for step in 0..5 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut header = Vec::new();
                while !header.ends_with(b"\r\n\r\n") {
                    header.push(socket.read_u8().await.unwrap());
                }
                let header = String::from_utf8(header).unwrap();
                let mut lines = header.lines();
                let request_line = lines.next().unwrap();
                let fields: HashMap<String, &str> = lines
                    .filter_map(|line| {
                        line.split_once(':')
                            .map(|(key, value)| (key.to_ascii_lowercase(), value.trim()))
                    })
                    .collect();
                let (status, body) = if step == 0 || step == 2 {
                    assert_eq!(request_line, "POST /openapi/oauth2/token HTTP/1.1");
                    let size = fields["content-length"].parse::<usize>().unwrap();
                    let mut body = vec![0; size];
                    socket.read_exact(&mut body).await.unwrap();
                    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(
                        body,
                        serde_json::json!({
                            "grantType":"client_credentials","appId":"fixture-id",
                            "appSecret":"fixture-secret","sourceKey":"fixture-source"
                        })
                    );
                    (
                        "200 OK",
                        serde_json::json!({"accessToken":format!("fixture-{step}"),"expiresIn":"7200"}),
                    )
                } else {
                    let path = request_line.split_whitespace().nth(1).unwrap();
                    let uri = url::Url::parse(&format!("{endpoint}{path}")).unwrap();
                    assert!(request_line.starts_with("GET "));
                    assert_eq!(uri.path(), "/v1/price-trial/get");
                    let params: HashMap<_, _> = uri.query_pairs().collect();
                    assert_eq!(params["country_code"], "US");
                    assert_eq!(params["postal_code"], "90002");
                    assert_eq!(params["weight"], "0.6005");
                    assert_eq!(params["weight_unit"], "KG");
                    assert_eq!(params["size_unit"], "CM");
                    assert_eq!(params["package_type"], "C");
                    assert_eq!(params["pieces"], "1");
                    assert_eq!(params["height"], "10.25");
                    assert_eq!(params["origin"], "fixture-origin");
                    assert_eq!(fields["accept-language"], "zh-CN");
                    assert_eq!(
                        fields["sign"],
                        yuntu_sign("fixture-secret", fields["date"], uri.path())
                    );
                    assert_eq!(
                        fields["token"],
                        if step == 1 { "fixture-0" } else { "fixture-2" }
                    );
                    if step == 1 {
                        (
                            "401 Unauthorized",
                            serde_json::json!({"success":false,"code":"0200401002"}),
                        )
                    } else {
                        (
                            "200 OK",
                            serde_json::json!({"success":true,"result":[
                                {"product_code":"BKPHR","product_name":"fixture","price_name":"A","currency":"RMB","fee_name":"E1","calculate_amount":85.5},
                                {"product_code":"BKPHR","product_name":"fixture","price_name":"A","currency":"RMB","fee_name":"E2","calculate_amount":12.0}
                            ]}),
                        )
                    }
                };
                let body = body.to_string();
                socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        let client = crate::http_client_builder().no_proxy().build().unwrap();
        let cache = ShippingTokenCache::new();
        let credentials = YunTuCredentials {
            env: ShippingEnvMode::Sandbox,
            app_id: "fixture-id".to_owned(),
            app_secret: "fixture-secret".to_owned(),
            source_key: Some("fixture-source".to_owned()),
            origin_code: Some("fixture-origin".to_owned()),
        };
        let input = RateQueryInput {
            origin_country: "CN".to_owned(),
            origin_postal_code: None,
            origin_city: None,
            origin_state_province: None,
            destination_country: "US".to_owned(),
            destination_postal_code: Some("90002".to_owned()),
            destination_city: None,
            destination_state_province: None,
            weight: 0.6005,
            weight_unit: WeightUnit::Kg,
            length: Some(10.25),
            width: Some(10.25),
            height: Some(10.25),
            dimension_unit: DimensionUnit::Cm,
            ship_date: None,
            customs_declaration: None,
        };
        for _ in 0..2 {
            let result =
                query_yuntu_rates(&client, &cache, &credentials, Some(&base), &input).await;
            assert!(result.success);
            assert_eq!(result.quotes.len(), 1);
            assert_eq!(result.quotes[0].total_amount.as_deref(), Some("97.50"));
            assert!(result.quotes[0].billed_weight.is_none());
        }
        server.await.unwrap();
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
