use super::*;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatProviderAdapter, ChatProviderKind,
    ConnectionState, MessageDeliveryStatus, ProviderAuthContext, SendMessageCommand,
    chat_provider_policy,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn run_peer_identity_roundtrip(channel: ChatChannel) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let fixture = tokio::spawn(async move {
        for (step, payload) in [
            (
                0,
                r#"{"data":[{"id":"t_graph_id","updated_time":"2026-12-26T12:00:00Z","participants":{"data":[{"id":"100","name":"Account"},{"id":"200","name":"Visitor","username":"visitor"}]},"messages":{"data":[]}}]}"#,
            ),
            (
                1,
                r#"{"data":[{"id":"t_graph_id","participants":{"data":[{"id":"100"},{"id":"200"}]}}]}"#,
            ),
            (
                2,
                if channel == ChatChannel::Instagram {
                    r#"{"messages":{"data":[{"id":"m1","message":"hello","created_time":"2026-12-26T12:00:00Z","from":{"id":"200"}},{"id":"system","message":"unverified body","from":{"id":"999"}}],"paging":{"next":"ignored","cursors":{"after":"old-id-only"}}}}"#
                } else {
                    r#"{"data":[{"id":"m1","message":"hello","created_time":"2026-12-26T12:00:00Z","from":{"id":"200"}},{"id":"system","message":"unverified body","from":{"id":"999"}}]}"#
                },
            ),
            (
                3,
                r#"{"data":[{"id":"t_graph_id","participants":{"data":[{"id":"100"},{"id":"200"}]}}]}"#,
            ),
            (4, r#"{"recipient_id":"200","message_id":"m2"}"#),
            (
                5,
                r#"{"data":[{"id":"other_account","participants":{"data":[{"id":"999"},{"id":"777"}]}}]}"#,
            ),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            loop {
                let mut buf = [0; 1024];
                let n = socket.read(&mut buf).await.unwrap();
                assert!(n > 0);
                request.extend_from_slice(&buf[..n]);
                if let Some(pos) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = std::str::from_utf8(&request[..pos]).unwrap();
                    let length = headers
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                        .map(|(_, val)| val.trim().parse::<usize>().unwrap())
                        .unwrap_or(0);
                    if request.len() >= pos + 4 + length {
                        break;
                    }
                }
            }
            let req = String::from_utf8(request).unwrap();
            let line = req.lines().next().unwrap();
            match step {
                0 => assert!(line.contains("/100/conversations?")),
                1 => {
                    assert!(line.contains("/100/conversations?"));
                    assert!(line.contains("user_id=200"));
                }
                2 => {
                    if channel == ChatChannel::Instagram {
                        assert!(line.contains("/t_graph_id?"));
                        assert!(line.contains("messages.limit%2810%29"));
                    } else {
                        assert!(line.contains("/t_graph_id/messages?"));
                    }
                }
                3 => {
                    assert!(line.contains("/100/conversations?") && line.contains("user_id=200"));
                }
                4 => {
                    assert!(line.starts_with("POST ") && line.contains("/100/messages "));
                    let content = req.split_once("\r\n\r\n").unwrap().1;
                    let data: serde_json::Value = serde_json::from_str(content).unwrap();
                    assert_eq!(data["recipient"]["id"], "200");
                    assert_eq!(data["message"]["text"], "reply");
                }
                5 => assert!(line.contains("/100/conversations?") && line.contains("user_id=777")),
                _ => unreachable!(),
            }
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let adapter: Box<dyn ChatProviderAdapter> = match channel {
        ChatChannel::Facebook => Box::new(MetaFacebookChatAdapter::new(Some(base)).unwrap()),
        ChatChannel::Instagram => Box::new(MetaInstagramChatAdapter::new(Some(base)).unwrap()),
        _ => unreachable!(),
    };
    let now = chrono::Utc::now();
    let connection = ChannelConnection {
        connection_id: uuid::Uuid::new_v4(),
        workspace_id: uuid::Uuid::new_v4(),
        account_subject: None,
        channel,
        provider: ChatProviderKind::Meta,
        provider_integration_ref: format!("meta-{}", channel.as_str()),
        provider_account_id: "100".to_owned(),
        native_account_ref: Some("100".to_owned()),
        display_name: "Account".to_owned(),
        avatar_url: None,
        enabled: true,
        authorization_state: AuthorizationState::Authorized,
        connection_state: ConnectionState::Connected,
        auth_generation: uuid::Uuid::new_v4(),
        configuration_revision: uuid::Uuid::new_v4(),
        capabilities: chat_provider_policy(ChatProviderKind::Meta, channel)
            .unwrap()
            .capabilities,
        created_at: now,
        updated_at: now,
    };
    let auth = ProviderAuthContext {
        access_token: "fixture".to_owned(),
        secondary_secret: None,
    };
    let archived = adapter
        .list_conversations(&auth, &connection, true, None, 10)
        .await
        .unwrap();
    assert!(archived.items.is_empty() && !archived.has_more);
    let list = adapter
        .list_conversations(&auth, &connection, false, None, 10)
        .await
        .unwrap();
    assert_eq!(list.items[0].external_thread_key, "200");
    let messages = adapter
        .list_messages(&auth, &connection, "200", None, 10)
        .await
        .unwrap();
    assert_eq!(messages.items[0].external_thread_key, "200");
    assert_eq!(messages.items[0].text, "hello");
    assert_eq!(
        messages.items[1].direction,
        getrich_core::chat::MessageDirection::System
    );
    assert!(!messages.items[1].text.contains("unverified body"));
    assert!(messages.items[1].sent_at.is_empty());
    assert!(!messages.has_more && messages.next_cursor.is_none());
    let receipt = adapter
        .send_message(
            &auth,
            &connection,
            &SendMessageCommand {
                connection_id: connection.connection_id,
                external_thread_key: "200".to_owned(),
                text: "reply".to_owned(),
                idempotency_key: "fixture-key".to_owned(),
            },
        )
        .await
        .unwrap();
    assert_eq!(receipt.external_thread_key, "200");
    assert_eq!(receipt.external_message_id.as_deref(), Some("m2"));
    assert_eq!(receipt.delivery_status, MessageDeliveryStatus::Accepted);
    let rejected = adapter
        .send_message(
            &auth,
            &connection,
            &SendMessageCommand {
                connection_id: connection.connection_id,
                external_thread_key: "777".to_owned(),
                text: "not a valid scoped peer".to_owned(),
                idempotency_key: "wrong-peer".to_owned(),
            },
        )
        .await;
    assert!(matches!(
        rejected,
        Err(getrich_core::chat::ChatCoreError::InvalidTarget)
    ));
    fixture.await.unwrap();
}

#[tokio::test]
async fn facebook_scoped_peer_identity_roundtrip() {
    run_peer_identity_roundtrip(ChatChannel::Facebook).await;
}
#[tokio::test]
async fn instagram_scoped_peer_identity_roundtrip() {
    run_peer_identity_roundtrip(ChatChannel::Instagram).await;
}

#[test]
fn pagination_and_oauth_contract_fail_closed() {
    use getrich_core::chat::ChatCoreError;
    assert!(matches!(
        client::validated_next_cursor(true, None, None),
        Err(ChatCoreError::UpstreamUnavailable)
    ));
    assert!(matches!(
        client::validated_next_cursor(true, Some("same".to_owned()), Some("same")),
        Err(ChatCoreError::UpstreamUnavailable)
    ));
    assert_eq!(
        client::validated_next_cursor(false, Some("unused".to_owned()), None).unwrap(),
        None
    );
    let url = reqwest::Url::parse(&instagram::build_instagram_oauth_url(
        "app",
        "https://example.test/callback",
        "state",
    ))
    .unwrap();
    let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(params.get("force_reauth").map(|s| s.as_ref()), Some("true"));
    assert_eq!(
        params.get("enable_fb_login").map(|s| s.as_ref()),
        Some("false")
    );
    let encoded =
        client::graph_object_url("https://example.test", "opaque+/id=", Some("messages")).unwrap();
    assert_eq!(encoded.path_segments().unwrap().count(), 3);
    assert!(encoded.as_str().contains("opaque+%2Fid="));
}
