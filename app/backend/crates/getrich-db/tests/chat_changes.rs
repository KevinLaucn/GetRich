//! Run only on the disposable Chat Core fixture with the application role.
use getrich_core::chat::{
    AuthorizationState, ChatChannel, ChatMessage, ChatProviderKind, ConnectionState,
    MessageDeliveryStatus as Status, MessageDirection, MessageVisibility, NormalizedWebhookEvent,
    NormalizedWebhookEventKind as Kind,
};
use getrich_db::{
    chat::{ChatConnectionStore, UpsertChatConnection, changes},
    pool::open_url_pool,
};
use uuid::Uuid;

#[path = "chat_changes/instagram.rs"]
mod instagram;

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn receipts_reconcile_out_of_order_and_never_cross_identity() {
    let pool = open_url_pool(&std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").unwrap(), 3)
        .await
        .unwrap();
    let store = ChatConnectionStore::new(pool.clone());
    let ws = store.studio_workspace_id().await.unwrap().unwrap();
    let mut conn = store
        .upsert(&UpsertChatConnection {
            workspace_id: ws,
            account_subject: None,
            channel: ChatChannel::Facebook,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-facebook",
            provider_account_id: &Uuid::new_v4().to_string(),
            native_account_ref: None,
            display_name: "Delivery fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        })
        .await
        .unwrap();
    let id = conn.connection_id;
    let generation = conn.auth_generation;
    let event = |kind, mid: Option<&str>| NormalizedWebhookEvent {
        event_ms: None,
        interaction: None,
        provider: ChatProviderKind::Meta,
        channel: Some(ChatChannel::Facebook),
        provider_account_id: Some(conn.provider_account_id.clone()),
        event_id: Uuid::new_v4().to_string(),
        external_thread_key: Some("peer".into()),
        external_message_id: mid.map(str::to_owned),
        sender_name: None,
        message_preview: None,
        attachments: Vec::new(),
        kind,
    };
    let message = |mid: &str, direction, seconds| ChatMessage {
        echo: false,
        can_quote: false,
        interaction: None,
        connection_id: id,
        message_id: None,
        external_thread_key: "peer".into(),
        external_message_id: mid.into(),
        channel: ChatChannel::Facebook,
        provider: ChatProviderKind::Meta,
        direction,
        visibility: MessageVisibility::Public,
        text: "sample".into(),
        deleted: false,
        delivery_status: Status::Sent,
        sent_at: format!("2026-01-01T00:00:{seconds:02}Z"),
        attachments: vec![],
    };
    let mut tx = pool.begin().await.unwrap();
    changes::apply_event(
        &mut tx,
        ws,
        id,
        generation,
        &event(Kind::MessageDeleted, Some("old")),
    )
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(
        store
            .get_by_id(ws, id)
            .await
            .unwrap()
            .unwrap()
            .change_revision,
        0
    );

    let mut tx = pool.begin().await.unwrap();
    for status in [Status::Read, Status::Failed, Status::Sent, Status::Sent] {
        changes::apply_event(
            &mut tx,
            ws,
            id,
            generation,
            &event(Kind::MessageDeliveryUpdated(status), Some("new")),
        )
        .await
        .unwrap();
    }
    let now = chrono::Utc::now().timestamp_millis();
    for expected in [true, false] {
        let mut incoming = event(Kind::MessageReceived, Some("incoming"));
        incoming.event_ms = Some(if expected { now - 86_400_001 } else { now });
        assert_eq!(
            changes::apply_event(&mut tx, ws, id, generation, &incoming)
                .await
                .unwrap(),
            expected
        );
    }
    // First echo adds evidence, repeated echo, failure and late watermark add none.
    for through_ms in [1767225601000, 1767225600000] {
        changes::apply_event(
            &mut tx,
            ws,
            id,
            generation,
            &event(
                Kind::DeliveryWatermark {
                    status: Status::Delivered,
                    through_ms,
                },
                None,
            ),
        )
        .await
        .unwrap();
    }
    changes::apply_event(
        &mut tx,
        ws,
        id,
        generation,
        &event(Kind::MessageDeleted, Some("deleted")),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        store
            .get_by_id(ws, id)
            .await
            .unwrap()
            .unwrap()
            .change_revision,
        5
    );
    assert_eq!(
        changes::window(&pool, &conn, "peer").await.unwrap().state,
        getrich_core::chat::ReplyWindowState::Closed
    );
    changes::inbound_time(&pool, (ws, id, generation), "peer", now)
        .await
        .unwrap();
    assert_eq!(
        changes::window(&pool, &conn, "peer").await.unwrap().state,
        getrich_core::chat::ReplyWindowState::Open
    );
    let mut rows = vec![
        message("old", MessageDirection::Outbound, 1),
        message("new", MessageDirection::Outbound, 2),
        message("incoming", MessageDirection::Inbound, 1),
        message("deleted", MessageDirection::Inbound, 1),
        message("after", MessageDirection::Outbound, 3),
    ];
    rows[0].sent_at = "2026-01-01T00:00:01+0000".into();
    let mut other = rows.clone();
    changes::merge_history(&pool, &conn, "peer", &mut rows)
        .await
        .unwrap();
    assert_eq!(rows[0].delivery_status, Status::Delivered);
    assert!(!rows[0].deleted);
    assert_eq!(rows[1].delivery_status, Status::Read);
    assert!(rows[1].echo);
    assert!(!rows[2].echo);
    assert_eq!(rows[2].delivery_status, Status::Sent);
    assert!(rows[3].deleted && rows[3].text.is_empty());
    assert_eq!(rows[4].delivery_status, Status::Sent);
    assert!(rows[1].can_quote);
    assert!(
        changes::check_target(&pool, &conn, "peer", "new")
            .await
            .unwrap()
    );
    assert!(
        !changes::check_target(&pool, &conn, "peer", "deleted")
            .await
            .unwrap()
    );
    assert!(
        !changes::check_target(&pool, &conn, "other-thread", "new")
            .await
            .unwrap()
    );
    // A deletion observed by history first must also retire the R2 pointer,
    // even if no subsequent webhook is delivered.
    let file = Uuid::new_v4();
    sqlx::query("INSERT INTO facai.chat_attachments(workspace_id,connection_id,auth_generation,id,thread_key,
        object_key,filename,media_type,expires_at,remote_mid_hash,content_sha,archive_scope)
        SELECT workspace_id,connection_id,auth_generation,$2,'peer','fixture','a.txt','text/plain',
        'infinity',sha256(convert_to('new','UTF8')),repeat('a',64),media_scope FROM facai.chat_connections
        WHERE connection_id=$1").bind(id).bind(file).execute(&pool).await.unwrap();
    rows[1].deleted = true;
    changes::merge_history(&pool, &conn, "peer", &mut rows)
        .await
        .unwrap();
    assert!(!rows[1].can_quote && !rows[1].echo);
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT retiring AND expires_at<=now() FROM facai.chat_attachments WHERE id=$1"
        )
        .bind(file)
        .fetch_one(&pool)
        .await
        .unwrap()
    );
    assert!(
        !changes::check_target(&pool, &conn, "peer", "new")
            .await
            .unwrap()
    );
    changes::merge_history(&pool, &conn, "different", &mut other)
        .await
        .unwrap();
    conn.auth_generation = Uuid::new_v4();
    changes::merge_history(&pool, &conn, "peer", &mut other)
        .await
        .unwrap();
    assert!(
        other
            .iter()
            .all(|m| m.delivery_status == Status::Sent && !m.deleted)
    );
}
