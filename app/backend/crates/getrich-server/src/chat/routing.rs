use super::website::WebsiteNativeChatAdapter;
use super::wechat::WechatChatAdapter;
use crate::integration_settings::{
    SavedMetaFacebookSettings, SavedMetaInstagramSettings, SavedZernioSettings,
};
use crate::state::AppState;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError, ChatProviderAdapter,
    ChatProviderKind, ConnectionState, ProviderAuthContext, chat_provider_policy,
};
use getrich_core::contracts::SocialInboxChannel;
use getrich_db::integration_settings::Provider;
use getrich_integrations::meta::{MetaFacebookChatAdapter, MetaInstagramChatAdapter};
use getrich_integrations::zernio::ZernioChatAdapter;
use std::sync::{Arc, OnceLock};
use uuid::Uuid;

/// Shared, retry-disabled, redirect-disabled transport for Meta. No network
/// client is recreated by an authority fence, and the pool is reused by probes.
pub(crate) fn meta_http_client() -> Result<reqwest::Client, ChatCoreError> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let built = getrich_integrations::meta::client::build_meta_http_client()?;
    let _ = CLIENT.set(built);
    CLIENT
        .get()
        .cloned()
        .ok_or(ChatCoreError::UpstreamUnavailable)
}

/// Connection mutation and sending must share the actual authorization resource
/// lock. Native writes fence with a DB transaction instead. This registry is
/// explicit; a send strategy alone does not choose credentials or a mutex.
pub async fn lock_connection_writer<'a>(
    state: &'a AppState,
    connection: &ChannelConnection,
) -> Result<Option<tokio::sync::MutexGuard<'a, ()>>, ChatCoreError> {
    let admin = state
        .integrations
        .as_ref()
        .ok_or(ChatCoreError::UpstreamUnavailable)?;
    if chat_provider_policy(connection.provider, connection.channel)
        .is_none_or(|policy| policy.integration_ref != connection.provider_integration_ref)
    {
        return Err(ChatCoreError::CapabilityUnsupported(
            "provider_channel_pair",
        ));
    }
    Ok(match connection.provider {
        ChatProviderKind::Zernio => Some(admin.zernio_write.lock().await),
        ChatProviderKind::Meta => Some(admin.meta_write.lock().await),
        ChatProviderKind::WechatIlink => Some(crate::wechat_bot::WECHAT_WRITE.lock().await),
        ChatProviderKind::NativeWebsite => None,
    })
}

/// 根据连接配置与 `connection_id` 路由到对应的 `ChatProviderAdapter` 与凭据上下文。
///
/// 核心原则：同一渠道（如 Facebook / Instagram）可通过官方 Meta API 或第三方 Zernio 接入，
/// 路由严格依据绑定连接的 `provider` 与 `provider_integration_ref`，不得按渠道名称写死服务商。
pub async fn resolve_connection_authority(
    state: &AppState,
    connection: &ChannelConnection,
) -> Result<(ProviderAuthContext, Option<Uuid>), ChatCoreError> {
    resolve_authority(state, connection, ChatAccess::Verified).await
}

#[derive(Clone, Copy)]
pub(crate) enum ChatAccess {
    Read,
    Verified,
}

impl ChatAccess {
    fn allows(
        self,
        provider: ChatProviderKind,
        channel: ChatChannel,
        state: ConnectionState,
    ) -> bool {
        state == ConnectionState::Connected
            || (matches!(self, Self::Read)
                && provider == ChatProviderKind::Meta
                && channel == ChatChannel::Instagram
                && state == ConnectionState::PendingVerification)
    }
}

pub(super) async fn resolve_authority(
    state: &AppState,
    connection: &ChannelConnection,
    access: ChatAccess,
) -> Result<(ProviderAuthContext, Option<Uuid>), ChatCoreError> {
    if chat_provider_policy(connection.provider, connection.channel)
        .is_none_or(|policy| policy.integration_ref != connection.provider_integration_ref)
    {
        return Err(ChatCoreError::CapabilityUnsupported(
            "provider_channel_pair",
        ));
    }
    if !connection.enabled {
        return Err(ChatCoreError::ConnectionDisabled);
    }
    if connection.authorization_state != AuthorizationState::Authorized {
        return Err(ChatCoreError::Unauthorized);
    }
    if !access.allows(
        connection.provider,
        connection.channel,
        connection.connection_state,
    ) {
        return Err(ChatCoreError::Conflict("chat_connection_unverified"));
    }

    let admin = state
        .integrations
        .as_ref()
        .ok_or(ChatCoreError::UpstreamUnavailable)?;

    match (connection.provider, connection.channel) {
        (ChatProviderKind::Zernio, _) if connection.provider_integration_ref == "zernio" => {
            let (revision, saved) = admin
                .store
                .read::<SavedZernioSettings>(Provider::Zernio)
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?
                .ok_or(ChatCoreError::Unauthorized)?;
            let channel = match connection.channel {
                ChatChannel::Facebook => SocialInboxChannel::Facebook,
                ChatChannel::Instagram => SocialInboxChannel::Instagram,
                ChatChannel::Whatsapp => SocialInboxChannel::Whatsapp,
                ChatChannel::Website | ChatChannel::Wechat => {
                    return Err(ChatCoreError::InvalidTarget);
                }
            };
            if !saved
                .inbox_accounts
                .iter()
                .any(|a| a.id == connection.provider_account_id && a.channel == channel)
            {
                return Err(ChatCoreError::InvalidTarget);
            }
            if !saved.effective_channel_enabled(channel) {
                return Err(ChatCoreError::ConnectionDisabled);
            }
            if saved.api_key.trim().is_empty() {
                return Err(ChatCoreError::Unauthorized);
            }
            let api_key = saved.api_key;
            Ok((
                ProviderAuthContext {
                    access_token: api_key,
                    secondary_secret: saved.webhook_secret,
                },
                Some(revision),
            ))
        }
        (ChatProviderKind::Meta, ChatChannel::Facebook)
            if connection.provider_integration_ref == "meta-facebook" =>
        {
            let (revision, saved) = admin
                .store
                .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?
                .ok_or(ChatCoreError::Unauthorized)?;
            if !saved.enabled {
                return Err(ChatCoreError::ConnectionDisabled);
            }
            let page_id = connection
                .native_account_ref
                .as_deref()
                .filter(|id| *id == connection.provider_account_id)
                .ok_or(ChatCoreError::InvalidTarget)?;
            let page_token = saved
                .page_tokens
                .get(page_id)
                .cloned()
                .filter(|t| !t.trim().is_empty())
                .ok_or(ChatCoreError::Unauthorized)?;
            Ok((
                ProviderAuthContext {
                    access_token: page_token,
                    secondary_secret: saved.app_secret,
                },
                Some(revision),
            ))
        }
        (ChatProviderKind::Meta, ChatChannel::Instagram)
            if connection.provider_integration_ref == "meta-instagram" =>
        {
            let (revision, saved) = admin
                .store
                .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?
                .ok_or(ChatCoreError::Unauthorized)?;
            if !saved.enabled {
                return Err(ChatCoreError::ConnectionDisabled);
            }
            if connection.native_account_ref.as_deref() != Some(&connection.provider_account_id) {
                return Err(ChatCoreError::InvalidTarget);
            }
            let grant = saved
                .grant(&connection.provider_account_id)
                .filter(|g| g.usable(chrono::Utc::now().timestamp_millis()))
                .ok_or(ChatCoreError::Unauthorized)?;
            Ok((
                ProviderAuthContext {
                    access_token: grant.access_token.clone(),
                    secondary_secret: saved.app_secret,
                },
                Some(revision),
            ))
        }
        (ChatProviderKind::Meta, ChatChannel::Whatsapp) => {
            super::whatsapp::authority(state, connection).await
        }
        (ChatProviderKind::WechatIlink, ChatChannel::Wechat) => {
            crate::wechat_bot::authority(state, connection).await
        }
        (ChatProviderKind::NativeWebsite, ChatChannel::Website)
            if connection.provider_integration_ref == "native_website"
                && connection.provider_account_id == "default" =>
        {
            Ok((
                ProviderAuthContext {
                    access_token: String::new(),
                    secondary_secret: None,
                },
                None,
            ))
        }
        _ => Err(ChatCoreError::CapabilityUnsupported(
            "provider_channel_pair",
        )),
    }
}

/// Explicit transport construction, only after current authority has been checked.
pub(super) async fn resolve_adapter_and_auth(
    state: &AppState,
    connection: &ChannelConnection,
    access: ChatAccess,
) -> Result<
    (
        Arc<dyn ChatProviderAdapter>,
        ProviderAuthContext,
        Option<Uuid>,
    ),
    ChatCoreError,
> {
    let (auth, revision) = resolve_authority(state, connection, access).await?;
    let admin = state
        .integrations
        .as_ref()
        .ok_or(ChatCoreError::UpstreamUnavailable)?;
    let adapter: Arc<dyn ChatProviderAdapter> = match (connection.provider, connection.channel) {
        (ChatProviderKind::Zernio, _) => Arc::new(ZernioChatAdapter::new(
            state.http_client.clone(),
            admin.zernio_origin_override.clone(),
        )),
        (ChatProviderKind::Meta, ChatChannel::Facebook) => Arc::new(
            MetaFacebookChatAdapter::with_client(meta_http_client()?, None),
        ),
        (ChatProviderKind::Meta, ChatChannel::Instagram) => Arc::new(
            MetaInstagramChatAdapter::with_client(meta_http_client()?, None),
        ),
        (ChatProviderKind::Meta, ChatChannel::Whatsapp) => {
            Arc::new(super::whatsapp::WhatsAppAdapter(admin.store.pool().clone()))
        }
        (ChatProviderKind::WechatIlink, ChatChannel::Wechat) => Arc::new(WechatChatAdapter::new(
            admin.store.pool().clone(),
            state.crypto.clone().ok_or(ChatCoreError::Unauthorized)?,
        )),
        (ChatProviderKind::NativeWebsite, ChatChannel::Website) => {
            Arc::new(WebsiteNativeChatAdapter::new(admin.store.pool().clone()))
        }
        _ => {
            return Err(ChatCoreError::CapabilityUnsupported(
                "provider_channel_pair",
            ));
        }
    };
    Ok((adapter, auth, revision))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instagram_pending_webhook_allows_only_read_access() {
        use ChatChannel::{Facebook, Instagram, Whatsapp};
        use ChatProviderKind::{Meta, Zernio};
        use ConnectionState::{Connected, Disabled, Disconnected, PendingVerification};
        assert!(ChatAccess::Read.allows(Meta, Instagram, PendingVerification));
        assert!(!ChatAccess::Verified.allows(Meta, Instagram, PendingVerification));
        assert!(ChatAccess::Verified.allows(Meta, Instagram, Connected));
        assert!(!ChatAccess::Read.allows(Meta, Instagram, Disabled));
        assert!(!ChatAccess::Read.allows(Meta, Instagram, Disconnected));
        assert!(!ChatAccess::Read.allows(Meta, Facebook, PendingVerification));
        assert!(!ChatAccess::Read.allows(Meta, Whatsapp, PendingVerification));
        assert!(!ChatAccess::Read.allows(Zernio, Instagram, PendingVerification));
    }
}
