//! Isolated migrated PostgreSQL fixture; never use a production URL.
use getrich_core::chat::{
    AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState, MessageDeliveryStatus,
    SendMessageReceipt,
};
use getrich_db::{
    chat::{
        ChatConnectionStore, ChatSendClaim, ChatSendIntent, ChatSendIntentStore,
        UpsertChatConnection, media,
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
            provider_integration_ref: "meta-facebook",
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
    // An outbound echo arrived before the provider's HTTP response. Keep the
    // uploaded file, even if that echo has an unusable or expired CDN URL.
    let original = Uuid::new_v4();
    let echo = Uuid::new_v4();
    let mid = vec![13u8; 32];
    sqlx::query("INSERT INTO facai.chat_attachments(workspace_id,connection_id,auth_generation,id,thread_key,
        object_key,filename,media_type,expires_at,remote_mid_hash,content_sha,retiring)
        VALUES ($1,$2,$3,$4,$5,'original','a.txt','text/plain',now()+interval '1 day',NULL,repeat('b',64),false),
               ($1,$2,$3,gen_random_uuid(),$5,'expired','a.txt','text/plain',now(),$6,NULL,true)")
        .bind(workspace_id).bind(connection.connection_id).bind(connection.auth_generation)
        .bind(original).bind(intent.external_thread_key).bind(&mid).execute(&pool).await.unwrap();
    // A deferred R2 DELETE cannot occupy the slot for a refreshed link or
    // prevent the send receipt from binding its original to the same part.
    let staged = media::for_read(&pool, &connection, original, None)
        .await
        .unwrap();
    let refreshed = media::remember(
        &pool,
        (
            workspace_id,
            connection.connection_id,
            connection.auth_generation,
        ),
        media::RemotePart {
            cloud_event_at: None,
            thread: intent.external_thread_key,
            mid: &mid,
            part: 0,
            id: echo,
            sealed: Some("synthetic-source"),
            meta: &staged.meta,
        },
    )
    .await
    .unwrap();
    assert_eq!(refreshed.meta.id, echo.to_string());
    let effects = getrich_db::chat::send_intents::ChatSendEffects {
        media: Some((original, mid.clone())),
        ..Default::default()
    };
    assert!(
        store
            .finish_with_effects(&intent, Some(&receipt), false, effects)
            .await
            .unwrap()
    );
    assert_eq!(
        sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM facai.chat_attachments WHERE connection_id=$1
        AND remote_mid_hash=$2 AND expires_at='infinity' AND NOT retiring"
        )
        .bind(connection.connection_id)
        .bind(mid)
        .fetch_one(&pool)
        .await
        .unwrap(),
        original
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT retiring AND expires_at<=now() FROM facai.chat_attachments WHERE id=$1"
        )
        .bind(echo)
        .fetch_one(&pool)
        .await
        .unwrap()
    );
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
        .rotate_auth_generation_for_integration(workspace_id, "meta-facebook")
        .await
        .unwrap();
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Conflict
    ));
    let reauthorized = connections
        .get_by_id(workspace_id, connection.connection_id)
        .await
        .unwrap()
        .unwrap();
    intent.auth_generation = reauthorized.auth_generation;
    assert!(
        media::for_read(&pool, &reauthorized, original, None)
            .await
            .is_ok(),
        "a same-account reauthorization must preserve the accepted attachment"
    );
    assert!(
        media::for_read(&pool, &connection, original, None)
            .await
            .is_err()
    );
    assert!(
        media::for_send(
            &pool,
            &reauthorized,
            "mock-peer",
            original,
            intent.request_id
        )
        .await
        .is_err()
    );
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
        .rotate_auth_generation_for_integration(workspace_id, "meta-facebook")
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
                &ChatSendIntent {
                    workspace_id,
                    connection_id: connection.connection_id,
                    auth_generation: intent.auth_generation,
                    external_thread_key: "wrong-thread",
                    request_id: original,
                    content_digest: &digest
                },
                "user_confirmed_not_sent"
            )
            .await
            .unwrap()
    );
    assert!(
        !store
            .resolve_unconfirmed(
                &ChatSendIntent {
                    workspace_id,
                    connection_id: connection.connection_id,
                    auth_generation: intent.auth_generation,
                    external_thread_key: "mock-peer",
                    request_id: original,
                    content_digest: &changed
                },
                "user_confirmed_not_sent"
            )
            .await
            .unwrap()
    );
    assert!(
        store
            .resolve_unconfirmed(
                &ChatSendIntent {
                    workspace_id,
                    connection_id: connection.connection_id,
                    auth_generation: intent.auth_generation,
                    external_thread_key: "mock-peer",
                    request_id: original,
                    content_digest: &digest
                },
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
                &ChatSendIntent {
                    workspace_id,
                    connection_id: connection.connection_id,
                    auth_generation: intent.auth_generation,
                    external_thread_key: "mock-peer",
                    request_id: new_generation.request_id,
                    content_digest: &digest
                },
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
            provider_integration_ref: "meta-facebook",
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

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn upstream_key_retry_requires_same_generation_and_policy() {
    let url = std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").expect("isolated fixture URL");
    let pool = open_url_pool(&url, 4).await.unwrap();
    let connections = ChatConnectionStore::new(pool.clone());
    let ws = connections.studio_workspace_id().await.unwrap().unwrap();
    let account = Uuid::new_v4().to_string();
    let connection = connections
        .upsert(&UpsertChatConnection {
            workspace_id: ws,
            account_subject: None,
            channel: ChatChannel::Facebook,
            provider: ChatProviderKind::Zernio,
            provider_integration_ref: "zernio",
            provider_account_id: &account,
            native_account_ref: None,
            display_name: "Upstream key fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        })
        .await
        .unwrap();
    let digest = "c".repeat(64);
    let store = ChatSendIntentStore::new(pool.clone());
    let intent = ChatSendIntent {
        workspace_id: ws,
        connection_id: connection.connection_id,
        auth_generation: connection.auth_generation,
        external_thread_key: "fixture-peer",
        request_id: Uuid::new_v4(),
        content_digest: &digest,
    };
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Claimed
    ));
    assert!(store.finish(&intent, None, false).await.unwrap());
    let (a, b) = tokio::join!(store.claim(&intent), store.claim(&intent));
    assert!(matches!(
        (a.unwrap(), b.unwrap()),
        (ChatSendClaim::Retrying, ChatSendClaim::Uncertain)
            | (ChatSendClaim::Uncertain, ChatSendClaim::Retrying)
    ));
    assert!(store.finish(&intent, None, false).await.unwrap());
    connections
        .rotate_auth_generation_for_integration(ws, "zernio")
        .await
        .unwrap();
    let current = connections
        .get_by_id(ws, connection.connection_id)
        .await
        .unwrap()
        .unwrap();
    let current_generation = ChatSendIntent {
        auth_generation: current.auth_generation,
        ..intent
    };
    assert!(matches!(
        store.claim(&current_generation).await.unwrap(),
        ChatSendClaim::Conflict
    ));
    let another = ChatSendIntent {
        request_id: Uuid::new_v4(),
        ..current_generation
    };
    assert!(matches!(
        store.claim(&another).await.unwrap(),
        ChatSendClaim::Uncertain
    ));
    assert!(
        !store
            .resolve_unconfirmed(
                &ChatSendIntent {
                    workspace_id: ws,
                    connection_id: connection.connection_id,
                    auth_generation: intent.auth_generation,
                    external_thread_key: "fixture-peer",
                    request_id: intent.request_id,
                    content_digest: &digest
                },
                "user_confirmed_not_sent"
            )
            .await
            .unwrap()
    );
    assert!(
        store
            .resolve_unconfirmed(
                &ChatSendIntent {
                    workspace_id: ws,
                    connection_id: connection.connection_id,
                    auth_generation: current.auth_generation,
                    external_thread_key: "fixture-peer",
                    request_id: intent.request_id,
                    content_digest: &digest
                },
                "user_confirmed_not_sent"
            )
            .await
            .unwrap()
    );
    assert!(matches!(
        store.claim(&another).await.unwrap(),
        ChatSendClaim::Claimed
    ));
    // Native messages have their own atomic idempotency mechanism and must not
    // be accepted into the external send intent path.
    let native = connections
        .upsert(&UpsertChatConnection {
            workspace_id: ws,
            account_subject: None,
            channel: ChatChannel::Website,
            provider: ChatProviderKind::NativeWebsite,
            provider_integration_ref: "native_website",
            provider_account_id: &account,
            native_account_ref: None,
            display_name: "Native fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        })
        .await
        .unwrap();
    let wrong = ChatSendIntent {
        connection_id: native.connection_id,
        auth_generation: native.auth_generation,
        request_id: Uuid::new_v4(),
        ..another
    };
    assert!(matches!(
        store.claim(&wrong).await.unwrap(),
        ChatSendClaim::Conflict
    ));
}
