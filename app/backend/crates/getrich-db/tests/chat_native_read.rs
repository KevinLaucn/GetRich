//! Mark-read never clears messages newer than the acknowledged visible message.
//! Requires a fresh isolated migrated PostgreSQL database.
use getrich_core::chat::{AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState};
use getrich_db::{
    chat::{ChatConnectionStore, ChatMessageStore, UpsertChatConnection},
    pool::open_url_pool,
};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires isolated migrated GETRICH_CHAT_CORE_TEST_DB_URL"]
async fn native_read_ack_preserves_new_arrivals_and_scope() {
    let url = std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").expect("isolated fixture");
    let pool = open_url_pool(&url, 4).await.unwrap();
    let connections = ChatConnectionStore::new(pool.clone());
    let ws = connections.studio_workspace_id().await.unwrap().unwrap();
    let account = Uuid::new_v4().to_string();
    let conn = connections
        .upsert(&UpsertChatConnection {
            workspace_id: ws,
            account_subject: None,
            channel: ChatChannel::Website,
            provider: ChatProviderKind::NativeWebsite,
            provider_integration_ref: "native-read-fixture",
            provider_account_id: &account,
            native_account_ref: None,
            display_name: "Native mark read fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        })
        .await
        .unwrap();
    let messages = ChatMessageStore::new(pool);
    let (conversation, first, _) = messages
        .append_visitor_first_message(
            ws,
            conn.connection_id,
            "first-visitor",
            None,
            "First incoming",
            "first",
            conn.auth_generation,
        )
        .await
        .unwrap();
    let (second, _) = messages
        .append_idempotent(
            ws,
            conversation.id,
            conn.connection_id,
            "visitor",
            "visitor",
            "Second incoming",
            "second",
            conn.auth_generation,
        )
        .await
        .unwrap();
    assert_eq!(
        1,
        messages
            .mark_website_read(
                ws,
                conn.connection_id,
                conversation.id,
                conn.auth_generation,
                first.id
            )
            .await
            .unwrap()
    );
    assert_eq!(
        0,
        messages
            .mark_website_read(
                ws,
                conn.connection_id,
                conversation.id,
                conn.auth_generation,
                second.id
            )
            .await
            .unwrap()
    );
    let (third, _) = messages
        .append_idempotent(
            ws,
            conversation.id,
            conn.connection_id,
            "visitor",
            "visitor",
            "Third incoming",
            "third",
            conn.auth_generation,
        )
        .await
        .unwrap();
    assert_eq!(
        1,
        messages
            .mark_website_read(
                ws,
                conn.connection_id,
                conversation.id,
                conn.auth_generation,
                first.id
            )
            .await
            .unwrap()
    );
    assert!(
        messages
            .mark_website_read(
                ws,
                conn.connection_id,
                Uuid::new_v4(),
                conn.auth_generation,
                third.id
            )
            .await
            .is_err()
    );
    assert!(
        messages
            .mark_website_read(
                ws,
                conn.connection_id,
                conversation.id,
                Uuid::new_v4(),
                third.id
            )
            .await
            .is_err()
    );
    assert_eq!(
        0,
        messages
            .mark_website_read(
                ws,
                conn.connection_id,
                conversation.id,
                conn.auth_generation,
                third.id
            )
            .await
            .unwrap()
    );
}
