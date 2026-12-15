use getrich_core::contracts::ZernioStatusResponse;
use reqwest::redirect::Policy;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

const ZERNIO_BASE_URL: &str = "https://api.zernio.com/v2";

#[derive(Debug, Deserialize)]
struct ZernioAccountItem {
    id: Option<String>,
    status: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ZernioPagination {
    #[serde(rename = "hasMore")]
    has_more: Option<bool>,
    #[serde(rename = "nextCursor")]
    next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ZernioListResponse {
    data: Option<Vec<ZernioAccountItem>>,
    pagination: Option<ZernioPagination>,
}

pub async fn read_zernio_api_key() -> Option<String> {
    if let Ok(path) = std::env::var("ZERNIO_API_KEY_FILE") {
        let trimmed = path.trim();
        if !trimmed.is_empty()
            && let Ok(content) = tokio::fs::read_to_string(trimmed).await
        {
            let key = content.trim().to_string();
            if !key.is_empty() {
                return Some(key);
            }
        }
    }
    std::env::var("ZERNIO_API_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub async fn check_zernio_connection(
    api_key: &str,
    base_url: Option<&str>,
) -> ZernioStatusResponse {
    let client = match reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
    {
        Ok(c) => c,
        Err(_) => return ZernioStatusResponse::Unavailable,
    };

    let base = base_url.unwrap_or(ZERNIO_BASE_URL);
    let mut accounts: HashMap<String, String> = HashMap::new();
    let mut seen_cursors: HashSet<String> = HashSet::new();
    let mut cursor: Option<String> = None;

    loop {
        let mut req = client
            .get(format!("{base}/accounts"))
            .bearer_auth(api_key)
            .header("Accept", "application/json")
            .query(&[("limit", "100")]);
        if let Some(ref c) = cursor {
            req = req.query(&[("cursor", c.as_str())]);
        }

        let res = match req.send().await {
            Ok(r) => r,
            Err(_) => return ZernioStatusResponse::Unavailable,
        };

        let status = res.status().as_u16();
        if !res.status().is_success() {
            return match status {
                401 => ZernioStatusResponse::InvalidKey,
                403 => ZernioStatusResponse::InsufficientAccess,
                402 => ZernioStatusResponse::BillingRequired,
                429 => ZernioStatusResponse::RateLimited,
                _ => ZernioStatusResponse::Unavailable,
            };
        }

        let parsed: ZernioListResponse = match res.json().await {
            Ok(p) => p,
            Err(_) => return ZernioStatusResponse::Unavailable,
        };

        let (Some(data), Some(pagination)) = (parsed.data, parsed.pagination) else {
            return ZernioStatusResponse::Unavailable;
        };
        let Some(has_more) = pagination.has_more else {
            return ZernioStatusResponse::Unavailable;
        };

        for item in data {
            let (Some(id), Some(st)) = (item.id, item.status) else {
                return ZernioStatusResponse::Unavailable;
            };
            if id.is_empty() || !["connected", "disconnected", "parked"].contains(&st.as_str()) {
                return ZernioStatusResponse::Unavailable;
            }
            accounts.insert(id, st);
        }

        if !has_more {
            break;
        }
        let Some(next) = pagination.next_cursor.filter(|c| !c.is_empty()) else {
            return ZernioStatusResponse::Unavailable;
        };
        if !seen_cursors.insert(next.clone()) {
            return ZernioStatusResponse::Unavailable;
        }
        cursor = Some(next);
    }

    let mut connected_count = 0u64;
    let mut reconnect_count = 0u64;
    let mut parked_count = 0u64;
    for st in accounts.values() {
        match st.as_str() {
            "connected" => connected_count += 1,
            "disconnected" => reconnect_count += 1,
            "parked" => parked_count += 1,
            _ => {}
        }
    }

    ZernioStatusResponse::Verified {
        account_count: accounts.len() as u64,
        connected_count,
        reconnect_count,
        parked_count,
    }
}
