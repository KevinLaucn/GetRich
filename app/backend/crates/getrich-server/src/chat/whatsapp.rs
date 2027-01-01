//! WhatsApp Cloud is a Meta transport with a local transcript. Never infer
//! authority from the channel alone: a Zernio WhatsApp account can coexist.
use super::{routing, service::ChatCoreService, transcript};
use crate::{integration_settings::SavedWhatsAppSettings, state::AppState};
use async_trait::async_trait;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError as Error,
    ChatProviderAdapter, ChatProviderKind, ConnectionState, ConversationPage,
    MessageDeliveryStatus, MessagePage, ProviderAuthContext, SendMessageCommand,
    SendMessageReceipt,
};
use getrich_db::{
    chat::{
        ChatSendClaim, ChatSendIntent, ChatSendIntentStore, send_intents::ChatSendEffects,
        whatsapp as db,
    },
    integration_settings::Provider,
};
use getrich_integrations::whatsapp as api;
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

pub(super) fn is_cloud(c: &ChannelConnection) -> bool {
    c.provider == ChatProviderKind::Meta
        && c.channel == ChatChannel::Whatsapp
        && c.provider_integration_ref == "meta-whatsapp"
}

pub(super) fn matches_binding(c: &ChannelConnection, cfg: &SavedWhatsAppSettings) -> bool {
    is_cloud(c)
        && cfg.enabled
        && cfg.verified
        && api::valid_id(&cfg.phone_id)
        && cfg.phone_id == c.provider_account_id
        && c.native_account_ref.as_deref() == Some(&cfg.phone_id)
        && !cfg.access_token.trim().is_empty()
}

async fn settings(
    state: &AppState,
    c: &ChannelConnection,
) -> Result<(Uuid, SavedWhatsAppSettings), Error> {
    let (rev, cfg) = state
        .integrations
        .as_ref()
        .ok_or(Error::UpstreamUnavailable)?
        .store
        .read::<SavedWhatsAppSettings>(Provider::MetaWhatsapp)
        .await
        .map_err(|_| Error::UpstreamUnavailable)?
        .ok_or(Error::Unauthorized)?;
    if !c.enabled || !cfg.enabled {
        return Err(Error::ConnectionDisabled);
    }
    if c.authorization_state != AuthorizationState::Authorized || !matches_binding(c, &cfg) {
        return Err(Error::Unauthorized);
    }
    Ok((rev, cfg))
}

pub(super) async fn authority(
    state: &AppState,
    c: &ChannelConnection,
) -> Result<(ProviderAuthContext, Option<Uuid>), Error> {
    let (rev, cfg) = settings(state, c).await?;
    Ok((
        ProviderAuthContext {
            access_token: cfg.access_token,
            secondary_secret: None,
        },
        Some(rev),
    ))
}

fn accepted(peer: &str, mid: String) -> SendMessageReceipt {
    SendMessageReceipt {
        external_thread_key: peer.to_owned(),
        external_message_id: Some(mid),
        delivery_status: MessageDeliveryStatus::Accepted,
    }
}

pub(super) struct WhatsAppAdapter(pub(super) PgPool);
#[async_trait]
impl ChatProviderAdapter for WhatsAppAdapter {
    async fn list_conversations(
        &self,
        _auth: &ProviderAuthContext,
        c: &ChannelConnection,
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ConversationPage, Error> {
        transcript::conversations(&self.0, c, archived, cursor, limit).await
    }
    async fn list_messages(
        &self,
        _auth: &ProviderAuthContext,
        c: &ChannelConnection,
        peer: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<MessagePage, Error> {
        if !api::valid_recipient(peer) {
            return Err(Error::InvalidTarget);
        }
        let id = db::thread_id(&self.0, c, peer)
            .await
            .map_err(|_| Error::UpstreamUnavailable)?
            .ok_or(Error::InvalidTarget)?;
        transcript::messages(&self.0, c, peer, id, cursor, limit).await
    }
    async fn mark_seen_through(
        &self,
        auth: &ProviderAuthContext,
        c: &ChannelConnection,
        peer: &str,
        mid: &str,
    ) -> Result<bool, Error> {
        let (_, observed_at, unread) = db::latest_inbound(&self.0, c, peer)
            .await
            .map_err(|_| Error::UpstreamUnavailable)?
            .filter(|(latest, _, _)| latest == mid)
            .ok_or(Error::Conflict("chat_read_cursor_changed"))?;
        // Another window may have cleared this badge while we waited for
        // the writer. Late arrivals can make the same mid unread again.
        if !unread {
            return Ok(false);
        }
        api::mark_read(
            &routing::meta_http_client()?,
            &auth.access_token,
            &c.provider_account_id,
            mid,
        )
        .await?;
        if !db::acknowledge(&self.0, c, peer, mid, observed_at)
            .await
            .map_err(|_| Error::UpstreamUnavailable)?
        {
            return Err(Error::Conflict("chat_read_cursor_changed"));
        }
        Ok(true)
    }
    async fn send_message(
        &self,
        auth: &ProviderAuthContext,
        c: &ChannelConnection,
        command: &SendMessageCommand,
    ) -> Result<SendMessageReceipt, Error> {
        let peer = &command.external_thread_key;
        if c.connection_id != command.connection_id
            || !api::valid_recipient(peer)
            || db::thread_id(&self.0, c, peer)
                .await
                .map_err(|_| Error::PreflightUnavailable)?
                .is_none()
        {
            return Err(Error::InvalidTarget);
        }
        let mid = api::send_reply(
            &routing::meta_http_client()?,
            &auth.access_token,
            &c.provider_account_id,
            peer,
            command,
        )
        .await?;
        Ok(accepted(peer, mid))
    }
}

/// All template operations hold the same writer fence and verify the same
/// number, payload and configuration. Never reuse the ordinary reply digest.
async fn template_scope(
    state: &AppState,
    conn: &ChannelConnection,
    recipient: &str,
    template: &serde_json::Value,
    expected_revision: Uuid,
) -> Result<
    (
        ChannelConnection,
        SavedWhatsAppSettings,
        ChatSendIntentStore,
        String,
    ),
    Error,
> {
    let service = ChatCoreService::new(state);
    let c = service.get_connection(conn.connection_id).await?;
    if !is_cloud(&c)
        || c.workspace_id != conn.workspace_id
        || c.provider_account_id != conn.provider_account_id
        || c.auth_generation != conn.auth_generation
        || c.configuration_revision != conn.configuration_revision
        || !matches!(
            c.connection_state,
            ConnectionState::Connected | ConnectionState::PendingVerification
        )
    {
        return Err(Error::Conflict("integration_changed"));
    }
    let (revision, cfg) = settings(state, &c).await?;
    if revision != expected_revision {
        return Err(Error::Conflict("integration_changed"));
    }
    if recipient != cfg.test_recipient
        || !api::valid_recipient(recipient)
        || !api::valid_id(recipient)
    {
        return Err(Error::InvalidTarget);
    }
    let store = ChatSendIntentStore::new(
        state
            .integrations
            .as_ref()
            .ok_or(Error::UpstreamUnavailable)?
            .store
            .pool()
            .clone(),
    );
    let digest = crate::r2_storage::sha256_hex(format!("whatsapp-template\0{template}").as_bytes());
    Ok((c, cfg, store, digest))
}

pub async fn template_status(
    state: &AppState,
    conn: &ChannelConnection,
    recipient: &str,
    template: &serde_json::Value,
    expected_revision: Uuid,
    request_id: Uuid,
) -> Result<(Option<Uuid>, Option<String>), Error> {
    let _guard = routing::lock_connection_writer(state, conn).await?;
    let (c, _, store, digest) =
        template_scope(state, conn, recipient, template, expected_revision).await?;
    // A lost HTTP response is not a lost send. Never offer another operator's
    // pending request when the exact request already has an outcome.
    if let Some((status, _)) = store
        .find_intent_status(
            c.workspace_id,
            c.connection_id,
            recipient,
            request_id,
            &digest,
        )
        .await
        .map_err(|_| Error::UpstreamUnavailable)?
    {
        let pending = matches!(status.as_str(), "claimed" | "uncertain");
        return Ok((pending.then_some(request_id), Some(status)));
    }
    let unresolved = store
        .find_unresolved(c.workspace_id, c.connection_id, recipient, &digest)
        .await
        .map_err(|_| Error::UpstreamUnavailable)?;
    Ok((unresolved.map(|item| item.request_id), None))
}

pub async fn resolve_template(
    state: &AppState,
    conn: &ChannelConnection,
    recipient: &str,
    template: &serde_json::Value,
    expected_revision: Uuid,
    request_id: Uuid,
    resolution: &str,
) -> Result<(), Error> {
    if request_id.is_nil()
        || !matches!(
            resolution,
            "user_confirmed_sent" | "user_confirmed_not_sent"
        )
    {
        return Err(Error::InvalidTarget);
    }
    let guard = routing::lock_connection_writer(state, conn).await?;
    let (c, _, store, digest) =
        template_scope(state, conn, recipient, template, expected_revision).await?;
    let intent = ChatSendIntent {
        workspace_id: c.workspace_id,
        connection_id: c.connection_id,
        auth_generation: c.auth_generation,
        request_id,
        external_thread_key: recipient,
        content_digest: &digest,
    };
    if !store
        .resolve_template(&intent, resolution)
        .await
        .map_err(|_| Error::UpstreamUnavailable)?
    {
        return Err(Error::Conflict("chat_intent_resolution_unavailable"));
    }
    drop(guard);
    ChatCoreService::new(state)
        .invalidate_connection_cache(c.workspace_id, c.connection_id)
        .await;
    Ok(())
}

/// The admin route validated approval and rendered the preview.
pub async fn send_template(
    state: &AppState,
    conn: &ChannelConnection,
    recipient: &str,
    request_id: Uuid,
    preview: &str,
    template: &serde_json::Value,
    expected_revision: Uuid,
) -> Result<SendMessageReceipt, Error> {
    if request_id.is_nil() {
        return Err(Error::InvalidTarget);
    }
    let guard = routing::lock_connection_writer(state, conn).await?;
    let (c, cfg, store, digest) =
        template_scope(state, conn, recipient, template, expected_revision).await?;
    let service = ChatCoreService::new(state);
    let http = routing::meta_http_client()?;
    let intent = ChatSendIntent {
        workspace_id: c.workspace_id,
        connection_id: c.connection_id,
        auth_generation: c.auth_generation,
        request_id,
        external_thread_key: recipient,
        content_digest: &digest,
    };
    match store
        .claim_template(&intent)
        .await
        .map_err(|_| Error::PreflightUnavailable)?
    {
        ChatSendClaim::Claimed => {}
        ChatSendClaim::Accepted(receipt) => return Ok(receipt),
        ChatSendClaim::Conflict => return Err(Error::Conflict("inbox_reply_conflict")),
        ChatSendClaim::Refused => return Err(Error::TerminalRefused),
        ChatSendClaim::Uncertain | ChatSendClaim::Retrying => return Err(Error::UncertainDelivery),
    }
    let result = tokio::time::timeout(
        Duration::from_secs(20),
        api::send_template(&http, &cfg.access_token, &cfg.phone_id, recipient, template),
    )
    .await
    .unwrap_or(Err(Error::UncertainDelivery))
    .and_then(|(id, canonical, held)| {
        let peer = canonical.as_deref().unwrap_or(recipient);
        if !api::valid_id(peer) || !api::valid_recipient(peer) {
            return Err(Error::UncertainDelivery);
        }
        let mut receipt = accepted(peer, id);
        if held {
            receipt.delivery_status = MessageDeliveryStatus::Pending;
        }
        Ok(receipt)
    });
    let saved = store
        .finish_with_effects(
            &intent,
            result.as_ref().ok(),
            result
                .as_ref()
                .err()
                .is_some_and(Error::is_definitely_not_sent),
            ChatSendEffects {
                cloud_transcript: Some((&c, preview)),
                cloud_template: true,
                ..Default::default()
            },
        )
        .await;
    drop(guard);
    service
        .invalidate_connection_cache(c.workspace_id, c.connection_id)
        .await;
    if !matches!(saved, Ok(true)) {
        return Err(Error::UncertainDelivery);
    }
    if let Err(error) = &result {
        super::meta_lifecycle::record_meta_request_error(state, &c, Some(expected_revision), error)
            .await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use getrich_core::chat::{NormalizedWebhookEventKind as Kind, ReplyWindowState};
    use getrich_db::chat::{ChatConnectionStore, UpsertChatConnection, changes};

    #[tokio::test]
    #[ignore = "requires isolated migrated PostgreSQL (GETRICH_CHAT_CORE_TEST_DB_URL)"]
    async fn cloud_transcript_scopes_receipts_and_fences_templates() {
        let pool = getrich_db::pool::open_url_pool(
            &std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").unwrap(),
            4,
        )
        .await
        .unwrap();
        let store = ChatConnectionStore::new(pool.clone());
        let ws = store.studio_workspace_id().await.unwrap().unwrap();
        let phone = Uuid::new_v4().as_u64_pair().0.to_string();
        let input = UpsertChatConnection {
            workspace_id: ws,
            account_subject: None,
            provider: ChatProviderKind::Meta,
            channel: ChatChannel::Whatsapp,
            provider_integration_ref: "meta-whatsapp",
            provider_account_id: &phone,
            native_account_ref: Some(&phone),
            display_name: "Cloud fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::PendingVerification,
        };
        let pending = store.upsert(&input).await.unwrap();
        let legacy = store
            .upsert(&UpsertChatConnection {
                provider: ChatProviderKind::Zernio,
                provider_integration_ref: "zernio",
                native_account_ref: None,
                connection_state: ConnectionState::Connected,
                ..input.clone()
            })
            .await
            .unwrap();
        let cfg = SavedWhatsAppSettings {
            enabled: true,
            verified: true,
            phone_id: phone.clone(),
            access_token: "fixture".into(),
            ..Default::default()
        };
        assert!(matches_binding(&pending, &cfg));
        assert!(!matches_binding(&legacy, &cfg));
        let peer = "16505551234";
        let intents = ChatSendIntentStore::new(pool.clone());
        let intent = ChatSendIntent {
            workspace_id: ws,
            connection_id: pending.connection_id,
            auth_generation: pending.auth_generation,
            external_thread_key: "16505559999",
            request_id: Uuid::new_v4(),
            content_digest: &"1".repeat(64),
        };
        assert!(matches!(
            intents.claim(&intent).await.unwrap(),
            ChatSendClaim::Conflict
        ));
        assert!(matches!(
            intents
                .claim_template(&ChatSendIntent {
                    connection_id: legacy.connection_id,
                    auth_generation: legacy.auth_generation,
                    ..intent
                })
                .await
                .unwrap(),
            ChatSendClaim::Conflict
        ));
        assert!(matches!(
            intents.claim_template(&intent).await.unwrap(),
            ChatSendClaim::Claimed
        ));
        assert!(matches!(
            intents.claim_template(&intent).await.unwrap(),
            ChatSendClaim::Uncertain
        ));
        let raw = serde_json::json!({"object":"whatsapp_business_account","entry":[{"id":"1","changes":[
            {"field":"messages","value":{"messaging_product":"whatsapp","metadata":{"phone_number_id":phone},
            "statuses":[{"id":"wamid.out","timestamp":"1700000000","status":"read","recipient_id":peer}]}}
        ]}]});
        let mut event = api::parse_events(raw.to_string().as_bytes(), "1", &phone)
            .unwrap()
            .remove(0);
        let mut tx = pool.begin().await.unwrap();
        changes::apply_event(
            &mut tx,
            ws,
            pending.connection_id,
            pending.auth_generation,
            &event,
        )
        .await
        .unwrap();
        db::project_status(&mut tx, &pending, peer, "wamid.out")
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let mut receipt = accepted(peer, "wamid.out".into());
        receipt.delivery_status = MessageDeliveryStatus::Pending;
        assert!(
            intents
                .finish_with_effects(
                    &intent,
                    Some(&receipt),
                    false,
                    ChatSendEffects {
                        cloud_transcript: Some((&pending, "Template preview")),
                        cloud_template: true,
                        ..Default::default()
                    }
                )
                .await
                .unwrap()
        );
        assert!(matches!(
            intents.claim_template(&intent).await.unwrap(),
            ChatSendClaim::Accepted(_)
        ));
        let attempt = ChatSendIntent {
            request_id: Uuid::new_v4(),
            ..intent
        };
        assert!(matches!(
            intents.claim_template(&attempt).await.unwrap(),
            ChatSendClaim::Claimed
        ));
        assert!(intents.finish(&attempt, None, false).await.unwrap());
        let resolution = "user_confirmed_not_sent";
        assert!(
            !intents
                .resolve_template(&attempt, resolution)
                .await
                .unwrap()
        );
        let found = intents
            .find_unresolved(
                ws,
                pending.connection_id,
                attempt.external_thread_key,
                attempt.content_digest,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(found.request_id, attempt.request_id);
        sqlx::query(
            "UPDATE facai.chat_send_intents SET updated_at=clock_timestamp()-interval '61 seconds'
            WHERE workspace_id=$1 AND connection_id=$2 AND request_id=$3",
        )
        .bind(ws)
        .bind(pending.connection_id)
        .bind(attempt.request_id)
        .execute(&pool)
        .await
        .unwrap();
        assert!(
            !intents
                .resolve_template(
                    &ChatSendIntent {
                        request_id: Uuid::new_v4(),
                        ..attempt
                    },
                    resolution
                )
                .await
                .unwrap()
        );
        assert!(
            intents
                .resolve_template(&attempt, resolution)
                .await
                .unwrap()
        );
        assert!(
            !intents
                .resolve_template(&attempt, resolution)
                .await
                .unwrap()
        );
        assert!(db::thread_id(&pool, &legacy, peer).await.unwrap().is_none());
        assert!(
            db::thread_id(&pool, &pending, intent.external_thread_key)
                .await
                .unwrap()
                .is_none()
        );
        let adapter = WhatsAppAdapter(pool.clone());
        let auth = ProviderAuthContext {
            access_token: String::new(),
            secondary_secret: None,
        };
        let mut history = adapter
            .list_messages(&auth, &pending, peer, None, 10)
            .await
            .unwrap();
        assert_eq!(history.items.len(), 1);
        assert_eq!(history.items[0].text, "Template preview");
        changes::merge_history(&pool, &pending, peer, &mut history.items)
            .await
            .unwrap();
        assert!(history.items[0].can_quote);
        assert_eq!(
            history.items[0].delivery_status,
            MessageDeliveryStatus::Read
        );
        assert_eq!(
            changes::window(&pool, &pending, peer).await.unwrap().state,
            ReplyWindowState::Closed
        );

        let conn = store
            .upsert(&UpsertChatConnection {
                connection_state: ConnectionState::Connected,
                ..input.clone()
            })
            .await
            .unwrap();
        let id = conn.connection_id;
        let generation = conn.auth_generation;
        let now = chrono::Utc::now().timestamp_millis();
        let media = serde_json::json!({"object":"whatsapp_business_account","entry":[{"id":"1","changes":[
            {"field":"messages","value":{"messaging_product":"whatsapp","metadata":{"phone_number_id":phone},
            "messages":[{"type":"image","id":"wamid.image","timestamp":(now/1000).to_string(),"from":peer,
                "image":{"id":"1234","mime_type":"image/jpeg"}}]}}
        ]}]});
        let image = api::parse_events(media.to_string().as_bytes(), "1", &phone)
            .unwrap()
            .remove(0);
        let mid = vec![123u8; 32];
        let at = chrono::Utc::now() - chrono::Duration::days(2);
        let part = getrich_db::chat::media::RemotePart {
            cloud_event_at: Some(at),
            thread: peer,
            mid: &mid,
            part: 0,
            key: "fixture",
            id: Uuid::new_v4(),
            sealed: Some("synthetic"),
            meta: &image.attachments[0],
        };
        let media_id = part.id;
        getrich_db::chat::media::remember(&pool, (ws, id, generation), part)
            .await
            .unwrap();
        let expires:chrono::DateTime<chrono::Utc>=sqlx::query_scalar(
            "SELECT expires_at FROM facai.chat_attachments WHERE workspace_id=$1 AND connection_id=$2 AND id=$3"
        ).bind(ws).bind(id).bind(media_id).fetch_one(&pool).await.unwrap();
        assert_eq!(
            expires.timestamp_millis(),
            (at + chrono::Duration::days(7)).timestamp_millis()
        );
        let mut tx = pool.begin().await.unwrap();
        event.kind = Kind::MessageDeliveryUpdated(MessageDeliveryStatus::Failed);
        changes::apply_event(&mut tx, ws, id, generation, &event)
            .await
            .unwrap();
        db::project_status(&mut tx, &conn, peer, "wamid.out")
            .await
            .unwrap();
        event.kind = Kind::MessageReceived;
        event.sender_name = Some("Visitor".into());
        let mut before_late = None;
        for (mid, ms) in [("new", now - 1000), ("old", now - 2000)] {
            event.event_ms = Some(ms);
            event.message_preview = Some(mid.into());
            event.external_message_id = Some(mid.into());
            assert!(db::record_inbound(&mut tx, &conn, &event).await.unwrap());
            assert!(!db::record_inbound(&mut tx, &conn, &event).await.unwrap());
            assert!(
                changes::apply_event(&mut tx, ws, id, generation, &event)
                    .await
                    .unwrap()
            );
            if mid == "new" {
                tx.commit().await.unwrap();
                before_late = db::latest_inbound(&pool, &conn, peer).await.unwrap();
                tx = pool.begin().await.unwrap();
            }
        }
        tx.commit().await.unwrap();
        assert_eq!(
            changes::window(&pool, &conn, peer).await.unwrap().state,
            ReplyWindowState::Open
        );
        let (latest, observed_at, unread) = db::latest_inbound(&pool, &conn, peer)
            .await
            .unwrap()
            .unwrap();
        assert!(unread);
        assert_eq!(latest, "new");
        let (same_latest, previous_at, _) = before_late.unwrap();
        assert_eq!(same_latest, latest);
        assert!(
            !db::acknowledge(&pool, &conn, peer, &same_latest, previous_at)
                .await
                .unwrap()
        );
        assert!(
            !db::acknowledge(&pool, &conn, peer, "old", observed_at)
                .await
                .unwrap()
        );
        let list = adapter
            .list_conversations(&auth, &conn, false, None, 10)
            .await
            .unwrap();
        assert_eq!(list.items.len(), 1);
        assert_eq!(list.items[0].participant_name.as_deref(), Some("Visitor"));
        assert_eq!(list.items[0].unread_count, 2);
        assert!(
            db::acknowledge(&pool, &conn, peer, "new", observed_at)
                .await
                .unwrap()
        );
        // Another window may still show the same unread badge. A second
        // acknowledgement must finish locally (the fixture has no token).
        assert!(matches!(
            adapter.mark_seen_through(&auth, &conn, peer, "new").await,
            Ok(false)
        ));
        assert!(matches!(
            adapter.mark_seen_through(&auth, &conn, peer, "old").await,
            Err(Error::Conflict("chat_read_cursor_changed"))
        ));
        assert_eq!(
            adapter
                .list_conversations(&auth, &conn, false, None, 10)
                .await
                .unwrap()
                .items[0]
                .unread_count,
            0
        );
        let head = adapter
            .list_messages(&auth, &conn, peer, None, 2)
            .await
            .unwrap();
        assert!(head.has_more);
        assert_eq!(head.items[1].delivery_status, MessageDeliveryStatus::Read);
        let older = adapter
            .list_messages(&auth, &conn, peer, head.next_cursor.as_deref(), 2)
            .await
            .unwrap();
        assert_eq!(older.items.len(), 1);
        assert_eq!(older.items[0].text, "old");
        let mut current = adapter
            .list_messages(&auth, &conn, peer, None, 10)
            .await
            .unwrap();
        changes::merge_history(&pool, &conn, peer, &mut current.items)
            .await
            .unwrap();
        assert!(
            current
                .items
                .iter()
                .filter(|m| m.external_message_id != "wamid.out")
                .all(|m| m.can_quote)
        );
        store.set_enabled(ws, id, false).await.unwrap();
        let renewed = store
            .upsert(&UpsertChatConnection {
                connection_state: ConnectionState::Connected,
                ..input
            })
            .await
            .unwrap();
        assert_ne!(renewed.auth_generation, generation);
        assert!(
            getrich_db::chat::media::remote(&pool, &renewed, peer, &[mid])
                .await
                .unwrap()
                .is_empty()
        );
        let mut tx = pool.begin().await.unwrap();
        assert!(!db::record_inbound(&mut tx, &renewed, &event).await.unwrap());
        tx.rollback().await.unwrap();
        assert_eq!(
            changes::window(&pool, &renewed, peer).await.unwrap().state,
            ReplyWindowState::Closed
        );
        let mut retained = adapter
            .list_messages(&auth, &renewed, peer, None, 10)
            .await
            .unwrap();
        changes::merge_history(&pool, &renewed, peer, &mut retained.items)
            .await
            .unwrap();
        assert!(
            retained.items.iter().all(|m| !m.can_quote),
            "retained history must not renew quote authority"
        );
        assert!(
            !changes::check_target(&pool, &renewed, peer, "new")
                .await
                .unwrap()
        );
        let mut tx = pool.begin().await.unwrap();
        let received_at = chrono::Utc::now().timestamp_millis();
        let mut skewed = media;
        let msg = &mut skewed["entry"][0]["changes"][0]["value"]["messages"][0];
        msg["timestamp"] = ((received_at + 2000) / 1000).to_string().into();
        msg["id"] = "skewed".into();
        msg["from"] = "15550001111".into();
        let event = api::parse_events(skewed.to_string().as_bytes(), "1", &phone)
            .unwrap()
            .remove(0);
        assert!(db::record_inbound(&mut tx, &renewed, &event).await.unwrap());
        assert!(
            changes::apply_event(&mut tx, ws, id, renewed.auth_generation, &event)
                .await
                .unwrap()
        );
        tx.commit().await.unwrap();
        let window = changes::window(&pool, &renewed, "15550001111")
            .await
            .unwrap();
        assert_eq!(window.state, ReplyWindowState::Open);
        assert!(
            window.expires_at_ms.unwrap() <= chrono::Utc::now().timestamp_millis() + 86_400_000
        );
        assert_eq!(
            adapter
                .list_messages(&auth, &renewed, peer, None, 10)
                .await
                .unwrap()
                .items
                .len(),
            3
        );
    }
}
