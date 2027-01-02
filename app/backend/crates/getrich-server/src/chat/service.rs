use super::routing::{
    ChatAccess, lock_connection_writer, resolve_adapter_and_auth, resolve_authority,
    resolve_connection_authority,
};
use crate::state::AppState;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError, ChatProviderKind,
    ChatSendMode, ConnectionState, ConversationPage, MessagePage, SendMessageCommand,
    SendMessageReceipt, chat_provider_policy,
};
use getrich_core::chat::{ChatInteraction, MessageDirection, ReplyWindowState};
use getrich_db::chat::{
    ChatConnectionStore, ChatSendClaim, ChatSendIntent, ChatSendIntentStore, UpsertChatConnection,
};
use getrich_db::chat::{changes, instagram};
use getrich_infra::CachePolicyId;
use sha2::{Digest, Sha256};
use std::time::Duration;
use uuid::Uuid;

/// Sending and reconciling a reply must use the same thread and authorization snapshot.
pub struct ReplyTarget<'a> {
    pub connection_id: Uuid,
    pub expected: (Uuid, Uuid),
    pub external_thread_key: &'a str,
}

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

    /// 精确失效指定连接的实际使用的会话列表缓存。
    pub async fn invalidate_connection_cache(&self, workspace_id: Uuid, connection_id: Uuid) {
        // Emit only a hint. Both browser and desktop fetch an authenticated
        // revision snapshot. Lost or duplicated hints are harmless.
        let signal = getrich_infra::InfraSignal::ChatChanged {
            workspace_id: workspace_id.to_string(),
        };
        self.state.infra.emit_local_signal(signal.clone());
        if self.state.infra.client.mode().queue_enabled() {
            let _ = self.state.infra.events.publish(&signal).await;
        }
        if !self.state.infra.client.mode().cache_enabled() {
            return;
        }
        let scope = format!("{workspace_id}:{connection_id}");
        let _ = self
            .state
            .infra
            .cache
            .bump_epoch("chat_inbox", &scope)
            .await;
    }

    pub async fn sync_cursor(&self) -> Result<(Uuid, String), ChatCoreError> {
        let store = self.connection_store()?;
        let workspace = store
            .studio_workspace_id()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let rows = store
            .list_by_workspace(workspace)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        let mut digest = Sha256::new();
        digest.update(workspace.as_bytes());
        for row in rows {
            digest.update(row.connection_id.as_bytes());
            digest.update(row.configuration_revision.as_bytes());
            digest.update(row.auth_generation.as_bytes());
            digest.update(row.change_revision.to_be_bytes());
            digest.update([
                row.enabled as u8,
                row.authorization_state as u8,
                row.connection_state as u8,
            ]);
        }
        Ok((workspace, hex::encode(digest.finalize())))
    }

    /// A read-only directory: no provider-specific mutex, network call or projection write.
    /// Unavailable configuration/projected bindings affect only that provider.
    pub async fn list_connections(
        &self,
    ) -> Result<(Vec<ChannelConnection>, Vec<ChatProviderKind>), ChatCoreError> {
        let store = self.connection_store()?;
        let workspace = store
            .studio_workspace_id()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let mut rows = store
            .list_by_workspace(workspace)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        let mut unavailable = Vec::new();
        if !super::zernio_lifecycle::read_zernio_directory(admin, &mut rows).await {
            unavailable.push(ChatProviderKind::Zernio);
        }
        if !super::meta_lifecycle::project_meta_directory(admin, &mut rows).await {
            unavailable.push(ChatProviderKind::Meta);
        }
        super::wechat::project_directory(&mut rows);
        if admin.chat_media.is_some() {
            for c in &mut rows {
                c.capabilities.enable_media(c.channel);
            }
        }
        Ok((rows, unavailable))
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

    pub async fn mark_read(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        external_thread_key: &str,
        seen_message_id: &str,
        native_only: bool,
    ) -> Result<(Option<u64>, bool), ChatCoreError> {
        let connection = self.get_connection(connection_id).await?;
        if !native_only && connection.capabilities.mark_seen {
            let _guard = lock_connection_writer(self.state, &connection).await?;
            let (adapter, auth, rev) =
                resolve_adapter_and_auth(self.state, &connection, ChatAccess::Verified).await?;
            Self::validate_expected(&connection, rev, expected)?;
            let admin = self
                .state
                .integrations
                .as_ref()
                .ok_or(ChatCoreError::UpstreamUnavailable)?;
            let cloud = super::whatsapp::is_cloud(&connection);
            // Cloud snapshots its local cursor in the adapter immediately
            // before the HTTP call, then compares it in the write transaction.
            if !cloud {
                let page = match adapter
                    .list_messages(&auth, &connection, external_thread_key, None, 20)
                    .await
                {
                    Ok(page) => page,
                    Err(error) => {
                        drop(_guard);
                        super::meta_lifecycle::record_meta_request_error(
                            self.state,
                            &connection,
                            rev,
                            &error,
                        )
                        .await;
                        return Err(error);
                    }
                };
                let latest = if instagram::applies(&connection) {
                    instagram::latest_inbound(&page.items)
                } else {
                    page.items
                        .iter()
                        .rev()
                        .find(|m| !m.deleted && m.direction == MessageDirection::Inbound)
                        .map(|m| m.external_message_id.as_str())
                };
                if latest != Some(seen_message_id) {
                    return Err(ChatCoreError::Conflict("chat_read_cursor_changed"));
                }
            }
            self.read_fence(&connection, rev).await?;
            let sent = match adapter
                .mark_seen_through(&auth, &connection, external_thread_key, seen_message_id)
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    drop(_guard);
                    super::meta_lifecycle::record_meta_request_error(
                        self.state,
                        &connection,
                        rev,
                        &error,
                    )
                    .await;
                    return Err(error);
                }
            };
            self.read_fence(&connection, rev).await?;
            // Cloud advances the revision in its local acknowledgement transaction.
            if !cloud {
                changes::advance_revision(
                    admin.store.pool(),
                    connection.workspace_id,
                    connection_id,
                )
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
            }
            drop(_guard);
            self.invalidate_connection_cache(connection.workspace_id, connection_id)
                .await;
            return Ok((None, sent));
        }
        if !connection.capabilities.internal_mark_read {
            return Err(ChatCoreError::CapabilityUnsupported("internal_mark_read"));
        }
        let (_, provider_revision) = resolve_connection_authority(self.state, &connection).await?;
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
                Uuid::parse_str(seen_message_id).map_err(|_| ChatCoreError::InvalidTarget)?,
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
        Ok((Some(unread), true))
    }

    // All remote list/message results (including cache hits) are fenced against the
    // authoritative integration revision AND actual connection revision.
    pub(crate) async fn read_fence(
        &self,
        connection: &ChannelConnection,
        provider_revision: Option<Uuid>,
    ) -> Result<(), ChatCoreError> {
        self.authority_fence(connection, provider_revision, ChatAccess::Verified)
            .await
    }

    pub(super) async fn authority_fence(
        &self,
        connection: &ChannelConnection,
        provider_revision: Option<Uuid>,
        access: ChatAccess,
    ) -> Result<(), ChatCoreError> {
        let current = self.get_connection(connection.connection_id).await?;
        if current.configuration_revision != connection.configuration_revision
            || current.auth_generation != connection.auth_generation
        {
            return Err(ChatCoreError::Conflict("integration_changed"));
        }
        let (_, revision) = resolve_authority(self.state, &current, access).await?;
        if revision != provider_revision {
            return Err(ChatCoreError::Conflict("integration_changed"));
        }
        Ok(())
    }

    pub(crate) fn validate_expected(
        connection: &ChannelConnection,
        provider_revision: Option<Uuid>,
        expected: (Uuid, Uuid),
    ) -> Result<(), ChatCoreError> {
        let visible_revision = if chat_provider_policy(connection.provider, connection.channel)
            .is_some_and(|policy| policy.integration_revision_visible)
        {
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

    pub async fn set_star(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        thread: &str,
        starred: bool,
    ) -> Result<(), ChatCoreError> {
        let connection = self.get_connection(connection_id).await?;
        let (adapter, auth, rev) =
            resolve_adapter_and_auth(self.state, &connection, ChatAccess::Verified).await?;
        Self::validate_expected(&connection, rev, expected)?;
        // Use the same ownership check as reading a thread. Do not send a read receipt.
        if starred {
            let page = adapter
                .list_messages(&auth, &connection, thread, None, 1)
                .await?;
            if !page
                .items
                .iter()
                .any(|m| m.connection_id == connection_id && m.external_thread_key == thread)
            {
                return Err(ChatCoreError::InvalidTarget);
            }
        }
        let guard = lock_connection_writer(self.state, &connection).await?;
        self.read_fence(&connection, rev).await?;
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        changes::set_star(admin.store.pool(), &connection, thread, starred)
            .await
            .map_err(|err| match err {
                sqlx::Error::RowNotFound => ChatCoreError::Conflict("integration_changed"),
                _ => ChatCoreError::UpstreamUnavailable,
            })?;
        drop(guard);
        self.invalidate_connection_cache(connection.workspace_id, connection_id)
            .await;
        Ok(())
    }

    pub async fn list_conversations(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
        tracked_unread: &[Uuid],
    ) -> Result<(ConversationPage, std::collections::BTreeMap<String, u64>), ChatCoreError> {
        let connection = self.get_connection(connection_id).await?;
        let (adapter, auth, provider_revision) =
            resolve_adapter_and_auth(self.state, &connection, ChatAccess::Read).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let cursor_scope = self.cursor_scope(
            &connection,
            provider_revision,
            &format!("inbox:{archived}:{limit}"),
        );
        let cursor = Self::unwrap_cursor(&cursor_scope, cursor)?;
        let result = if cursor.is_none()
            && chat_provider_policy(connection.provider, connection.channel)
                .is_some_and(|policy| policy.cache_remote_inbox)
            && self.state.infra.client.mode().cache_enabled()
        {
            let scope = format!("{}:{}", connection.workspace_id, connection.connection_id);
            let variant = format!(
                "{provider_revision:?}:{archived}:{limit}:{}",
                connection.change_revision
            );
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
                .await
        } else {
            adapter
                .list_conversations(&auth, &connection, archived, cursor, limit)
                .await
        };
        let mut page = match result {
            Ok(page) => page,
            Err(error) => {
                super::meta_lifecycle::record_meta_request_error(
                    self.state,
                    &connection,
                    provider_revision,
                    &error,
                )
                .await;
                return Err(error);
            }
        };
        let counts = if (connection.capabilities.internal_mark_read
            || super::whatsapp::is_cloud(&connection))
            && !tracked_unread.is_empty()
        {
            let admin = self
                .state
                .integrations
                .as_ref()
                .ok_or(ChatCoreError::UpstreamUnavailable)?;
            getrich_db::chat::ChatConversationStore::new(admin.store.pool().clone())
                .website_unread_counts(
                    connection.workspace_id,
                    connection_id,
                    archived,
                    tracked_unread,
                )
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?
        } else {
            Default::default()
        };
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        changes::apply_stars(admin.store.pool(), &connection, &mut page.items)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        self.authority_fence(&connection, provider_revision, ChatAccess::Read)
            .await?;
        page.next_cursor = Self::wrap_cursor(&cursor_scope, page.next_cursor);
        Ok((page, counts))
    }

    /// A bounded read repair for a missed webhook. It cannot verify the
    /// subscription, acknowledge a read, notify, or open a reply window.
    pub async fn reconcile_instagram(
        &self,
        connection: &ChannelConnection,
        adapter: &getrich_integrations::meta::MetaInstagramChatAdapter,
        resume: Option<&str>,
    ) -> Result<Option<String>, ChatCoreError> {
        if !instagram::applies(connection) {
            return Err(ChatCoreError::InvalidTarget);
        }
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let crypto = self
            .state
            .crypto
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let (auth, revision) = resolve_authority(self.state, connection, ChatAccess::Read).await?;
        let since = chrono::Utc::now() - chrono::Duration::hours(24);
        let scope = self.cursor_scope(connection, revision, "instagram-repair");
        let mut resume = Self::unwrap_cursor(&scope, resume).ok().flatten();
        let mut cursor = None;
        let mut seen = std::collections::HashSet::new();
        for _ in 0..3 {
            self.authority_fence(connection, revision, ChatAccess::Read)
                .await?;
            let (messages, next) = match adapter
                .recent_messages(
                    &auth,
                    connection,
                    cursor.as_deref(),
                    since,
                    admin.chat_media.is_some(),
                )
                .await
            {
                Ok(page) => page,
                Err(error) => {
                    super::meta_lifecycle::record_meta_request_error(
                        self.state, connection, revision, &error,
                    )
                    .await;
                    return Err(error);
                }
            };
            if !messages.is_empty() {
                // Never hold the integration writer while waiting for Meta.
                let guard = admin.meta_write.lock().await;
                self.authority_fence(connection, revision, ChatAccess::Read)
                    .await?;
                let changed =
                    instagram::sync_recent(admin.store.pool(), crypto, connection, &messages)
                        .await
                        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
                drop(guard);
                if changed {
                    self.invalidate_connection_cache(
                        connection.workspace_id,
                        connection.connection_id,
                    )
                    .await;
                }
                self.register_instagram_media(connection, messages).await;
            }
            let Some(after) = next else { return Ok(None) };
            // Recheck the newest page each cycle, then continue the previous
            // bounded scan so a busy inbox cannot starve its fourth page.
            let after = resume.take().map(str::to_owned).unwrap_or(after);
            if !seen.insert(after.clone()) {
                return Err(ChatCoreError::UpstreamUnavailable);
            }
            cursor = Some(after);
        }
        Ok(Self::wrap_cursor(&scope, cursor))
    }

    /// Preserve available media outside the displayed page before Graph's
    /// detail window advances. Never split a message's attachment indices.
    async fn register_instagram_media(
        &self,
        connection: &ChannelConnection,
        mut items: Vec<getrich_core::chat::ChatMessage>,
    ) {
        if super::media::store(self.state).is_err() {
            return;
        }
        items.retain(|m| !m.deleted && m.attachments.iter().any(|a| a.source.is_some()));
        for batch in items.chunk_by_mut(|a, b| a.external_thread_key == b.external_thread_key) {
            let thread = batch[0].external_thread_key.clone();
            if super::media::history(self.state, connection, &thread, batch)
                .await
                .is_err()
            {
                tracing::warn!("Instagram media registration deferred");
            }
        }
    }

    /// Optional enrichment is independent from history. A missing profile
    /// permission must never disable inbox reads or change connection state.
    pub async fn participant_profile(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        thread: &str,
    ) -> Result<getrich_core::contracts::ExternalContactProfile, ChatCoreError> {
        let connection = self.get_connection(connection_id).await?;
        let (adapter, auth, revision) =
            resolve_adapter_and_auth(self.state, &connection, ChatAccess::Read).await?;
        Self::validate_expected(&connection, revision, expected)?;
        if !connection.capabilities.participant_profile {
            return Err(ChatCoreError::CapabilityUnsupported("participant_profile"));
        }
        let scope = format!("{}:{}", connection.workspace_id, connection_id);
        let key = self.scoped_cache_key(&connection, "profile", &format!("{revision:?}:{thread}"));
        let avatars = self.state.integrations.as_ref().and_then(|admin| {
            admin
                .chat_media
                .as_ref()
                .map(|storage| storage.avatar_cache(admin.store.pool(), &connection, revision))
        });
        let result = self
            .state
            .infra
            .cache
            .get_or_load(CachePolicyId::ContactProfile, &scope, &key, "v1", || {
                adapter.participant_profile(
                    &auth,
                    &connection,
                    thread,
                    avatars
                        .as_ref()
                        .map(|cache| cache as &dyn getrich_core::chat::provider::ChatAvatarCache),
                )
            })
            .await?;
        self.authority_fence(&connection, revision, ChatAccess::Read)
            .await?;
        Ok(result)
    }

    pub async fn list_messages(
        &self,
        connection_id: Uuid,
        expected: (Uuid, Uuid),
        external_thread_key: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<(MessagePage, Option<String>), ChatCoreError> {
        let connection = self.get_connection(connection_id).await?;
        let (adapter, auth, provider_revision) =
            resolve_adapter_and_auth(self.state, &connection, ChatAccess::Read).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let scope = self.cursor_scope(
            &connection,
            provider_revision,
            &format!("messages:{external_thread_key}:{limit}"),
        );
        let cursor = Self::unwrap_cursor(&scope, cursor)?;
        let retained = instagram::applies(&connection);
        // The Instagram adapter only knows the provider's latest 20. Older
        // cursors belong to our database and must never go to Graph.
        let remote = if retained && cursor.is_some() {
            None
        } else {
            let window = if retained { 20 } else { limit };
            match adapter
                .list_messages(&auth, &connection, external_thread_key, cursor, window)
                .await
            {
                Ok(page) => Some(page),
                Err(error) => {
                    super::meta_lifecycle::record_meta_request_error(
                        self.state,
                        &connection,
                        provider_revision,
                        &error,
                    )
                    .await;
                    return Err(error);
                }
            }
        };
        let mut history_epoch = None;
        let mut verified_inbound = None;
        let mut page = if retained {
            let admin = self
                .state
                .integrations
                .as_ref()
                .ok_or(ChatCoreError::UpstreamUnavailable)?;
            let crypto = self
                .state
                .crypto
                .as_ref()
                .ok_or(ChatCoreError::UpstreamUnavailable)?;
            let pool = admin.store.pool();
            if let Some(head) = &remote {
                self.authority_fence(&connection, provider_revision, ChatAccess::Read)
                    .await?;
                instagram::sync_history(
                    pool,
                    crypto,
                    &connection,
                    external_thread_key,
                    &head.items,
                )
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
            }
            history_epoch = Some(
                instagram::history_epoch(pool, &connection, external_thread_key)
                    .await
                    .map_err(|_| ChatCoreError::UpstreamUnavailable)?
                    .to_string(),
            );
            let mut saved = instagram::history(
                pool,
                crypto,
                &connection,
                external_thread_key,
                cursor,
                limit,
            )
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
            if let Some(mut head) = remote {
                for item in &mut saved.items {
                    if let Some(current) = head
                        .items
                        .iter_mut()
                        .find(|m| m.external_message_id == item.external_message_id)
                    {
                        item.attachments = std::mem::take(&mut current.attachments);
                        item.can_quote = !item.deleted && !current.deleted;
                        if item.can_quote {
                            verified_inbound =
                                verified_inbound.max(super::interaction::inbound_ms(current));
                        }
                    }
                }
                self.register_instagram_media(&connection, head.items).await;
            }
            saved
        } else {
            remote.ok_or(ChatCoreError::UpstreamUnavailable)?
        };
        if connection.provider != ChatProviderKind::NativeWebsite {
            let admin = self
                .state
                .integrations
                .as_ref()
                .ok_or(ChatCoreError::UpstreamUnavailable)?;
            let secrets = changes::merge_history(
                admin.store.pool(),
                &connection,
                external_thread_key,
                &mut page.items,
            )
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
            let scope = (
                connection.workspace_id,
                connection_id,
                connection.auth_generation,
            );
            for (msg, secret) in page.items.iter_mut().zip(secrets) {
                super::interaction::restore(self.state, scope, external_thread_key, msg, secret);
            }
            // Reading retained transcripts must not grant a reply window to
            // a fresh authorization. Only a verified poll or webhook can.
            if connection.provider != ChatProviderKind::WechatIlink
                && !super::whatsapp::is_cloud(&connection)
                && cursor.is_none()
                && let Some(ms) = (if retained {
                    verified_inbound
                } else {
                    page.items
                        .iter()
                        .filter_map(super::interaction::inbound_ms)
                        .max()
                })
            {
                changes::inbound_time(admin.store.pool(), scope, external_thread_key, ms)
                    .await
                    .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
            }
            page.reply_window = Some(
                changes::window(admin.store.pool(), &connection, external_thread_key)
                    .await
                    .map_err(|_| ChatCoreError::UpstreamUnavailable)?,
            );
        }
        super::media::history(
            self.state,
            &connection,
            external_thread_key,
            &mut page.items,
        )
        .await?;
        if retained || super::whatsapp::is_cloud(&connection) {
            for message in &mut page.items {
                if !message.deleted && message.text.is_empty() && message.attachments.is_empty() {
                    message.text = "[附件不可用]".to_owned();
                }
            }
        }
        self.authority_fence(&connection, provider_revision, ChatAccess::Read)
            .await?;
        page.next_cursor = Self::wrap_cursor(&scope, page.next_cursor);
        Ok((page, history_epoch))
    }

    /// Read-only exact-content reconciliation for a current fenced binding.
    /// No message text is persisted; only the trimmed content digest is used.
    pub async fn inspect_send_intent(
        &self,
        ReplyTarget {
            connection_id,
            expected,
            external_thread_key,
        }: ReplyTarget<'_>,
        text: &str,
        attachment_sha: Option<&str>,
        interaction: Option<&ChatInteraction>,
        request_id: Option<Uuid>,
    ) -> Result<
        (
            Option<getrich_db::chat::UnresolvedChatSendIntent>,
            Option<(String, Option<String>)>,
        ),
        ChatCoreError,
    > {
        let connection = self.get_connection(connection_id).await?;
        if !connection.capabilities.manual_send_reconciliation {
            return Err(ChatCoreError::CapabilityUnsupported(
                "manual_send_reconciliation",
            ));
        }
        let (_, provider_revision) = resolve_connection_authority(self.state, &connection).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let store = ChatSendIntentStore::new(admin.store.pool().clone());
        if let Some(options) = interaction {
            options.validate(
                &connection.capabilities,
                text,
                attachment_sha.is_some(),
                false,
            )?;
        }
        let digest = super::interaction::fingerprint(text, attachment_sha, interaction)?;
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
        ReplyTarget {
            connection_id,
            expected,
            external_thread_key,
        }: ReplyTarget<'_>,
        text: &str,
        attachment_sha: Option<&str>,
        interaction: Option<&ChatInteraction>,
        request_id: Uuid,
        resolution: &str,
    ) -> Result<(), ChatCoreError> {
        let admin = self
            .state
            .integrations
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        // This is the same send fence. A live provider POST cannot race manual release.
        let initial = self.get_connection(connection_id).await?;
        let _guard = lock_connection_writer(self.state, &initial).await?;
        let connection = self.get_connection(connection_id).await?;
        if !connection.capabilities.manual_send_reconciliation {
            return Err(ChatCoreError::CapabilityUnsupported(
                "manual_send_reconciliation",
            ));
        }
        let (_, provider_revision) = resolve_connection_authority(self.state, &connection).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        if let Some(options) = interaction {
            options.validate(
                &connection.capabilities,
                text,
                attachment_sha.is_some(),
                false,
            )?;
        }
        let digest = super::interaction::fingerprint(text, attachment_sha, interaction)?;
        let intent = ChatSendIntent {
            workspace_id: connection.workspace_id,
            connection_id,
            auth_generation: connection.auth_generation,
            external_thread_key,
            request_id,
            content_digest: &digest,
        };
        let resolved = ChatSendIntentStore::new(admin.store.pool().clone())
            .resolve_unconfirmed(&intent, resolution)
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
        ReplyTarget {
            connection_id,
            expected,
            external_thread_key,
        }: ReplyTarget<'_>,
        text: &str,
        attachment_id: Option<Uuid>,
        interaction: Option<&ChatInteraction>,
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
        let guard = lock_connection_writer(self.state, &initial).await?;
        let connection = self.get_connection(connection_id).await?;
        if connection.auth_generation != initial.auth_generation
            || connection.configuration_revision != initial.configuration_revision
        {
            return Err(ChatCoreError::Conflict("integration_changed"));
        }
        let (adapter, auth, provider_revision) =
            resolve_adapter_and_auth(self.state, &connection, ChatAccess::Verified).await?;
        Self::validate_expected(&connection, provider_revision, expected)?;
        let policy = chat_provider_policy(connection.provider, connection.channel).ok_or(
            ChatCoreError::CapabilityUnsupported("provider_channel_pair"),
        )?;
        if !policy.capabilities.text_reply {
            return Err(ChatCoreError::CapabilityUnsupported("text_reply"));
        }
        let request_id = Uuid::parse_str(idempotency_key)
            .ok()
            .filter(|id| id.get_version_num() == 4)
            .ok_or(ChatCoreError::Conflict("invalid_request"))?;
        let media = match attachment_id {
            Some(id) => Some(
                super::media::prepare(
                    self.state,
                    &connection,
                    external_thread_key,
                    id,
                    request_id,
                    text,
                )
                .await?,
            ),
            None => None,
        };
        let attachment_sha = media.as_ref().map(|(_, s)| s.as_str());
        if let Some(options) = interaction {
            options.validate(
                &connection.capabilities,
                text,
                attachment_sha.is_some(),
                false,
            )?;
        }
        let digest = super::interaction::fingerprint(text, attachment_sha, interaction)?;
        let remote = policy.send_mode != ChatSendMode::NativeAtomic;
        let sealed = if remote {
            interaction
                .map(|data| {
                    super::interaction::seal(
                        self.state,
                        (
                            connection.workspace_id,
                            connection_id,
                            connection.auth_generation,
                        ),
                        external_thread_key,
                        data,
                    )
                })
                .transpose()?
        } else {
            None
        };
        let cmd = SendMessageCommand {
            interaction: interaction.cloned(),
            attachment: media.map(|(item, _)| item),
            connection_id,
            external_thread_key: external_thread_key.to_owned(),
            text: text.to_owned(),
            idempotency_key: request_id.to_string(),
        };
        let instagram_transcript = if getrich_db::chat::instagram::applies(&connection) {
            let crypto = self
                .state
                .crypto
                .as_ref()
                .ok_or(ChatCoreError::UpstreamUnavailable)?;
            Some((crypto, &connection, &cmd))
        } else {
            None
        };
        let window = changes::window(admin.store.pool(), &connection, external_thread_key)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        let valid_quote = if remote
            && let Some(mid) = interaction.and_then(|i| i.reply_to_external_message_id.as_deref())
        {
            changes::check_target(admin.store.pool(), &connection, external_thread_key, mid)
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?
        } else {
            true
        };
        let intent = ChatSendIntent {
            workspace_id: connection.workspace_id,
            connection_id,
            auth_generation: connection.auth_generation,
            external_thread_key,
            request_id,
            content_digest: &digest,
        };
        let store = ChatSendIntentStore::new(admin.store.pool().clone());
        let mut retrying = false;
        if remote {
            match store
                .claim(&intent)
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            {
                ChatSendClaim::Claimed => {}
                ChatSendClaim::Retrying => retrying = true,
                ChatSendClaim::Accepted(receipt) => {
                    drop(guard);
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
        let started = chrono::Utc::now().timestamp_millis();
        let result = if !valid_quote {
            Err(ChatCoreError::Conflict("chat_quote_unavailable"))
        } else if window.state == ReplyWindowState::Closed
            || window.expires_at_ms.is_some_and(|end| end <= started)
        {
            Err(ChatCoreError::ReplyWindowClosed)
        } else {
            tokio::time::timeout(
                Duration::from_secs(20),
                adapter.send_message(&auth, &connection, &cmd),
            )
            .await
            .map_err(|_| ChatCoreError::UncertainDelivery)
            .and_then(|inner| inner)
        };
        // A closed window or deleted target today says nothing about the
        // original attempt. Only acceptance can settle an uncertain retry.
        if remote
            && !matches!(
                store
                    .finish_with_effects(
                        &intent,
                        result.as_ref().ok(),
                        !retrying
                            && result
                                .as_ref()
                                .err()
                                .is_some_and(ChatCoreError::is_definitely_not_sent),
                        getrich_db::chat::send_intents::ChatSendEffects {
                            cloud_template: false,
                            instagram_transcript,
                            cloud_transcript: super::whatsapp::is_cloud(&connection)
                                .then_some((&connection, text)),
                            media: attachment_id.zip(
                                result
                                    .as_ref()
                                    .ok()
                                    .and_then(|receipt| receipt.external_message_id.as_ref())
                                    .map(|mid| Sha256::digest(mid.as_bytes()).to_vec())
                            ),
                            sealed: sealed.as_deref(),
                            closed_at: (matches!(result, Err(ChatCoreError::ReplyWindowClosed))
                                && window.state != ReplyWindowState::Closed)
                                .then_some(started)
                        }
                    )
                    .await,
                Ok(true)
            )
        {
            // Provider might already have accepted this message. The durable claim remains;
            // do not report failure or permit a second remote POST. Reconcile the visible
            // inbox even if recording the outcome failed, never under the auth writer lock.
            drop(guard);
            self.invalidate_connection_cache(connection.workspace_id, connection.connection_id)
                .await;
            return Err(ChatCoreError::UncertainDelivery);
        }
        drop(guard);
        if let Err(error) = &result {
            super::meta_lifecycle::record_meta_request_error(
                self.state,
                &connection,
                provider_revision,
                error,
            )
            .await;
        }
        // An uncertain reply can have reached the provider; refresh the affected list
        // without retrying or reporting a definite failure.
        if matches!(&result, Err(ChatCoreError::ReplyWindowClosed))
            || !matches!(&result, Err(error) if error.is_definitely_not_sent())
        {
            self.invalidate_connection_cache(connection.workspace_id, connection.connection_id)
                .await;
        }
        if retrying && result.is_err() {
            return Err(ChatCoreError::UncertainDelivery);
        }
        result
    }
}

#[cfg(test)]
mod chat_cursor_guard_tests {
    use super::*;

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
