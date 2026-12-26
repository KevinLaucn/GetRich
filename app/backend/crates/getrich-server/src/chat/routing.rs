use super::website::WebsiteNativeChatAdapter;
use crate::integration_settings::{
    SavedMetaFacebookSettings, SavedMetaInstagramSettings, SavedZernioSettings,
};
use crate::state::AppState;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError, ChatProviderAdapter,
    ChatProviderKind, ConnectionState, ProviderAuthContext,
};
use getrich_core::contracts::SocialInboxChannel;
use getrich_db::integration_settings::Provider;
use getrich_integrations::meta::{MetaFacebookChatAdapter, MetaInstagramChatAdapter};
use getrich_integrations::zernio::ZernioChatAdapter;
use std::sync::Arc;
use uuid::Uuid;

/// 根据连接配置与 `connection_id` 路由到对应的 `ChatProviderAdapter` 与凭据上下文。
///
/// 核心原则：同一渠道（如 Facebook / Instagram）可通过官方 Meta API 或第三方 Zernio 接入，
/// 路由严格依据绑定连接的 `provider` 与 `provider_integration_ref`，不得按渠道名称写死服务商。
pub async fn resolve_adapter_and_auth(
    state: &AppState,
    connection: &ChannelConnection,
) -> Result<
    (
        Arc<dyn ChatProviderAdapter>,
        ProviderAuthContext,
        Option<Uuid>,
    ),
    ChatCoreError,
> {
    if !connection.enabled {
        return Err(ChatCoreError::ConnectionDisabled);
    }
    if connection.authorization_state != AuthorizationState::Authorized {
        return Err(ChatCoreError::Unauthorized);
    }
    if connection.connection_state != ConnectionState::Connected {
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
                ChatChannel::Website => return Err(ChatCoreError::InvalidTarget),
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
            let adapter = Arc::new(ZernioChatAdapter::new(
                state.http_client.clone(),
                admin.zernio_origin_override.clone(),
            ));
            Ok((
                adapter,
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
            let adapter = Arc::new(MetaFacebookChatAdapter::new(None)?);
            Ok((
                adapter,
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
            if saved.ig_user_id.as_deref() != Some(connection.provider_account_id.as_str())
                || connection.native_account_ref.as_deref() != saved.ig_user_id.as_deref()
            {
                return Err(ChatCoreError::InvalidTarget);
            }
            if saved
                .access_token_expires_at_ms
                .is_some_and(|expires| expires <= chrono::Utc::now().timestamp_millis())
            {
                return Err(ChatCoreError::Unauthorized);
            }
            let token = saved
                .access_token
                .filter(|t| !t.trim().is_empty())
                .ok_or(ChatCoreError::Unauthorized)?;
            let adapter = Arc::new(MetaInstagramChatAdapter::new(None)?);
            Ok((
                adapter,
                ProviderAuthContext {
                    access_token: token,
                    secondary_secret: saved.app_secret,
                },
                Some(revision),
            ))
        }
        (ChatProviderKind::NativeWebsite, ChatChannel::Website)
            if connection.provider_integration_ref == "native_website"
                && connection.provider_account_id == "default" =>
        {
            let adapter = Arc::new(WebsiteNativeChatAdapter::new(admin.store.pool().clone()));
            Ok((
                adapter,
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
