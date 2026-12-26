use super::accounts::{Account, check_zernio_with_client};
use super::error::ZernioReadError;
use getrich_core::contracts::ZernioStatusResponse;
use reqwest::redirect::Policy;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::time::Duration;

const ZERNIO_BASE_URL: &str = "https://api.zernio.com/v2";
const MAX_BODY: usize = 2 * 1024 * 1024;

pub struct ZernioClient<'a> {
    pub(crate) client: reqwest::Client,
    pub(crate) api_key: &'a str,
    pub(crate) base: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Pagination {
    pub(crate) has_more: bool,
    pub(crate) next_cursor: Option<String>,
}

impl Pagination {
    pub(crate) fn next(self) -> Result<Option<String>, ZernioReadError> {
        if !self.has_more {
            return Ok(None);
        }
        self.next_cursor
            .filter(|cursor| !cursor.is_empty() && cursor.len() <= 2048)
            .map(Some)
            .ok_or(ZernioReadError::Unavailable)
    }
}

#[derive(Deserialize)]
pub(crate) struct Page<T> {
    pub(crate) data: Vec<T>,
    pub(crate) pagination: Pagination,
}

impl<'a> ZernioClient<'a> {
    pub fn with_client(
        client: reqwest::Client,
        api_key: &'a str,
        override_base: Option<&'a str>,
    ) -> Self {
        Self {
            client,
            api_key,
            base: override_base.unwrap_or(ZERNIO_BASE_URL),
        }
    }

    pub fn new(api_key: &'a str, override_base: Option<&'a str>) -> Result<Self, ZernioReadError> {
        let client = crate::http_client_builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| ZernioReadError::Unavailable)?;
        Ok(Self::with_client(client, api_key, override_base))
    }

    pub(crate) async fn get<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<T, ZernioReadError> {
        let response = self
            .client
            .get(format!("{}{path}", self.base))
            .timeout(Duration::from_secs(8))
            .bearer_auth(self.api_key)
            .header("Accept", "application/json")
            .query(query)
            .send()
            .await
            .map_err(|_| ZernioReadError::Unavailable)?;
        if !response.status().is_success() {
            return Err(ZernioReadError::Http(response.status().as_u16()));
        }
        Self::read_json(response).await
    }

    pub(crate) async fn read_json<T: DeserializeOwned>(
        mut response: reqwest::Response,
    ) -> Result<T, ZernioReadError> {
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| ZernioReadError::Unavailable)?
        {
            if body.len() + chunk.len() > MAX_BODY {
                return Err(ZernioReadError::Unavailable);
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(|_| ZernioReadError::Unavailable)
    }

    pub(crate) async fn fetch_accounts(&self) -> Result<Vec<Account>, ZernioReadError> {
        self.accounts().await
    }
}

pub async fn check_zernio_connection(
    api_key: &str,
    base_url: Option<&str>,
) -> ZernioStatusResponse {
    match ZernioClient::new(api_key, base_url) {
        Ok(client) => check_zernio_with_client(&client).await,
        Err(_) => ZernioStatusResponse::Unavailable,
    }
}

pub async fn check_zernio_connection_with_client(
    http_client: &reqwest::Client,
    api_key: &str,
    base_url: Option<&str>,
) -> ZernioStatusResponse {
    let client = ZernioClient::with_client(http_client.clone(), api_key, base_url);
    check_zernio_with_client(&client).await
}
