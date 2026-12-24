use chrono::Utc;
use getrich_core::contracts::{
    FrankfurterSampleRate, FrankfurterTestResponse, FrankfurterTestState,
};
use regex::Regex;
use reqwest::redirect::Policy;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use std::time::Duration;

static DATE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").unwrap());
use getrich_core::contracts::FRANKFURTER_PUBLIC_API;

#[derive(Debug, Deserialize)]
struct FrankfurterRateRow {
    base: Option<String>,
    quote: Option<String>,
    rate: Option<f64>,
    date: Option<String>,
}

pub fn build_no_redirect_client() -> reqwest::Client {
    crate::http_client_builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .expect("reqwest client")
}

pub async fn fetch_frankfurter_rates(
    client: &reqwest::Client,
    base_url: Option<&str>,
    base: &str,
    quotes: &[String],
) -> Result<Vec<serde_json::Value>, reqwest::Error> {
    let origin = base_url.unwrap_or(FRANKFURTER_PUBLIC_API);
    let url = format!("{origin}/rates");
    let quotes_param = quotes.join(",");
    let res = client
        .get(&url)
        .query(&[("base", base), ("quotes", quotes_param.as_str())])
        .header("Accept", "application/json")
        .header("Cache-Control", "no-store")
        .send()
        .await?
        .error_for_status()?;
    res.json::<Vec<serde_json::Value>>().await
}

pub async fn verify_frankfurter_rates(
    client: &reqwest::Client,
    base_url: Option<&str>,
    base: &str,
    quotes: &[String],
) -> FrankfurterTestResponse {
    let checked_at = Utc::now().to_rfc3339();
    let mut seen = HashSet::new();
    let required: Vec<String> = quotes
        .iter()
        .filter(|q| q.as_str() != base && seen.insert((*q).clone()))
        .cloned()
        .collect();

    if required.is_empty() {
        return FrankfurterTestResponse {
            state: FrankfurterTestState::Error,
            checked_at,
            sample_date: String::new(),
            sample_rates: vec![],
            message: "请选择至少一种不同于基准货币的资产。".to_string(),
        };
    }

    let Ok(rows) = fetch_frankfurter_rates(client, base_url, base, &required).await else {
        return FrankfurterTestResponse {
            state: FrankfurterTestState::Error,
            checked_at,
            sample_date: String::new(),
            sample_rates: vec![],
            message: "无法读取 Frankfurter 参考汇率，请稍后重试。".to_string(),
        };
    };

    let mut pairs: HashMap<String, (String, f64)> = HashMap::new();
    for raw in rows {
        let Ok(row) = serde_json::from_value::<FrankfurterRateRow>(raw) else {
            continue;
        };
        let (Some(r_base), Some(r_quote), Some(r_rate), Some(r_date)) =
            (row.base, row.quote, row.rate, row.date)
        else {
            continue;
        };
        if r_base != base
            || !required.contains(&r_quote)
            || !r_rate.is_finite()
            || r_rate <= 0.0
            || !DATE_RE.is_match(&r_date)
        {
            continue;
        }
        let replace = match pairs.get(&r_quote) {
            Some((prev_date, _)) => prev_date < &r_date,
            None => true,
        };
        if replace {
            pairs.insert(r_quote, (r_date, r_rate));
        }
    }

    let mut valid_items = Vec::new();
    let mut missing = Vec::new();
    for code in &required {
        if let Some((date, rate)) = pairs.get(code) {
            valid_items.push((code.clone(), date.clone(), *rate));
        } else {
            missing.push(code.clone());
        }
    }

    let mut dates: Vec<String> = valid_items.iter().map(|(_, d, _)| d.clone()).collect();
    dates.sort();
    let sample_date = dates.into_iter().next().unwrap_or_default();
    let sample_rates: Vec<FrankfurterSampleRate> = valid_items
        .iter()
        .take(10)
        .map(|(quote, _, rate)| FrankfurterSampleRate {
            quote: quote.clone(),
            rate: *rate,
        })
        .collect();

    let message = if !missing.is_empty() {
        format!("缺少有效参考汇率：{}", missing.join("、"))
    } else {
        format!("已验证所选的 {} 组参考汇率。", valid_items.len())
    };

    FrankfurterTestResponse {
        state: if missing.is_empty() {
            FrankfurterTestState::Healthy
        } else {
            FrankfurterTestState::Error
        },
        checked_at,
        sample_date,
        sample_rates,
        message,
    }
}
