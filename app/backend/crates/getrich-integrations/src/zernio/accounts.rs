use super::client::{Page, ZernioClient};
use super::error::ZernioReadError;
use super::{channel, compact, platform, valid_zernio_id};
use getrich_core::chat::{ChatChannel, ChatProviderKind, ConnectionState, ProviderAccountSummary};
use getrich_core::contracts::{
    SocialInboxAccount, SocialInboxChannel, ZernioAuthorizedAccount, ZernioChannelAuthorization,
    ZernioStatusResponse,
};
use serde::Deserialize;
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Account {
    pub(crate) id: String,
    pub(crate) platform: String,
    pub(crate) status: String,
    pub(crate) username: Option<String>,
    pub(crate) display_name: Option<String>,
    pub(crate) needs_reconnection: Option<bool>,
    pub(crate) is_enabled: Option<bool>,
}

impl Account {
    pub(crate) fn effective_status(&self) -> &str {
        if self.status == "connected" && self.needs_reconnection == Some(true) {
            "disconnected"
        } else {
            &self.status
        }
    }

    pub(crate) fn inbox_account(self) -> Option<SocialInboxAccount> {
        if self.effective_status() != "connected" || self.is_enabled == Some(false) {
            return None;
        }
        let channel = channel(&self.platform)?;
        let label = compact(self.display_name, 120)
            .or_else(|| compact(self.username, 120))
            .unwrap_or_else(|| platform(channel).to_owned());
        Some(SocialInboxAccount {
            id: self.id,
            channel,
            label,
        })
    }

    pub(crate) fn to_provider_summary(&self) -> Option<ProviderAccountSummary> {
        let chat_channel = match self.platform.as_str() {
            "facebook" => ChatChannel::Facebook,
            "instagram" => ChatChannel::Instagram,
            "whatsapp" => ChatChannel::Whatsapp,
            _ => return None,
        };
        let connection_state = if self.is_enabled == Some(false) {
            ConnectionState::Disabled
        } else if self.effective_status() == "connected" {
            ConnectionState::Connected
        } else {
            ConnectionState::Disconnected
        };
        let display_name = compact(self.display_name.clone(), 120)
            .or_else(|| compact(self.username.clone(), 120))
            .unwrap_or_else(|| self.platform.clone());
        Some(ProviderAccountSummary {
            provider: ChatProviderKind::Zernio,
            channel: chat_channel,
            provider_account_id: self.id.clone(),
            native_account_ref: None,
            display_name,
            username: compact(self.username.clone(), 120),
            avatar_url: None,
            connection_state,
        })
    }
}

impl<'a> ZernioClient<'a> {
    pub(crate) async fn accounts(&self) -> Result<Vec<Account>, ZernioReadError> {
        let mut accounts = BTreeMap::new();
        let mut seen_cursors = HashSet::new();
        let mut cursor: Option<String> = None;
        for _ in 0..20 {
            let mut query = vec![("limit", "100"), ("includeSandbox", "false")];
            if let Some(cursor) = cursor.as_deref() {
                query.push(("cursor", cursor));
            }
            let page: Page<Account> = self.get("/accounts", &query).await?;
            for account in page.data {
                if !valid_zernio_id(&account.id)
                    || account.platform.is_empty()
                    || !["connected", "disconnected", "parked"].contains(&account.status.as_str())
                {
                    return Err(ZernioReadError::Unavailable);
                }
                accounts.insert(account.id.clone(), account);
            }
            cursor = page.pagination.next()?;
            match &cursor {
                None => return Ok(accounts.into_values().collect()),
                Some(next) if seen_cursors.insert(next.clone()) => (),
                _ => return Err(ZernioReadError::Unavailable),
            }
        }
        Err(ZernioReadError::Unavailable)
    }

    pub async fn inbox_accounts(&self) -> Result<Vec<SocialInboxAccount>, ZernioReadError> {
        Ok(self
            .accounts()
            .await?
            .into_iter()
            .filter_map(Account::inbox_account)
            .collect())
    }
}

pub(crate) async fn check_zernio_with_client(client: &ZernioClient<'_>) -> ZernioStatusResponse {
    let result = client.fetch_accounts().await;
    let accounts = match result {
        Ok(accounts) => accounts,
        Err(ZernioReadError::Http(401)) => return ZernioStatusResponse::InvalidKey,
        Err(ZernioReadError::Http(403)) => return ZernioStatusResponse::InsufficientAccess,
        Err(ZernioReadError::Http(402)) => return ZernioStatusResponse::BillingRequired,
        Err(ZernioReadError::Http(429)) => return ZernioStatusResponse::RateLimited,
        Err(_) => return ZernioStatusResponse::Unavailable,
    };
    let mut connected_count = 0;
    let mut reconnect_count = 0;
    let mut parked_count = 0;
    let mut channels = BTreeMap::new();
    let mut authorized_accounts = Vec::new();
    for account in &accounts {
        let summary = channel(&account.platform).map(|_| {
            channels
                .entry(account.platform.clone())
                .or_insert(ZernioChannelAuthorization {
                    connected_count: 0,
                    reconnect_count: 0,
                    parked_count: 0,
                })
        });
        match account.effective_status() {
            "connected" => {
                connected_count += 1;
                if account.is_enabled != Some(false) {
                    authorized_accounts.push(ZernioAuthorizedAccount {
                        platform: account.platform.clone(),
                        label: compact(account.display_name.clone(), 120)
                            .or_else(|| compact(account.username.clone(), 120))
                            .unwrap_or_else(|| account.platform.clone()),
                    });
                }
                if let Some(summary) = summary {
                    summary.connected_count += 1;
                }
            }
            "disconnected" => {
                reconnect_count += 1;
                if let Some(summary) = summary {
                    summary.reconnect_count += 1;
                }
            }
            "parked" => {
                parked_count += 1;
                if let Some(summary) = summary {
                    summary.parked_count += 1;
                }
            }
            _ => {}
        }
    }
    ZernioStatusResponse::Verified {
        account_count: accounts.len() as u64,
        connected_count,
        reconnect_count,
        parked_count,
        channels,
        authorized_accounts,
    }
}

pub(crate) fn social_channel_to_chat(ch: SocialInboxChannel) -> ChatChannel {
    match ch {
        SocialInboxChannel::Facebook => ChatChannel::Facebook,
        SocialInboxChannel::Instagram => ChatChannel::Instagram,
        SocialInboxChannel::Whatsapp => ChatChannel::Whatsapp,
    }
}
