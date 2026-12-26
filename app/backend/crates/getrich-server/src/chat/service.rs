use super::routing::resolve_adapter_and_auth;
use crate::integration_settings::{SavedMetaInstagramSettings, SavedZernioSettings};
use crate::state::AppState;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError, ChatProviderKind,
    ConnectionState, ConversationPage, MessagePage, SendMessageCommand, SendMessageReceipt,
};
use getrich_core::contracts::SocialInboxChannel;
use getrich_db::chat::{
    ChatConnectionStore, ChatSendClaim, ChatSendIntent, ChatSendIntentStore, UpsertChatConnection,
};
use getrich_db::integration_settings::Provider;
use getrich_infra::CachePolicyId;
use sha2::{Digest, Sha256};
use std::time::Duration;
use uuid::Uuid;

/// 公共 Chat Core 业务编排服务。
///
/// 负责：
/// 1. 查询与同步统一 `ChannelConnection`（含存量 Zernio 配置自动映射到公共连接表）。
/// 2. 基于 `workspace_id + connection_id + auth_generation + revision` 隔离缓存，
///    防止密钥轮换或切换账号后旧授权响应污染新账号数据。
/// 3. 路由具体 `connection_id` 执行会话分页、历史拉取与幂等发送（绝不自动切换 Provider 重发）。
pub struct ChatCoreService<'a> {
    state: &'a AppState,
}

impl<'a> ChatCoreService<'a> {
    pub fn new(state: &'a AppState) -> Self {
        Self { state }
    }

    fn connection_store(&self) -> Result<ChatConnectionStore, ChatCoreError> {
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        Ok(ChatConnectionStore::new(admin.store.pool().clone()))
    }

    /// 构造包含授权代次与配置版本的隔离缓存键，确保跨工作区、跨连接及换钥零串线。
    fn scoped_cache_key(&self, connection: &ChannelConnection, kind: &str, extra: &str) -> String {
        let digest = hex::encode(Sha256::digest(
            format!(
                "{}:{}:{}:{}:{kind}:{extra}",
                connection.workspace_id,
                connection.connection_id,
                connection.auth_generation,
                connection.configuration_revision
            )
            .as_bytes(),
        ));
        format!("chat:{kind}:{}", &digest[..32])
    }

    /// 精确失效指定连接的会话列表与消息缓存。
    pub async fn invalidate_connection_cache(&self, workspace_id: Uuid, connection_id: Uuid) {
        if !self.state.infra.client.mode().cache_enabled() {
            return;
        }
        let scope = format!("{workspace_id}:{connection_id}");
        let ws_scope = workspace_id.to_string();
        let _ = tokio::join!(
            self.state.infra.cache.bump_epoch("chat_inbox", &scope),
            self.state.infra.cache.bump_epoch("chat_messages", &scope),
            self.state
                .infra
                .cache
                .bump_epoch("chat_connections", &ws_scope),
        );
    }

    /// Legacy sends mutate the same provider account; invalidate its unified view
    /// without creating a projection on the old endpoint's hot path.
    pub async fn invalidate_zernio_account_cache(&self, account_id: &str) {
        let Ok(store) = self.connection_store() else {
            return;
        };
        let Ok(Some(workspace)) = store.studio_workspace_id().await else {
            return;
        };
        let Ok(rows) = store.list_by_workspace(workspace).await else {
            return;
        };
        for row in rows.into_iter().filter(|row| {
            row.provider == ChatProviderKind::Zernio && row.provider_account_id == account_id
        }) {
            self.invalidate_connection_cache(workspace, row.connection_id)
                .await;
        }
    }

    /// 列出当前工作区全部连接；若存在存量 Zernio 绑定但尚未落入 `chat_connections`，自动幂等同步。
    pub async fn list_connections(&self) -> Result<Vec<ChannelConnection>, ChatCoreError> {
        let store = self.connection_store()?;
        let workspace_id = store
            .studio_workspace_id()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            .ok_or(ChatCoreError::UpstreamUnavailable)?;

        // Serialize legacy binding projection with configuration updates. Stored Zernio
        // settings remain authoritative; a stale projection never authorizes a request.
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let _guard = admin.zernio_write.lock().await;
        let saved = admin
            .store
            .read::<SavedZernioSettings>(Provider::Zernio)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        let mut rows = store
            .list_by_workspace(workspace_id)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        let mut active_ids = Vec::new();
        if let Some((_, zernio)) = &saved {
            for account in &zernio.inbox_accounts {
                let channel = match account.channel {
                    SocialInboxChannel::Facebook => ChatChannel::Facebook,
                    SocialInboxChannel::Instagram => ChatChannel::Instagram,
                    SocialInboxChannel::Whatsapp => ChatChannel::Whatsapp,
                };
                active_ids.push(account.id.clone());
                let configured = !zernio.api_key.trim().is_empty();
                let enabled = configured && zernio.effective_channel_enabled(account.channel);
                let authorization_state = if configured {
                    AuthorizationState::Authorized
                } else {
                    AuthorizationState::Unconfigured
                };
                let connection_state = if enabled {
                    ConnectionState::Connected
                } else {
                    ConnectionState::Disabled
                };
                let existing = rows.iter().position(|row| {
                    row.provider_integration_ref == "zernio"
                        && row.provider_account_id == account.id
                });
                if existing.is_some_and(|index| {
                    let row = &rows[index];
                    row.provider == ChatProviderKind::Zernio
                        && row.channel == channel
                        && row.enabled == enabled
                        && row.authorization_state == authorization_state
                        && row.connection_state == connection_state
                        && row.display_name == account.label
                }) {
                    continue;
                }
                let row = store
                    .upsert(&UpsertChatConnection {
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
                        authorization_state,
                        connection_state,
                    })
                    .await
                    .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
                if let Some(index) = existing {
                    rows[index] = row;
                } else {
                    rows.push(row);
                }
            }
        }
        if rows.iter().any(|row| {
            row.provider_integration_ref == "zernio"
                && !active_ids.contains(&row.provider_account_id)
                && (row.enabled
                    || row.connection_state != ConnectionState::Disconnected
                    || row.authorization_state != AuthorizationState::Unavailable)
        }) {
            store
                .disable_missing_for_integration(workspace_id, "zernio", &active_ids)
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        }
        // Removed bindings are retained in the database for stable historical references,
        // but must not reappear as available account options in the workspace.
        rows.retain(|row| {
            row.provider != ChatProviderKind::Zernio
                || active_ids.contains(&row.provider_account_id)
        });
        if let Some((revision, _)) = saved {
            for row in rows
                .iter_mut()
                .filter(|r| r.provider == ChatProviderKind::Zernio)
            {
                row.configuration_revision = revision;
            }
        }
        drop(_guard);
        // Health reflects an expired token immediately, even between maintenance ticks.
        if rows.iter().any(|row| {
            row.provider == ChatProviderKind::Meta && row.channel == ChatChannel::Instagram
        }) && let Some((_, config)) = admin
            .store
            .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            && config.enabled
            && config
                .access_token_expires_at_ms
                .is_some_and(|expires| expires <= chrono::Utc::now().timestamp_millis())
        {
            for row in rows.iter_mut().filter(|row| {
                row.provider == ChatProviderKind::Meta
                    && row.channel == ChatChannel::Instagram
                    && row.enabled
                    && config.ig_user_id.as_deref() == Some(row.provider_account_id.as_str())
            }) {
                row.authorization_state = AuthorizationState::Expired;
                row.connection_state = ConnectionState::Disconnected;
            }
        }
        Ok(rows)
    }

    /// Only an authenticated admin may create or enable the built-in website connection.
    pub async fn set_native_website_enabled(
        &self,
        enabled: bool,
    ) -> Result<ChannelConnection, ChatCoreError> {
        let store = self.connection_store()?;
        let workspace_id = store
            .studio_workspace_id()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let connection = store
            .upsert(&UpsertChatConnection {
                workspace_id,
                account_subject: None,
                channel: ChatChannel::Website,
                provider: ChatProviderKind::NativeWebsite,
                provider_integration_ref: "native_website",
                provider_account_id: "default",
                native_account_ref: Some("default"),
                display_name: "独立站实时聊天",
                avatar_url: None,
                enabled,
                authorization_state: AuthorizationState::Authorized,
                connection_state: if enabled {
                    ConnectionState::Connected
                } else {
                    ConnectionState::Disabled
                },
            })
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        self.invalidate_connection_cache(workspace_id, connection.connection_id)
            .await;
        Ok(connection)
    }

    pub async fn mark_native_website_read(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        external_thread_key: &str,
        seen_message_id: Uuid,
    ) -> Result<u64, ChatCoreError> {
        let connection = self.get_connection(connection_id).await?;
        if connection.provider != ChatProviderKind::NativeWebsite
            || connection.channel != ChatChannel::Website
        {
            return Err(ChatCoreError::CapabilityUnsupported("internal_mark_read"));
        }
        let (_, _, provider_revision) = resolve_adapter_and_auth(self.state, &connection).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let conversation_id =
            Uuid::parse_str(external_thread_key).map_err(|_| ChatCoreError::InvalidTarget)?;
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let unread = getrich_db::chat::ChatMessageStore::new(admin.store.pool().clone())
            .mark_website_read(
                connection.workspace_id,
                connection_id,
                conversation_id,
                connection.auth_generation,
                seen_message_id,
            )
            .await
            .map_err(|err| {
                if matches!(err, sqlx::Error::RowNotFound) {
                    ChatCoreError::InvalidTarget
                } else {
                    ChatCoreError::UpstreamUnavailable
                }
            })?;
        self.invalidate_connection_cache(connection.workspace_id, connection_id)
            .await;
        Ok(unread)
    }

    // All remote list/message results (including cache hits) are fenced against the
    // authoritative integration revision AND actual connection revision.
    async fn read_fence(
        &self,
        connection: &ChannelConnection,
        provider_revision: Option<Uuid>,
    ) -> Result<(), ChatCoreError> {
        let current = self.get_connection(connection.connection_id).await?;
        if current.configuration_revision != connection.configuration_revision
            || current.auth_generation != connection.auth_generation
        {
            return Err(ChatCoreError::Conflict("integration_changed"));
        }
        let (_, _, revision) = resolve_adapter_and_auth(self.state, &current).await?;
        if revision != provider_revision {
            return Err(ChatCoreError::Conflict("integration_changed"));
        }
        Ok(())
    }

    fn validate_expected(
        connection: &ChannelConnection,
        provider_revision: Option<Uuid>,
        expected: (Uuid, Uuid),
    ) -> Result<(), ChatCoreError> {
        let visible_revision = if connection.provider == ChatProviderKind::Zernio {
            provider_revision.ok_or(ChatCoreError::Unauthorized)?
        } else {
            connection.configuration_revision
        };
        if connection.auth_generation != expected.0 || visible_revision != expected.1 {
            return Err(ChatCoreError::Conflict("integration_changed"));
        }
        Ok(())
    }

    fn cursor_scope(
        &self,
        connection: &ChannelConnection,
        revision: Option<Uuid>,
        context: &str,
    ) -> String {
        self.scoped_cache_key(connection, "cursor", &format!("{revision:?}:{context}"))
    }

    fn unwrap_cursor<'b>(
        scope: &str,
        cursor: Option<&'b str>,
    ) -> Result<Option<&'b str>, ChatCoreError> {
        cursor
            .map(|token| {
                if token.len() > 8192 {
                    return Err(ChatCoreError::Conflict("invalid_request"));
                }
                token
                    .strip_prefix(scope)
                    .and_then(|rest| rest.strip_prefix(':'))
                    .filter(|rest| !rest.is_empty())
                    .ok_or(ChatCoreError::Conflict("integration_changed"))
            })
            .transpose()
    }

    fn wrap_cursor(scope: &str, cursor: Option<String>) -> Option<String> {
        cursor.map(|token| format!("{scope}:{token}"))
    }

    pub async fn get_connection(
        &self,
        connection_id: Uuid,
    ) -> Result<ChannelConnection, ChatCoreError> {
        let store = self.connection_store()?;
        let workspace_id = store
            .studio_workspace_id()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        store
            .get_by_id(workspace_id, connection_id)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            .ok_or(ChatCoreError::InvalidTarget)
    }

    pub async fn list_conversations(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ConversationPage, ChatCoreError> {
        let connection = self.get_connection(connection_id).await?;
        let (adapter, auth, provider_revision) =
            resolve_adapter_and_auth(self.state, &connection).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let cursor_scope = self.cursor_scope(
            &connection,
            provider_revision,
            &format!("inbox:{archived}:{limit}"),
        );
        let cursor = Self::unwrap_cursor(&cursor_scope, cursor)?;
        let mut page = if cursor.is_none()
            && connection.provider != ChatProviderKind::NativeWebsite
            && self.state.infra.client.mode().cache_enabled()
        {
            let scope = format!("{}:{}", connection.workspace_id, connection.connection_id);
            let variant = format!("{provider_revision:?}:{archived}:{limit}");
            let cache_key = self.scoped_cache_key(&connection, "inbox", &variant);
            self.state
                .infra
                .cache
                .get_or_load(
                    CachePolicyId::ChatInboxFirstPage,
                    &scope,
                    &cache_key,
                    &variant,
                    || adapter.list_conversations(&auth, &connection, archived, cursor, limit),
                )
                .await?
        } else {
            adapter
                .list_conversations(&auth, &connection, archived, cursor, limit)
                .await?
        };
        self.read_fence(&connection, provider_revision).await?;
        page.next_cursor = Self::wrap_cursor(&cursor_scope, page.next_cursor);
        Ok(page)
    }

    pub async fn list_messages(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        external_thread_key: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<MessagePage, ChatCoreError> {
        let connection = self.get_connection(connection_id).await?;
        let (adapter, auth, provider_revision) =
            resolve_adapter_and_auth(self.state, &connection).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let scope = self.cursor_scope(
            &connection,
            provider_revision,
            &format!("messages:{external_thread_key}:{limit}"),
        );
        let cursor = Self::unwrap_cursor(&scope, cursor)?;
        let mut page = adapter
            .list_messages(&auth, &connection, external_thread_key, cursor, limit)
            .await?;
        self.read_fence(&connection, provider_revision).await?;
        page.next_cursor = Self::wrap_cursor(&scope, page.next_cursor);
        Ok(page)
    }

    /// Read-only exact-content reconciliation for a single current Meta binding.
    /// No message text is persisted; only the trimmed content digest is used.
    pub async fn inspect_send_intent(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        external_thread_key: &str,
        text: &str,
        request_id: Option<Uuid>,
    ) -> Result<
        (
            Option<getrich_db::chat::UnresolvedChatSendIntent>,
            Option<(String, Option<String>)>,
        ),
        ChatCoreError,
    > {
        let connection = self.get_connection(connection_id).await?;
        if connection.provider != ChatProviderKind::Meta {
            return Err(ChatCoreError::CapabilityUnsupported(
                "manual_send_reconciliation",
            ));
        }
        let (_, _, provider_revision) = resolve_adapter_and_auth(self.state, &connection).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let store = ChatSendIntentStore::new(admin.store.pool().clone());
        let digest = hex::encode(Sha256::digest(text.as_bytes()));
        let unresolved = store
            .find_unresolved(
                connection.workspace_id,
                connection_id,
                external_thread_key,
                &digest,
            )
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        let exact = if let Some(request_id) = request_id {
            store
                .find_intent_status(
                    connection.workspace_id,
                    connection_id,
                    external_thread_key,
                    request_id,
                    &digest,
                )
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?
        } else {
            None
        };
        self.read_fence(&connection, provider_revision).await?;
        Ok((unresolved, exact))
    }

    /// Record ONLY an explicit operator decision; never send or fabricate provider receipt.
    pub async fn resolve_send_intent(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        external_thread_key: &str,
        text: &str,
        request_id: Uuid,
        resolution: &str,
    ) -> Result<(), ChatCoreError> {
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        // This is the same send fence. A live provider POST cannot race manual release.
        let _guard = admin.meta_write.lock().await;
        let connection = self.get_connection(connection_id).await?;
        if connection.provider != ChatProviderKind::Meta {
            return Err(ChatCoreError::CapabilityUnsupported(
                "manual_send_reconciliation",
            ));
        }
        let (_, _, provider_revision) = resolve_adapter_and_auth(self.state, &connection).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let digest = hex::encode(Sha256::digest(text.as_bytes()));
        let resolved = ChatSendIntentStore::new(admin.store.pool().clone())
            .resolve_unconfirmed(
                connection.workspace_id,
                connection_id,
                external_thread_key,
                request_id,
                &digest,
                resolution,
            )
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        if !resolved {
            return Err(ChatCoreError::Conflict(
                "chat_intent_resolution_unavailable",
            ));
        }
        self.invalidate_connection_cache(connection.workspace_id, connection_id)
            .await;
        Ok(())
    }

    pub async fn send_message(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        external_thread_key: &str,
        text: &str,
        idempotency_key: &str,
    ) -> Result<SendMessageReceipt, ChatCoreError> {
        let initial = self.get_connection(connection_id).await?;
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        // Both old and new Zernio endpoints serialize sends with configuration changes.
        // Meta uses the same existing integration-write fence.
        let _guard = match initial.provider {
            ChatProviderKind::Zernio => Some(admin.zernio_write.lock().await),
            ChatProviderKind::Meta => Some(admin.meta_write.lock().await),
            ChatProviderKind::NativeWebsite => None,
        };
        let connection = self.get_connection(connection_id).await?;
        if connection.auth_generation != initial.auth_generation
            || connection.configuration_revision != initial.configuration_revision
        {
            return Err(ChatCoreError::Conflict("integration_changed"));
        }
        let (adapter, auth, provider_revision) =
            resolve_adapter_and_auth(self.state, &connection).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        if !adapter.capabilities_for(connection.channel).text_reply {
            return Err(ChatCoreError::CapabilityUnsupported("text_reply"));
        }
        let request_id = Uuid::parse_str(idempotency_key)
            .ok()
            .filter(|id| id.get_version_num() == 4)
            .ok_or(ChatCoreError::Conflict("invalid_request"))?;
        let cmd = SendMessageCommand {
            connection_id,
            external_thread_key: external_thread_key.to_owned(),
            text: text.to_owned(),
            idempotency_key: request_id.to_string(),
        };
        let digest = hex::encode(Sha256::digest(text.as_bytes()));
        let intent = ChatSendIntent {
            workspace_id: connection.workspace_id,
            connection_id,
            auth_generation: connection.auth_generation,
            external_thread_key,
            request_id,
            content_digest: &digest,
        };
        let store = ChatSendIntentStore::new(admin.store.pool().clone());
        if connection.provider == ChatProviderKind::Meta {
            match store
                .claim(&intent)
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            {
                ChatSendClaim::Claimed => {}
                ChatSendClaim::Accepted(receipt) => {
                    self.invalidate_connection_cache(
                        connection.workspace_id,
                        connection.connection_id,
                    )
                    .await;
                    return Ok(receipt);
                }
                ChatSendClaim::Uncertain => return Err(ChatCoreError::UncertainDelivery),
                ChatSendClaim::Conflict => {
                    return Err(ChatCoreError::Conflict("inbox_reply_conflict"));
                }
                ChatSendClaim::Refused => {
                    return Err(ChatCoreError::TerminalRefused);
                }
            }
        }
        let result = tokio::time::timeout(
            Duration::from_secs(20),
            adapter.send_message(&auth, &connection, &cmd),
        )
        .await
        .map_err(|_| ChatCoreError::UncertainDelivery)
        .and_then(|inner| inner);
        if connection.provider == ChatProviderKind::Meta
            && !matches!(
                store
                    .finish(
                        &intent,
                        result.as_ref().ok(),
                        result
                            .as_ref()
                            .err()
                            .is_some_and(ChatCoreError::is_definitely_not_sent)
                    )
                    .await,
                Ok(true)
            )
        {
            // Provider might already have accepted this message. The durable claim remains;
            // do not report failure or permit a second remote POST.
            return Err(ChatCoreError::UncertainDelivery);
        }
        // An uncertain reply can have reached the provider; refresh the affected list
        // without retrying or reporting a definite failure.
        if !matches!(&result, Err(error) if error.is_definitely_not_sent()) {
            self.invalidate_connection_cache(connection.workspace_id, connection.connection_id)
                .await;
        }
        result
    }
}

const TOKEN_RENEW_AHEAD_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const TOKEN_MAINTENANCE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(15 * 60);

#[derive(PartialEq, Eq, Debug)]
enum TokenMaintenance {
    Current,
    Refresh,
    Expired,
}

fn token_maintenance(expires: i64, now: i64) -> TokenMaintenance {
    if expires <= now {
        TokenMaintenance::Expired
    } else if expires.saturating_sub(now) <= TOKEN_RENEW_AHEAD_MS {
        TokenMaintenance::Refresh
    } else {
        TokenMaintenance::Current
    }
}

/// The existing application supervisor drives token renewal independent of chat traffic.
/// Upstream HTTPS runs outside the integration write mutex; only the final revision-checked
/// persistence is serialized with OAuth/settings/send. A transient refresh failure never
/// prevents use of a still-valid access token by normal reads or replies.
pub fn start_meta_instagram_token_maintenance(
    state: &std::sync::Arc<AppState>,
    mut stopping: tokio::sync::watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    state.integrations.as_ref()?;
    let state = state.clone();
    Some(tokio::spawn(async move {
        let mut ticker = tokio::time::interval(TOKEN_MAINTENANCE_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut retry: Option<(Uuid, tokio::time::Instant, u32)> = None;
        loop {
            if *stopping.borrow() {
                break;
            }
            tokio::select! {
                changed = stopping.changed() => { if changed.is_err() || *stopping.borrow() { break; } continue; }
                _ = ticker.tick() => {}
            }
            let Some(admin) = state.integrations.as_ref() else {
                break;
            };
            let Ok(Some((revision, saved))) = admin
                .store
                .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
                .await
            else {
                continue;
            };
            if !saved.enabled {
                retry = None;
                continue;
            }
            let (Some(expires), Some(account), Some(token)) = (
                saved.access_token_expires_at_ms,
                saved.ig_user_id.as_deref(),
                saved.access_token.as_deref(),
            ) else {
                continue;
            };
            if token.trim().is_empty() {
                continue;
            }
            let now = chrono::Utc::now().timestamp_millis();
            match token_maintenance(expires, now) {
                TokenMaintenance::Current => {
                    retry = None;
                    continue;
                }
                TokenMaintenance::Expired => {
                    let _guard = admin.meta_write.lock().await;
                    // Recheck revision + expiry after obtaining the lifecycle fence.
                    if let Ok(Some((current_revision, current))) = admin
                        .store
                        .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
                        .await
                        && current_revision == revision
                        && current.enabled
                        && current
                            .access_token_expires_at_ms
                            .is_some_and(|expiry| expiry <= chrono::Utc::now().timestamp_millis())
                    {
                        let store = ChatConnectionStore::new(admin.store.pool().clone());
                        if let Ok(Some(workspace)) = store.studio_workspace_id().await
                            && store
                                .expire_instagram_binding(workspace, account)
                                .await
                                .is_err()
                        {
                            tracing::warn!("Instagram expired binding health update failed");
                        }
                    }
                    retry = None;
                    continue;
                }
                TokenMaintenance::Refresh => {}
            }
            let attempts = match retry {
                Some((prior, due, attempts)) if prior == revision => {
                    if tokio::time::Instant::now() < due {
                        continue;
                    }
                    attempts
                }
                _ => 0,
            };
            let result = async {
                let client = getrich_integrations::meta::client::build_meta_http_client()?;
                let renewed =
                    getrich_integrations::meta::instagram::refresh_instagram_access_token(
                        &client, token,
                    )
                    .await?;
                let seconds = renewed
                    .expires_in
                    .filter(|seconds| *seconds > 24 * 60 * 60)
                    .ok_or(ChatCoreError::UpstreamUnavailable)?;
                if renewed.access_token.trim().is_empty() {
                    return Err(ChatCoreError::UpstreamUnavailable);
                }
                let mut next = saved.clone();
                next.access_token = Some(renewed.access_token);
                next.access_token_expires_at_ms = Some(now.saturating_add(
                    i64::try_from(seconds.saturating_mul(1000)).unwrap_or(i64::MAX),
                ));
                let _guard = admin.meta_write.lock().await;
                admin
                    .store
                    .write(Provider::MetaInstagram, Some(revision), &next)
                    .await
                    .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
                Ok::<(), ChatCoreError>(())
            }
            .await;
            if result.is_ok() {
                retry = None;
            } else {
                // Retry monotonically at 15m, 30m, 1h... max 6h for this revision;
                // a newly authorized config starts independently. Never log secrets.
                let delay_seconds = (15 * 60 * (1_u64 << attempts.min(5))).min(6 * 60 * 60);
                retry = Some((
                    revision,
                    tokio::time::Instant::now() + std::time::Duration::from_secs(delay_seconds),
                    attempts.saturating_add(1),
                ));
                tracing::warn!(
                    "Instagram token renewal temporarily unavailable; current credential retained"
                );
            }
        }
    }))
}

#[cfg(test)]
mod chat_cursor_guard_tests {
    use super::*;

    #[test]
    fn maintenance_due_only_near_expiry_and_never_refreshes_expired_token() {
        assert_eq!(
            TokenMaintenance::Current,
            token_maintenance(TOKEN_RENEW_AHEAD_MS + 1, 0)
        );
        assert_eq!(
            TokenMaintenance::Refresh,
            token_maintenance(TOKEN_RENEW_AHEAD_MS, 0)
        );
        assert_eq!(TokenMaintenance::Expired, token_maintenance(0, 0));
    }

    #[test]
    fn scoped_cursor_rejects_changed_provider_revision_or_thread() {
        let token = ChatCoreService::wrap_cursor(
            "chat:cursor:scope1",
            Some("opaque:provider-token".to_owned()),
        )
        .unwrap();
        assert_eq!(
            ChatCoreService::unwrap_cursor("chat:cursor:scope1", Some(&token)).unwrap(),
            Some("opaque:provider-token")
        );
        assert!(ChatCoreService::unwrap_cursor("chat:cursor:scope2", Some(&token)).is_err());
        assert!(
            ChatCoreService::unwrap_cursor("chat:cursor:scope1", Some("chat:cursor:scope1:"))
                .is_err()
        );
    }
}
