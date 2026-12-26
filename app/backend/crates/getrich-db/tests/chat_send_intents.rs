//! Isolated migrated PostgreSQL fixture; never use a production URL.
use getrich_core::chat::{
    AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState, MessageDeliveryStatus,
    SendMessageReceipt,
};
use getrich_db::{
    chat::{
        ChatConnectionStore, ChatSendClaim, ChatSendIntent, ChatSendIntentStore,
        UpsertChatConnection,
    },
    pool::open_url_pool,
};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn meta_send_intent_fences_duplicates_crashes_and_reauthorization() {
    let url = std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").expect("isolated fixture URL");
    let pool = open_url_pool(&url, 4).await.unwrap();
    let connections = ChatConnectionStore::new(pool.clone());
    let workspace_id = connections.studio_workspace_id().await.unwrap().unwrap();
    let account_id = Uuid::new_v4().to_string();
    let connection = connections
        .upsert(&UpsertChatConnection {
            workspace_id,
            account_subject: None,
            channel: ChatChannel::Facebook,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-send-fixture",
            provider_account_id: &account_id,
            native_account_ref: Some(&account_id),
            display_name: "Isolated send fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        })
        .await
        .unwrap();
    let digest = "a".repeat(64);
    let mut intent = ChatSendIntent {
        workspace_id,
        connection_id: connection.connection_id,
        auth_generation: connection.auth_generation,
        external_thread_key: "mock-peer",
        request_id: Uuid::new_v4(),
        content_digest: &digest,
    };
    let store = ChatSendIntentStore::new(pool.clone());
    // Parallel submit attempts; exactly one claim succeeds.
    let (first, second) = tokio::join!(store.claim(&intent), store.claim(&intent));
    assert!(matches!(
        (first.unwrap(), second.unwrap()),
        (ChatSendClaim::Claimed, ChatSendClaim::Uncertain)
            | (ChatSendClaim::Uncertain, ChatSendClaim::Claimed)
    ));
    // Simulate process death/restart before outcome persisted.
    let reopened = ChatSendIntentStore::new(pool.clone());
    assert!(matches!(
        reopened.claim(&intent).await.unwrap(),
        ChatSendClaim::Uncertain
    ));
    let receipt = SendMessageReceipt {
        external_thread_key: "mock-peer".into(),
        external_message_id: Some("mock-message".into()),
        delivery_status: MessageDeliveryStatus::Accepted,
    };
    assert!(store.finish(&intent, Some(&receipt), false).await.unwrap());
    assert!(!store.finish(&intent, None, true).await.unwrap());
    match store.claim(&intent).await.unwrap() {
        ChatSendClaim::Accepted(replayed) => {
            assert_eq!(replayed.external_message_id, receipt.external_message_id)
        }
        other => panic!("expected accepted receipt: {other:?}"),
    }
    let changed = "b".repeat(64);
    intent.content_digest = &changed;
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Conflict
    ));
    intent.content_digest = &digest;
    connections
        .rotate_auth_generation_for_integration(workspace_id, "meta-send-fixture")
        .await
        .unwrap();
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Conflict
    ));
    intent.auth_generation = connections
        .get_by_id(workspace_id, connection.connection_id)
        .await
        .unwrap()
        .unwrap()
        .auth_generation;
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Conflict
    ));
    intent.request_id = Uuid::new_v4();
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Claimed
    ));
    assert!(store.finish(&intent, None, false).await.unwrap());
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Uncertain
    ));
    let original = intent.request_id;
    let unresolved = store
        .find_unresolved(workspace_id, connection.connection_id, "mock-peer", &digest)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unresolved.request_id, original);
    assert_eq!(unresolved.status, "uncertain");
    let duplicate = ChatSendIntent {
        request_id: Uuid::new_v4(),
        ..intent
    };
    assert!(matches!(
        store.claim(&duplicate).await.unwrap(),
        ChatSendClaim::Uncertain
    ));
    // A different conversation or text can proceed, but no new key bypasses
    // same-thread uncertainty, even after a restart or authorization refresh.
    connections
        .rotate_auth_generation_for_integration(workspace_id, "meta-send-fixture")
        .await
        .unwrap();
    intent.auth_generation = connections
        .get_by_id(workspace_id, connection.connection_id)
        .await
        .unwrap()
        .unwrap()
        .auth_generation;
    let new_generation = ChatSendIntent {
        request_id: Uuid::new_v4(),
        ..intent
    };
    assert!(matches!(
        store.claim(&new_generation).await.unwrap(),
        ChatSendClaim::Uncertain
    ));
    assert!(
        !store
            .resolve_unconfirmed(
                workspace_id,
                connection.connection_id,
                "wrong-thread",
                original,
                &digest,
                "user_confirmed_not_sent"
            )
            .await
            .unwrap()
    );
    assert!(
        !store
            .resolve_unconfirmed(
                workspace_id,
                connection.connection_id,
                "mock-peer",
                original,
                &changed,
                "user_confirmed_not_sent"
            )
            .await
            .unwrap()
    );
    assert!(
        store
            .resolve_unconfirmed(
                workspace_id,
                connection.connection_id,
                "mock-peer",
                original,
                &digest,
                "user_confirmed_not_sent"
            )
            .await
            .unwrap()
    );
    assert!(
        store
            .find_unresolved(workspace_id, connection.connection_id, "mock-peer", &digest)
            .await
            .unwrap()
            .is_none()
    );
    // Explicit review is separate from a provider receipt; the old request is
    // terminal and a legitimate later identical text may use a new request.
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Conflict
    ));
    assert!(matches!(
        store.claim(&new_generation).await.unwrap(),
        ChatSendClaim::Claimed
    ));
    assert!(
        !store
            .resolve_unconfirmed(
                workspace_id,
                connection.connection_id,
                "mock-peer",
                new_generation.request_id,
                &digest,
                "user_confirmed_not_sent"
            )
            .await
            .unwrap()
    );
    assert!(store.finish(&new_generation, None, true).await.unwrap());
    assert!(matches!(
        store.claim(&new_generation).await.unwrap(),
        ChatSendClaim::Refused
    ));
    let fresh_a = ChatSendIntent {
        request_id: Uuid::new_v4(),
        ..intent
    };
    let fresh_b = ChatSendIntent {
        request_id: Uuid::new_v4(),
        ..intent
    };
    let (a, b) = tokio::join!(store.claim(&fresh_a), store.claim(&fresh_b));
    assert!(matches!(
        (a.unwrap(), b.unwrap()),
        (ChatSendClaim::Claimed, ChatSendClaim::Uncertain)
            | (ChatSendClaim::Uncertain, ChatSendClaim::Claimed)
    ));
    // A real authorization row can be enabled but pending webhook proof.
    let pending = connections
        .upsert(&UpsertChatConnection {
            workspace_id,
            account_subject: None,
            channel: ChatChannel::Facebook,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-send-fixture",
            provider_account_id: &account_id,
            native_account_ref: Some(&account_id),
            display_name: "Isolated send fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::PendingVerification,
        })
        .await
        .unwrap();
    intent.auth_generation = pending.auth_generation;
    intent.request_id = Uuid::new_v4();
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Conflict
    ));
}
