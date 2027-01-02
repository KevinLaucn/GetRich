//! Disposable Chat Core fixture, using the same application role as the HTTP path.
use getrich_core::{
    chat::{
        AuthorizationState, ChannelConnection, ChatAttachmentMeta, ChatChannel, ChatMessage,
        ChatProviderKind, ConnectionState, MediaUrl, MessageDeliveryStatus, MessageDirection,
        MessageVisibility, NormalizedWebhookEvent, NormalizedWebhookEventKind as Kind,
    },
    crypto::CredentialCrypto,
};
use getrich_db::{
    chat::{
        ChatConnectionStore, UpsertChatConnection,
        instagram::{
            history, history_epoch, latest_inbound, save_event, sync_history, sync_recent,
        },
    },
    pool::open_url_pool,
};
use sqlx::PgPool;
use std::collections::BTreeMap;
use uuid::Uuid;

async fn connect() -> PgPool {
    open_url_pool(&std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").unwrap(), 3)
        .await
        .unwrap()
}

fn crypto() -> CredentialCrypto {
    CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap()
}

async fn instagram_account(pool: &PgPool, state: ConnectionState) -> ChannelConnection {
    let store = ChatConnectionStore::new(pool.clone());
    let account = Uuid::new_v4().as_u64_pair().0.to_string();
    store
        .upsert(&UpsertChatConnection {
            workspace_id: store.studio_workspace_id().await.unwrap().unwrap(),
            account_subject: None,
            channel: ChatChannel::Instagram,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-instagram",
            provider_account_id: &account,
            native_account_ref: Some(&account),
            display_name: "Instagram fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: state,
        })
        .await
        .unwrap()
}

const PEER: &str = "123456789";

fn message(conn: &ChannelConnection, index: usize) -> ChatMessage {
    ChatMessage {
        connection_id: conn.connection_id,
        channel: conn.channel,
        provider: conn.provider,
        message_id: None,
        external_thread_key: PEER.into(),
        external_message_id: format!("mid-{index}"),
        direction: MessageDirection::Inbound,
        visibility: MessageVisibility::Public,
        text: format!("fixture 正文 {index}"),
        // Intentionally tie every timestamp across multiple page boundaries.
        sent_at: "2026-01-01T00:00:00+0000".into(),
        delivery_status: MessageDeliveryStatus::Sent,
        interaction: None,
        echo: false,
        can_quote: false,
        deleted: false,
        attachments: Vec::new(),
    }
}

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn read_cursor_matches_archive_for_tied_graph_times() {
    let pool = connect().await;
    let key = crypto();
    let conn = instagram_account(&pool, ConnectionState::Connected).await;
    let mut graph = [message(&conn, 1), message(&conn, 2)];
    graph[0].external_message_id = "m1".into();
    graph[1].external_message_id = "m2".into();
    sync_history(&pool, &key, &conn, PEER, &graph)
        .await
        .unwrap();
    let page = history(&pool, &key, &conn, PEER, None, 20).await.unwrap();
    let displayed = page.items.last().unwrap().external_message_id.as_str();
    assert_eq!(latest_inbound(&graph), Some(displayed));
    graph.reverse();
    assert_eq!(latest_inbound(&graph), Some(displayed));
    graph[0].sent_at = "2026-01-01T00:00:01Z".into();
    assert_eq!(latest_inbound(&graph), Some("m2"));
    graph[0].direction = MessageDirection::Outbound;
    assert_eq!(latest_inbound(&graph), Some("m1"));
    graph[1].deleted = true;
    assert_eq!(latest_inbound(&graph), None);
}

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn trusted_media_restores_sender_without_replacing_complete_history() {
    let pool = connect().await;
    let key = crypto();
    let conn = instagram_account(&pool, ConnectionState::Connected).await;
    let mut placeholder = message(&conn, 1);
    placeholder.direction = MessageDirection::System;
    placeholder.delivery_status = MessageDeliveryStatus::Unknown;
    let full = message(&conn, 2);
    sync_history(
        &pool,
        &key,
        &conn,
        PEER,
        &[placeholder.clone(), full.clone()],
    )
    .await
    .unwrap();
    let media = |id| {
        let mut row = message(&conn, id);
        row.text.clear();
        row.attachments.push(ChatAttachmentMeta {
            id: "photo".into(),
            media_type: "image/jpeg".into(),
            filename: "photo.jpg".into(),
            byte_size: None,
            width: None,
            height: None,
            url: None,
            thumbnail_url: None,
            source: Some(MediaUrl("https://scontent.fbcdn.net/photo.jpg".into())),
            external_only: false,
        });
        row
    };
    sync_history(&pool, &key, &conn, PEER, &[media(1), media(2)])
        .await
        .unwrap();
    sync_history(&pool, &key, &conn, PEER, &[placeholder])
        .await
        .unwrap();
    let page = history(&pool, &key, &conn, PEER, None, 20).await.unwrap();
    assert_eq!(page.items.len(), 2);
    for row in page.items {
        assert_eq!(row.direction, MessageDirection::Inbound);
        assert_eq!(row.delivery_status, MessageDeliveryStatus::Sent);
        assert!(row.attachments.is_empty());
        if row.external_message_id == "mid-1" {
            assert!(row.text.is_empty());
        } else {
            assert_eq!(row.text, full.text);
        }
    }
}

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn rolling_window_survives_restart_and_same_account_reauthorization() {
    let pool = connect().await;
    let key = crypto();
    let conn = instagram_account(&pool, ConnectionState::PendingVerification).await;
    let messages: Vec<_> = (1..=25).map(|i| message(&conn, i)).collect();
    for snapshot in [&messages[..20], &messages[5..], &messages[5..]] {
        sync_history(&pool, &key, &conn, PEER, snapshot)
            .await
            .unwrap();
    }

    let mut tx = pool.begin().await.unwrap();
    ChatConnectionStore::rotate_instagram_accounts_within_tx(
        &mut tx,
        conn.workspace_id,
        std::slice::from_ref(&conn.provider_account_id),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert!(
        sync_history(&pool, &key, &conn, PEER, &[message(&conn, 26)])
            .await
            .is_err()
    );
    pool.close().await;

    let pool = connect().await;
    let key = crypto();
    let reconnected = ChatConnectionStore::new(pool.clone())
        .get_by_id(conn.workspace_id, conn.connection_id)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(conn.auth_generation, reconnected.auth_generation);
    assert!(
        sync_recent(&pool, &key, &conn, &[message(&conn, 27)])
            .await
            .is_err()
    );
    assert!(
        history(&pool, &key, &conn, PEER, None, 20)
            .await
            .unwrap()
            .items
            .is_empty()
    );
    let mut cursor = None::<String>;
    let mut stored = BTreeMap::new();
    for expected in [7, 7, 7, 4] {
        let page = history(&pool, &key, &reconnected, PEER, cursor.as_deref(), 7)
            .await
            .unwrap();
        assert_eq!(page.items.len(), expected);
        assert_eq!(page.has_more, expected == 7);
        assert_eq!(page.next_cursor.is_some(), page.has_more);
        cursor = page.next_cursor;
        for row in page.items {
            assert!(stored.insert(row.external_message_id, row.text).is_none());
        }
    }
    for row in messages {
        assert_eq!(stored.get(&row.external_message_id), Some(&row.text));
    }
    let other = instagram_account(&pool, ConnectionState::Connected).await;
    for (account, thread) in [(&other, PEER), (&reconnected, "987654321")] {
        assert!(
            history(&pool, &key, account, thread, None, 20)
                .await
                .unwrap()
                .items
                .is_empty()
        );
    }
}

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn webhook_and_remote_replays_cannot_resurrect_unsent_messages() {
    let pool = connect().await;
    let key = crypto();
    let conn = instagram_account(&pool, ConnectionState::Connected).await;
    let event = |index, kind| {
        let row = message(&conn, index);
        NormalizedWebhookEvent {
            event_id: Uuid::new_v4().to_string(),
            event_ms: Some(1_767_225_600_000),
            channel: Some(conn.channel),
            provider: conn.provider,
            provider_account_id: Some(conn.provider_account_id.clone()),
            external_thread_key: Some(PEER.into()),
            external_message_id: Some(row.external_message_id),
            message_preview: (kind == Kind::MessageReceived).then_some(row.text),
            interaction: None,
            attachments: Vec::new(),
            sender_name: None,
            kind,
        }
    };
    let mut tx = pool.begin().await.unwrap();
    for delivery in [
        event(1, Kind::MessageReceived),
        event(1, Kind::MessageReceived),
        event(2, Kind::MessageDeleted),
        event(2, Kind::MessageReceived),
        event(3, Kind::MessageReceived),
    ] {
        let replayed_after_unsend = delivery.external_message_id.as_deref() == Some("mid-2")
            && delivery.kind == Kind::MessageReceived;
        assert_eq!(
            save_event(&mut tx, &key, &conn, &delivery).await.unwrap(),
            !replayed_after_unsend
        );
    }
    tx.commit().await.unwrap();
    let before = history(&pool, &key, &conn, PEER, None, 20).await.unwrap();
    assert_eq!(before.items.len(), 2);
    assert_eq!(history_epoch(&pool, &conn, PEER).await.unwrap(), 1);
    assert!(before.items.iter().any(|row| row.text == "fixture 正文 3"));

    let mut tx = pool.begin().await.unwrap();
    save_event(&mut tx, &key, &conn, &event(1, Kind::MessageDeleted))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let stale: Vec<_> = (1..=3).map(|i| message(&conn, i)).collect();
    assert!(!sync_recent(&pool, &key, &conn, &stale).await.unwrap());
    sync_history(&pool, &key, &conn, PEER, &stale)
        .await
        .unwrap();
    let after = history(&pool, &key, &conn, PEER, None, 20).await.unwrap();
    assert_eq!(after.items.len(), 1);
    assert_eq!(after.items[0].text, "fixture 正文 3");
    assert_eq!(history_epoch(&pool, &conn, PEER).await.unwrap(), 2);
    let mut partial = message(&conn, 3);
    partial.text.clear();
    sync_history(&pool, &key, &conn, PEER, &[partial])
        .await
        .unwrap();
    assert_eq!(
        history(&pool, &key, &conn, PEER, None, 20)
            .await
            .unwrap()
            .items[0]
            .text,
        "fixture 正文 3"
    );
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE deleted AND sealed_message IS NULL),
                count(*) FILTER (WHERE sealed_message LIKE '%fixture 正文%')
         FROM facai.chat_instagram_history WHERE workspace_id=$1 AND connection_id=$2",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(counts, (3, 2, 0));

    // A signed message can arrive after the operator loaded an older page.
    // The head stays unchanged, so clients need the epoch to restart paging.
    let mut late = event(4, Kind::MessageReceived);
    late.event_ms = Some(1_767_225_599_000);
    for _ in 0..2 {
        let mut tx = pool.begin().await.unwrap();
        assert!(save_event(&mut tx, &key, &conn, &late).await.unwrap());
        tx.commit().await.unwrap();
        let head = history(&pool, &key, &conn, PEER, None, 1).await.unwrap();
        assert_eq!(head.items[0].external_message_id, "mid-3");
        assert_eq!(history_epoch(&pool, &conn, PEER).await.unwrap(), 3);
        let older = history(&pool, &key, &conn, PEER, head.next_cursor.as_deref(), 1)
            .await
            .unwrap();
        assert_eq!(older.items[0].external_message_id, "mid-4");
    }
}

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn recent_snapshots_fill_only_missing_messages_and_never_open_a_reply_window() {
    let pool = connect().await;
    let key = crypto();
    let conn = instagram_account(&pool, ConnectionState::PendingVerification).await;
    let mut batch = Vec::new();
    for peer in 1..=10 {
        for n in 0..20 {
            let mut row = message(&conn, n);
            row.external_thread_key = peer.to_string();
            if n == 0 {
                row.text.clear();
            } else if n == 1 {
                row.direction = MessageDirection::System;
            }
            batch.push(row);
        }
    }
    let mut reversed = batch.clone();
    reversed.reverse();
    let (a, b) = tokio::join!(
        sync_recent(&pool, &key, &conn, &batch),
        sync_recent(&pool, &key, &conn, &reversed)
    );
    assert_ne!(a.unwrap(), b.unwrap());
    assert!(!sync_recent(&pool, &key, &conn, &batch).await.unwrap());
    let current = ChatConnectionStore::new(pool.clone())
        .get_by_id(conn.workspace_id, conn.connection_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.change_revision, conn.change_revision + 1);
    let page = history(&pool, &key, &conn, "1", None, 20).await.unwrap();
    assert_eq!(page.items.len(), 18);
    assert_eq!(history_epoch(&pool, &conn, "1").await.unwrap(), 18);
    assert!(
        page.items
            .iter()
            .all(|m| !m.can_quote && m.external_thread_key == "1")
    );
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.chat_delivery_watermarks WHERE workspace_id=$1 AND connection_id=$2"
    ).bind(conn.workspace_id).bind(conn.connection_id).fetch_one(&pool).await.unwrap();
    assert_eq!(count, 0);

    let mut edit = batch[2].clone();
    edit.sent_at.clear();
    edit.text = "完整详情".into();
    sync_history(&pool, &key, &conn, "1", &[edit])
        .await
        .unwrap();
    assert!(!sync_recent(&pool, &key, &conn, &batch).await.unwrap());
    let page = history(&pool, &key, &conn, "1", None, 20).await.unwrap();
    let corrected = page
        .items
        .iter()
        .find(|m| m.external_message_id == "mid-2")
        .unwrap();
    assert_eq!(corrected.text, "完整详情");
    assert_eq!(history_epoch(&pool, &conn, "1").await.unwrap(), 18);
    assert_eq!(
        chrono::DateTime::parse_from_rfc3339(&corrected.sent_at)
            .unwrap()
            .timestamp(),
        1767225600
    );
    // Normal appends keep the loaded pages. A late insertion behind the
    // first page and an unsend of that same message must each change epoch.
    let mut incoming = message(&conn, 21);
    incoming.external_thread_key = "1".into();
    sync_history(&pool, &key, &conn, "1", &[incoming])
        .await
        .unwrap();
    assert_eq!(history_epoch(&pool, &conn, "1").await.unwrap(), 18);
    let mut missed = message(&conn, 22);
    missed.external_thread_key = "1".into();
    missed.sent_at = "2025-12-31T23:59:59Z".into();
    assert!(
        sync_recent(&pool, &key, &conn, std::slice::from_ref(&missed))
            .await
            .unwrap()
    );
    assert_eq!(history_epoch(&pool, &conn, "1").await.unwrap(), 19);
    missed.deleted = true;
    sync_history(&pool, &key, &conn, "1", &[missed])
        .await
        .unwrap();
    assert_eq!(history_epoch(&pool, &conn, "1").await.unwrap(), 20);
    assert_eq!(history_epoch(&pool, &conn, "2").await.unwrap(), 18);
    batch.push(message(&conn, 30));
    assert!(sync_recent(&pool, &key, &conn, &batch).await.is_err());
    let mut foreign = message(&conn, 31);
    foreign.connection_id = Uuid::new_v4();
    assert!(
        sync_recent(&pool, &key, &conn, &[message(&conn, 32), foreign])
            .await
            .is_err()
    );
    assert!(
        history(&pool, &key, &conn, PEER, None, 20)
            .await
            .unwrap()
            .items
            .is_empty()
    );
}
