//! Materialize the legacy Zernio account binding in the common directory.
//! All config changes and the corresponding projection share one transaction.
//! This is not a network discovery job: saved, validated bindings are authoritative.
use crate::integration_settings::{IntegrationAdministration, SavedZernioSettings};
use getrich_core::{
    chat::{AuthorizationState, ChannelConnection, ChatChannel, ChatProviderKind, ConnectionState},
    contracts::SocialInboxChannel,
};
use getrich_db::{
    chat::{ChatConnectionStore, UpsertChatConnection},
    integration_settings::{IntegrationSettingsError, Provider},
};
use uuid::Uuid;

async fn project(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    workspace_id: Uuid,
    saved: &SavedZernioSettings,
) -> Result<(), sqlx::Error> {
    let mut active_ids = Vec::with_capacity(saved.inbox_accounts.len());
    for account in &saved.inbox_accounts {
        let channel = match account.channel {
            SocialInboxChannel::Facebook => ChatChannel::Facebook,
            SocialInboxChannel::Instagram => ChatChannel::Instagram,
            SocialInboxChannel::Whatsapp => ChatChannel::Whatsapp,
        };
        active_ids.push(account.id.clone());
        let configured = !saved.api_key.trim().is_empty();
        let enabled = configured && saved.effective_channel_enabled(account.channel);
        ChatConnectionStore::upsert_within_tx(
            tx,
            &UpsertChatConnection {
                workspace_id,
                account_subject: None,
                channel,
                provider: ChatProviderKind::Zernio,
                provider_integration_ref: "zernio",
                provider_account_id: &account.id,
                native_account_ref: None,
                display_name: &account.label,
                avatar_url: None,
                enabled,
                authorization_state: if configured {
                    AuthorizationState::Authorized
                } else {
                    AuthorizationState::Unconfigured
                },
                connection_state: if enabled {
                    ConnectionState::Connected
                } else {
                    ConnectionState::Disabled
                },
            },
        )
        .await?;
    }
    ChatConnectionStore::disable_missing_within_tx(tx, workspace_id, "zernio", &active_ids).await?;
    Ok(())
}

/// Existing callers retain their Zernio authorization writer fence; SQL CAS and
/// projection update commit atomically, including configuration disable/retirement.
pub async fn persist_zernio_configuration(
    admin: &IntegrationAdministration,
    expected: Option<Uuid>,
    saved: &SavedZernioSettings,
) -> Result<Option<Uuid>, IntegrationSettingsError> {
    // Rebinding a channel under the same settings can recover its files.
    // A replacement key may refer to an entirely different provider workspace.
    // The revision CAS below prevents a stale comparison from committing.
    let same_workspace = admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await?
        .is_some_and(|(rev, old)| Some(rev) == expected && old.api_key == saved.api_key);
    let store = ChatConnectionStore::new(admin.store.pool().clone());
    let workspace_id = store
        .studio_workspace_id()
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?
        .ok_or(IntegrationSettingsError::Unavailable)?;
    let mut tx = admin
        .store
        .pool()
        .begin()
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
    let revision = admin
        .store
        .write_within_tx(&mut tx, Provider::Zernio, expected, saved)
        .await?;
    if revision.is_none() {
        return Ok(None);
    }
    if !same_workspace {
        sqlx::query("UPDATE facai.chat_connections SET media_scope=gen_random_uuid(),
            auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid(),updated_at=now()
            WHERE workspace_id=$1 AND provider='zernio' AND provider_integration_ref='zernio'")
            .bind(workspace_id).execute(&mut *tx).await.map_err(|_|IntegrationSettingsError::Unavailable)?;
    }
    project(&mut tx, workspace_id, saved)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
    tx.commit()
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
    Ok(revision)
}

/// Upgrade v0.1.71/v0.1.72 installations with only saved legacy bindings. Run
/// once before traffic; retry a local storage failure without preventing other
/// providers from starting. Reconciliation never fetches the remote API.
pub async fn reconcile_saved_zernio(
    admin: &IntegrationAdministration,
) -> Result<(), IntegrationSettingsError> {
    let _guard = admin.zernio_write.lock().await;
    let Some((revision, saved)) = admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await?
    else {
        return Ok(());
    };
    let store = ChatConnectionStore::new(admin.store.pool().clone());
    let workspace_id = store
        .studio_workspace_id()
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?
        .ok_or(IntegrationSettingsError::Unavailable)?;
    let mut tx = admin
        .store
        .pool()
        .begin()
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
    let current = sqlx::query_scalar::<_, Uuid>(
        "SELECT revision FROM facai.integration_settings WHERE provider='zernio' AND revision=$1 FOR SHARE")
        .bind(revision).fetch_optional(&mut *tx).await.map_err(|_| IntegrationSettingsError::Unavailable)?;
    if current.is_none() {
        return Err(IntegrationSettingsError::Unavailable);
    }
    project(&mut tx, workspace_id, &saved)
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
    tx.commit()
        .await
        .map_err(|_| IntegrationSettingsError::Unavailable)?;
    Ok(())
}

pub async fn initialize_zernio_projection(
    state: &std::sync::Arc<crate::state::AppState>,
    mut stopping: tokio::sync::watch::Receiver<bool>,
) {
    let Some(admin) = state.integrations.as_ref() else {
        return;
    };
    if matches!(
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            reconcile_saved_zernio(admin)
        )
        .await,
        Ok(Ok(()))
    ) {
        return;
    }
    tracing::warn!("Zernio connection directory initialization unavailable; retrying");
    let state = state.clone();
    tokio::spawn(async move {
        loop {
            if *stopping.borrow() {
                break;
            }
            tokio::select! {
                changed=stopping.changed()=> { if changed.is_err() || *stopping.borrow() { break; } }
                _=tokio::time::sleep(std::time::Duration::from_secs(60))=>{
                    let Some(admin)=state.integrations.as_ref() else { break; };
                    if reconcile_saved_zernio(admin).await.is_ok() { break; }
                }
            }
        }
    });
}

/// Read the current Zernio settings without writer lock or remote request. If
/// settings cannot be read, keep existing directory rows explicitly unavailable;
/// never interpret a failed decrypt as unbound and retire connections.
pub async fn read_zernio_directory(
    admin: &IntegrationAdministration,
    rows: &mut Vec<ChannelConnection>,
) -> bool {
    match admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await
    {
        Ok(saved) => project_zernio_directory(rows, saved.as_ref()),
        Err(_) => {
            for row in rows
                .iter_mut()
                .filter(|row| row.provider == ChatProviderKind::Zernio)
            {
                mark_directory_unavailable(row);
            }
            false
        }
    }
}

fn mark_directory_unavailable(row: &mut ChannelConnection) {
    row.authorization_state = AuthorizationState::Unavailable;
    row.connection_state = ConnectionState::Disconnected;
}

/// A config read proves selected bindings, but a projection missing from an upgraded or
/// temporarily failed directory must not be treated as an intentional empty list.
fn project_zernio_directory(
    rows: &mut Vec<ChannelConnection>,
    saved: Option<&(Uuid, SavedZernioSettings)>,
) -> bool {
    let Some((revision, config)) = saved else {
        rows.retain(|row| row.provider != ChatProviderKind::Zernio);
        return true;
    };
    let mut coherent = true;
    rows.retain(|row| {
        row.provider != ChatProviderKind::Zernio
            || config
                .inbox_accounts
                .iter()
                .any(|account| account.id == row.provider_account_id)
    });
    for account in &config.inbox_accounts {
        let channel = match account.channel {
            SocialInboxChannel::Facebook => ChatChannel::Facebook,
            SocialInboxChannel::Instagram => ChatChannel::Instagram,
            SocialInboxChannel::Whatsapp => ChatChannel::Whatsapp,
        };
        let Some(row) = rows.iter_mut().find(|row| {
            row.provider == ChatProviderKind::Zernio && row.provider_account_id == account.id
        }) else {
            coherent = false;
            continue;
        };
        let expected_enabled =
            !config.api_key.trim().is_empty() && config.effective_channel_enabled(account.channel);
        if row.channel != channel
            || row.enabled != expected_enabled
            || row.display_name != account.label
        {
            mark_directory_unavailable(row);
            coherent = false;
        }
        row.configuration_revision = *revision;
    }
    coherent
}
