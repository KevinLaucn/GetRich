use crate::chat::{routing::resolve_connection_authority, service::ChatCoreService};
use crate::integration_settings::{
    SavedAmazonSpApiSettings, SavedEtsySettings, SavedMedusaSettings,
};
use crate::routes::integration_settings::unavailable;
use crate::state::AppState;
use axum::response::Response;
use getrich_core::chat::{
    AuthorizationState, ChatChannel, ChatCoreError, ChatProviderKind, ConnectionState,
};
use getrich_db::chat::ChatConnectionStore;
use getrich_db::integration_settings::Provider;
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

fn etsy_shop(settings: &SavedEtsySettings) -> Option<&str> {
    let present = |value: &str| !value.trim().is_empty();
    if !settings.enabled
        || settings.last_health.as_deref() != Some("healthy")
        || !present(&settings.keystring)
        || !settings.shared_secret.as_deref().is_some_and(present)
        || !settings.access_token.as_deref().is_some_and(present)
        || !settings.refresh_token.as_deref().is_some_and(present)
    {
        return None;
    }
    // The commerce service refreshes short-lived access tokens on demand.
    // Keep its verified shop while the grant remains valid, without refreshing it here.
    let selected = settings.selected_shop_id.as_deref()?;
    if !present(selected) {
        return None;
    }
    settings
        .shops
        .iter()
        .find(|shop| shop.shop_id == selected)
        .map(|shop| shop.shop_name.as_str())
}

fn amazon_sellers(settings: &SavedAmazonSpApiSettings) -> impl Iterator<Item = &str> {
    settings.authorizations.iter().filter_map(|auth| {
        let selected = auth.selected_marketplace_id.as_deref()?;
        (settings.enabled
            && !settings.client_id.trim().is_empty()
            && !settings.client_secret.trim().is_empty()
            && !auth.refresh_token.trim().is_empty()
            && auth.last_health.as_deref() == Some("healthy")
            && !selected.trim().is_empty()
            && auth
                .marketplaces
                .iter()
                .any(|market| market.is_participating && market.marketplace_id == selected))
        .then_some(auth.name.as_str())
    })
}

fn medusa_store(settings: &SavedMedusaSettings) -> Option<&str> {
    let selected = settings.selected_store_id.as_deref()?;
    if !settings.enabled
        || settings.last_health.as_deref() != Some("healthy")
        || settings.base_url.trim().is_empty()
        || settings.secret_api_key.trim().is_empty()
        || selected.trim().is_empty()
    {
        return None;
    }
    settings
        .stores
        .iter()
        .find(|store| store.id == selected)
        .map(|store| store.name.as_str())
}

pub(super) async fn source_accounts(
    state: &AppState,
    subject: &str,
) -> Result<BTreeMap<String, Vec<String>>, Response> {
    let (Some(sessions), Some(crm), Some(admin)) = (
        state.sessions.as_ref(),
        state.crm_store.as_ref(),
        state.integrations.as_ref(),
    ) else {
        return Ok(BTreeMap::new());
    };
    // CRM is per login. The service directories are visible only to the integration admin.
    if !sessions.is_super_admin(subject) {
        return Ok(BTreeMap::new());
    }
    // Match CrmStore::resolve_workspace_id without creating a workspace on this read.
    let workspace = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM facai.workspaces ORDER BY created_at ASC LIMIT 1",
    )
    .fetch_optional(crm.pool())
    .await
    .map_err(|_| unavailable())?;
    let Some(workspace) = workspace else {
        return Ok(BTreeMap::new());
    };
    if ChatConnectionStore::new(admin.store.pool().clone())
        .studio_workspace_id()
        .await
        .map_err(|_| unavailable())?
        != Some(workspace)
    {
        return Ok(BTreeMap::new());
    }

    let mut accounts = BTreeMap::<String, BTreeSet<String>>::new();
    let mut disabled = BTreeSet::new();
    let mut add = |code: &str, label: &str| {
        let label = label.trim();
        if !label.is_empty() {
            accounts
                .entry(code.to_owned())
                .or_default()
                .insert(label.to_owned());
        }
    };

    let (connections, _) = ChatCoreService::new(state)
        .list_connections()
        .await
        .map_err(|_| unavailable())?;
    for conn in connections {
        if conn.workspace_id != workspace
            || conn
                .account_subject
                .as_deref()
                .is_some_and(|owner| owner != subject)
        {
            continue;
        }
        let code = match conn.channel {
            ChatChannel::Website => "site",
            channel => channel.as_str(),
        };
        if !conn.enabled
            || conn.authorization_state != AuthorizationState::Authorized
            || conn.connection_state != ConnectionState::Connected
        {
            if conn.authorization_state == AuthorizationState::Authorized {
                disabled.insert(code.to_owned());
            }
            continue;
        }
        // The directory already checks Meta grants and Zernio bindings in batches.
        // WeChat also needs the current bot owner and generation, website the default binding.
        if matches!(
            conn.provider,
            ChatProviderKind::WechatIlink | ChatProviderKind::NativeWebsite
        ) {
            match resolve_connection_authority(state, &conn).await {
                Ok(_) => {}
                Err(ChatCoreError::Unauthorized | ChatCoreError::InvalidTarget) => continue,
                Err(_) => return Err(unavailable()),
            }
        }
        add(code, &conn.display_name);
    }

    let gmail_client = admin
        .gmail
        .borrow()
        .as_ref()
        .filter(|cfg| {
            cfg.enabled && !cfg.client_id.trim().is_empty() && !cfg.client_secret.trim().is_empty()
        })
        .map(|cfg| cfg.client_id.clone());
    if let (Some(_), Some(store), Some(client)) = (&state.mail, &state.gmail_store, gmail_client) {
        // Mirror mail::gmail_authorization_details using only authorization metadata.
        let addresses = sqlx::query_scalar::<_, String>(
            "SELECT a.email
             FROM facai.gmail_list_accounts() a
             CROSS JOIN LATERAL facai.gmail_account_authorization_info($1, a.account_id) g
             JOIN facai.gmail_oauth_credentials c
               ON c.workspace_id = g.workspace_id AND c.account_id = a.account_id
              AND c.auth_generation = g.auth_generation AND c.oauth_client_id = $1
             WHERE g.workspace_id = $2 AND a.auth_status = 'active' AND c.auth_state = 'active'
               AND lower(c.verified_email) = lower(a.email)",
        )
        .bind(client)
        .bind(workspace)
        .fetch_all(store.pool())
        .await
        .map_err(|_| unavailable())?;
        for address in addresses {
            add("email", &address);
        }
    }

    let (etsy, amazon, medusa) = tokio::try_join!(
        admin.store.read::<SavedEtsySettings>(Provider::Etsy),
        admin
            .store
            .read::<SavedAmazonSpApiSettings>(Provider::AmazonSpApi),
        admin.store.read::<SavedMedusaSettings>(Provider::Medusa),
    )
    .map_err(|_| unavailable())?;
    if let Some((_, settings)) = etsy {
        if let Some(name) = etsy_shop(&settings) {
            add("etsy", name);
        } else if !settings.enabled
            && settings.selected_shop_id.is_some()
            && !settings.shops.is_empty()
        {
            disabled.insert("etsy".to_owned());
        }
    }
    if let Some((_, settings)) = amazon {
        if !settings.enabled && !settings.authorizations.is_empty() {
            disabled.insert("amazon".to_owned());
        }
        for name in amazon_sellers(&settings) {
            add("amazon", name);
        }
    }
    if let Some((_, settings)) = medusa {
        if let Some(name) = medusa_store(&settings) {
            add("site", name);
        } else if !settings.enabled
            && settings.selected_store_id.is_some()
            && !settings.stores.is_empty()
        {
            disabled.insert("site".to_owned());
        }
    }
    for code in disabled {
        accounts.entry(code).or_default();
    }

    Ok(accounts
        .into_iter()
        .map(|(code, labels)| (code, labels.into_iter().collect()))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn etsy_requires_a_current_grant_and_a_verified_selected_shop() {
        let mut cfg: SavedEtsySettings = from_value(json!({
            "keystring": "example", "shared_secret": "fixture",
            "access_token": "fixture", "refresh_token": "fixture",
            "token_expires_at": "2099-01-01T00:00:00Z", "last_health": "healthy",
            "shops": [{"shopId": "42", "shopName": "Prints"}], "selected_shop_id": "42"
        }))
        .unwrap();
        assert_eq!(etsy_shop(&cfg), Some("Prints"));
        cfg.selected_shop_id = Some("43".into());
        assert!(etsy_shop(&cfg).is_none());
        cfg.selected_shop_id = Some("42".into());
        cfg.token_expires_at = Some("2000-01-01T00:00:00Z".into());
        assert_eq!(etsy_shop(&cfg), Some("Prints"));
        cfg.refresh_token = None;
        assert!(etsy_shop(&cfg).is_none());
    }

    #[test]
    fn amazon_checks_each_grant_and_its_marketplace() {
        let mut cfg: SavedAmazonSpApiSettings = from_value(json!({
            "client_id": "example", "client_secret": "fixture", "default_authorization_id": "a",
            "authorizations": [{
                "id": "a", "name": "Shop", "region": "na", "refresh_token": "fixture",
                "selected_marketplace_id": "us", "last_health": "healthy",
                "marketplaces": [{"marketplaceId":"us","name":"US","countryCode":"US","isParticipating":true}]
            }]
        }))
        .unwrap();
        let mut other = cfg.authorizations[0].clone();
        other.name = "Other shop".into();
        other.id = "b".into();
        cfg.authorizations[0].marketplaces[0].is_participating = false;
        cfg.authorizations.push(other);
        assert_eq!(amazon_sellers(&cfg).collect::<Vec<_>>(), ["Other shop"]);
        cfg.enabled = false;
        assert!(amazon_sellers(&cfg).next().is_none());
    }
}
