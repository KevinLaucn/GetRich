//! Disposable PostgreSQL fixture only. Run with an isolated migrated database
//! and getrich_mail_app role; never point this test at an existing deployment.
use getrich_core::chat::{AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState};
use getrich_db::chat::{
    ChatConnectionStore, ChatConversationStore, ChatMessageStore, ChatWebhookReceiptStore,
    UpsertChatConnection,
};
use getrich_db::pool::open_url_pool;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires an isolated migrated PostgreSQL database (GETRICH_CHAT_CORE_TEST_DB_URL)"]
async fn chat_scope_pagination_and_idempotency() {
    let url = std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").expect("isolated fixture URL");
    let pool = open_url_pool(&url, 6).await.unwrap();
    let ws: Uuid = sqlx::query_scalar("SELECT id FROM facai.workspaces WHERE slug = 'studio'")
        .fetch_one(&pool)
        .await
        .unwrap();
    let connections = ChatConnectionStore::new(pool.clone());
    let conversations = ChatConversationStore::new(pool.clone());
    let messages = ChatMessageStore::new(pool.clone());
    let receipts = ChatWebhookReceiptStore::new(pool.clone());
    let input = UpsertChatConnection {
        workspace_id: ws,
        account_subject: None,
        channel: ChatChannel::Website,
        provider: ChatProviderKind::NativeWebsite,
        provider_integration_ref: "native_website",
        provider_account_id: "first",
        native_account_ref: None,
        display_name: "Fixture",
        avatar_url: None,
        enabled: true,
        authorization_state: AuthorizationState::Authorized,
        connection_state: ConnectionState::Connected,
    };
    assert!(
        connections
            .upsert(&UpsertChatConnection {
                provider: ChatProviderKind::Meta,
                channel: ChatChannel::Website,
                provider_integration_ref: "meta-facebook",
                ..input.clone()
            })
            .await
            .is_err()
    );
    assert!(
        connections
            .upsert(&UpsertChatConnection {
                provider_integration_ref: "not-a-real-integration",
                ..input.clone()
            })
            .await
            .is_err()
    );
    // Historical SQL constraints allow an impossible pairing. Reading such a
    // row must fail closed, not reinterpret the provider or grant capabilities.
    let corrupt = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO facai.chat_connections (workspace_id,connection_id,provider,channel,
         provider_integration_ref,provider_account_id,display_name)
         VALUES ($1,$2,'meta','website','meta-facebook',$3,'Invalid fixture')",
    )
    .bind(ws)
    .bind(corrupt)
    .bind(corrupt.to_string())
    .execute(&pool)
    .await
    .unwrap();
    assert!(connections.get_by_id(ws, corrupt).await.is_err());
    sqlx::query("DELETE FROM facai.chat_connections WHERE workspace_id=$1 AND connection_id=$2")
        .bind(ws)
        .bind(corrupt)
        .execute(&pool)
        .await
        .unwrap();

    let first = connections.upsert(&input).await.unwrap();
    let identical = connections.upsert(&input).await.unwrap();
    assert_eq!(first.auth_generation, identical.auth_generation);
    assert_eq!(
        first.configuration_revision,
        identical.configuration_revision
    );
    let second = connections
        .upsert(&UpsertChatConnection {
            provider_account_id: "second",
            ..input.clone()
        })
        .await
        .unwrap();
    let send = || {
        messages.append_visitor_first_message(
            ws,
            first.connection_id,
            "fixture-visitor",
            Some("Visitor"),
            "hello",
            "same-key",
            first.auth_generation,
        )
    };
    let (left, right) = tokio::try_join!(send(), send()).unwrap();
    assert_eq!(left.0.id, right.0.id);
    assert_eq!(left.1.id, right.1.id);
    assert_ne!(left.2, right.2);
    let conv = left.0.id;
    let collision = messages
        .append_idempotent(
            ws,
            conv,
            first.connection_id,
            "visitor",
            "visitor",
            "changed",
            "same-key",
            first.auth_generation,
        )
        .await;
    assert!(matches!(collision, Err(sqlx::Error::Protocol(_))));
    let private = messages
        .append_idempotent(
            ws,
            conv,
            first.connection_id,
            "staff",
            "internal",
            "private",
            "same-key",
            first.auth_generation,
        )
        .await
        .unwrap();
    assert_ne!(left.1.id, private.0.id);
    assert!(
        messages
            .append_idempotent(
                ws,
                conv,
                second.connection_id,
                "staff",
                "visitor",
                "cross-scope",
                "other",
                second.auth_generation
            )
            .await
            .is_err()
    );
    assert!(
        messages
            .list_messages(ws, second.connection_id, conv, true, None, 100)
            .await
            .unwrap()
            .is_empty()
    );
    for index in 0..100 {
        messages
            .append_idempotent(
                ws,
                conv,
                first.connection_id,
                "visitor",
                "visitor",
                "new message",
                &format!("msg-{index}"),
                first.auth_generation,
            )
            .await
            .unwrap();
    }
    let page = messages
        .list_messages(ws, first.connection_id, conv, false, None, 100)
        .await
        .unwrap();
    assert_eq!(page.len(), 101);
    let before = Some((page[99].sent_at, page[99].id));
    let tail = messages
        .list_messages(ws, first.connection_id, conv, false, before, 100)
        .await
        .unwrap();
    assert_eq!(tail.len(), 1);
    assert_eq!(tail[0].id, left.1.id);
    assert!(page.iter().all(|message| message.visibility == "visitor"));
    let conv_row = conversations
        .get_website_conversation_by_id(ws, first.connection_id, conv)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(conv_row.unread_count, 101);
    assert!(
        conversations
            .list_website_conversations(ws, second.connection_id, false, None, 100)
            .await
            .unwrap()
            .is_empty()
    );
    let generation = Uuid::new_v4();
    assert!(
        receipts
            .record_idempotent("meta", generation, "event", Some("a"))
            .await
            .unwrap()
    );
    assert!(
        !receipts
            .record_idempotent("meta", generation, "event", Some("a"))
            .await
            .unwrap()
    );
    assert!(
        receipts
            .record_idempotent("meta", generation, "event", Some("b"))
            .await
            .unwrap()
    );
    assert!(
        receipts
            .record_idempotent("zernio", generation, "event", Some("a"))
            .await
            .unwrap()
    );
    // Reads now hold the same authorization fence as writes. A concurrent
    // revocation must wait; after it commits, the old generation cannot read.
    let mut reader = pool.begin().await.unwrap();
    ChatConversationStore::lock_native_connection(
        &mut reader,
        ws,
        first.connection_id,
        first.auth_generation,
    )
    .await
    .unwrap();
    let found = ChatConversationStore::find_by_visitor_token_within_tx(
        &mut reader,
        ws,
        first.connection_id,
        "fixture-visitor",
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(found.id, conv);
    let rows = ChatMessageStore::list_messages_within_tx(
        &mut reader,
        ws,
        first.connection_id,
        conv,
        false,
        None,
        5,
    )
    .await
    .unwrap();
    assert_eq!(rows.len(), 6);
    let mut revoker = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL lock_timeout = '100ms'")
        .execute(&mut *revoker)
        .await
        .unwrap();
    let blocked = sqlx::query("UPDATE facai.chat_connections SET enabled=false WHERE workspace_id=$1 AND connection_id=$2")
        .bind(ws).bind(first.connection_id).execute(&mut *revoker).await.unwrap_err();
    assert_eq!(
        blocked.as_database_error().unwrap().code().as_deref(),
        Some("55P03")
    );
    revoker.rollback().await.unwrap();
    reader.commit().await.unwrap();
    connections
        .set_enabled(ws, first.connection_id, false)
        .await
        .unwrap();
    assert!(send().await.is_err());
    let disabled = connections
        .get_by_id(ws, first.connection_id)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(disabled.auth_generation, first.auth_generation);
    let mut stale = pool.begin().await.unwrap();
    assert!(matches!(
        ChatConversationStore::lock_native_connection(
            &mut stale,
            ws,
            first.connection_id,
            first.auth_generation
        )
        .await,
        Err(sqlx::Error::RowNotFound)
    ));
    stale.rollback().await.unwrap();
}
