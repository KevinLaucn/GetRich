use super::*;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatProviderAdapter, ChatProviderKind,
    ConnectionState, MessageDeliveryStatus, ProviderAuthContext, SendMessageCommand,
    chat_provider_policy,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[test]
fn empty_facebook_exchange_cannot_reach_the_next_step() {
    assert!(
        serde_json::from_str::<facebook::FacebookTokenResponse>(
            r#"{"access_token":"   ","token_type":"bearer"}"#
        )
        .is_err()
    );
}

async fn read_request(socket: &mut tokio::net::TcpStream) -> String {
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
    String::from_utf8(request).unwrap()
}

async fn write_json(socket: &mut tokio::net::TcpStream, status: u16, payload: &str) {
    let response = format!(
        "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        payload.len(),
        payload
    );
    socket.write_all(response.as_bytes()).await.unwrap();
}

pub(super) async fn graph_fixture<const N: usize>(
    responses: [&'static str; N],
) -> (String, tokio::task::JoinHandle<Vec<String>>) {
    graph_status_fixture(responses.map(|body| (200, body))).await
}

async fn graph_status_fixture<const N: usize>(
    responses: [(u16, &'static str); N],
) -> (String, tokio::task::JoinHandle<Vec<String>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let fixture = tokio::spawn(async move {
        let mut requests = Vec::new();
        for (status, payload) in responses {
            let (mut socket, _) = listener.accept().await.unwrap();
            requests.push(read_request(&mut socket).await);
            write_json(&mut socket, status, payload).await;
        }
        requests
    });
    (base, fixture)
}

#[tokio::test]
async fn oauth_exchange_diagnostics_include_only_stage_and_numeric_failure_data() {
    use super::oauth::Exchange;
    use getrich_core::chat::ChatCoreError;
    use std::sync::{Arc, Mutex};
    use tracing::{Event, Metadata, Subscriber, span};

    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<String>>>);
    impl Subscriber for Capture {
        fn enabled(&self, meta: &Metadata<'_>) -> bool {
            meta.level() == &tracing::Level::ERROR && meta.target().ends_with("meta::oauth")
        }
        fn new_span(&self, _: &span::Attributes<'_>) -> span::Id {
            span::Id::from_u64(1)
        }
        fn record(&self, _: &span::Id, _: &span::Record<'_>) {}
        fn record_follows_from(&self, _: &span::Id, _: &span::Id) {}
        fn enter(&self, _: &span::Id) {}
        fn exit(&self, _: &span::Id) {}
        fn event(&self, event: &Event<'_>) {
            let mut fields = Vec::new();
            event.record(
                &mut |field: &tracing::field::Field, value: &dyn std::fmt::Debug| {
                    fields.push(format!("{}={value:?}", field.name()));
                },
            );
            self.0.lock().unwrap().push(fields.join(" "));
        }
    }
    let capture = Capture::default();
    let _guard = tracing::subscriber::set_default(capture.clone());
    let (base, fixture) = graph_status_fixture([
        (400, r#"{"error":{"code":190,"error_subcode":460,"message":"sensitive-error","fbtrace_id":"sensitive-trace"}}"#),
        (503, "sensitive-body"),
        (400, r#"{"error":{"code":10,"message":"sensitive-content"}}"#),
        (200, r#"{"access_token":"sensitive-success"}"#),
    ]).await;
    let http = client::build_meta_http_client().unwrap();
    let fb = || Exchange::FacebookCode {
        redirect_uri: "https://example.test/facebook/oauth/callback",
        code: "sensitive-code",
    };
    let long = Exchange::FacebookLongLived {
        short_token: "sensitive-short",
    };
    let ig = Exchange::InstagramBisu {
        redirect_uri: "https://example.test/instagram/oauth/callback",
        code: "sensitive-ig",
    };
    assert!(matches!(
        fb().run(&http, &base, "123", "sensitive-secret").await,
        Err(ChatCoreError::Unauthorized)
    ));
    assert!(matches!(
        long.run(&http, &base, "123", "sensitive-secret").await,
        Err(ChatCoreError::UncertainDelivery)
    ));
    assert!(matches!(
        ig.run(&http, &base, "123", "sensitive-secret").await,
        Err(ChatCoreError::PermissionDenied)
    ));
    assert!(
        fb().run(&http, &base, "123", "sensitive-secret")
            .await
            .is_ok()
    );
    let requests = fixture.await.unwrap();
    assert!(requests[0].contains(
        "redirect_uri=https%3A%2F%2Fexample.test%2Ffacebook%2Foauth%2Fcallback&code=sensitive-code"
    ));
    assert!(requests[1].contains("grant_type=fb_exchange_token&fb_exchange_token=sensitive-short"));
    assert!(requests[2].contains(
        "redirect_uri=https%3A%2F%2Fexample.test%2Finstagram%2Foauth%2Fcallback&code=sensitive-ig"
    ));

    // Keep a local listener open with no responder to exercise the HTTP timeout.
    let hanging = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", hanging.local_addr().unwrap());
    let impatient = crate::http_client_builder()
        .no_proxy()
        .timeout(std::time::Duration::from_millis(100))
        .build()
        .unwrap();
    assert!(
        fb().run(&impatient, &origin, "123", "sensitive-secret")
            .await
            .is_err()
    );
    use crate::threads::{ExchangeError, exchange_at};
    let short = (200, r#"{"user_id":123,"access_token":"sensitive-short"}"#);
    let denied = (
        400,
        r#"{"error":{"code":190,"error_subcode":460,"message":"sensitive-error"}}"#,
    );
    let (base, replies) = graph_status_fixture([
        denied,
        short,
        (200, r#"{"access_token":"","expires_in":123}"#),
        short,
        (200, r#"{"access_token":"sensitive-long","expires_in":123}"#),
        (200, r#"{"id":"456","username":"sensitive-name"}"#),
    ])
    .await;
    for expected in [
        ExchangeError::Code,
        ExchangeError::LongLived,
        ExchangeError::Profile,
    ] {
        let result = exchange_at(
            &http,
            &base,
            "123",
            "sensitive-secret",
            "https://example.test/threads",
            "sensitive-code",
        )
        .await;
        assert_eq!(result.err(), Some(expected));
    }
    assert_eq!(replies.await.unwrap().len(), 6);
    let records = capture.0.lock().unwrap();
    assert_eq!(records.len(), 7);
    for (record, expected) in records.iter().zip([
        r#"channel="facebook" step="code_exchange" category="provider_error" http_status=400 meta_code=190 meta_subcode=460"#,
        r#"channel="facebook" step="long_lived_exchange" category="invalid_response" http_status=503"#,
        r#"channel="instagram" step="bisu_exchange" category="provider_error" http_status=400 meta_code=10"#,
        r#"channel="facebook" step="code_exchange" category="timeout""#,
        r#"channel="threads" step="code_exchange" category="provider_error" http_status=400 meta_code=190 meta_subcode=460"#,
        r#"channel="threads" step="long_lived_exchange" category="invalid_token_response""#,
        r#"channel="threads" step="profile" category="invalid_identity""#,
    ]) {
        assert_eq!(record, &format!("message=Meta OAuth exchange failed {expected}"));
    }
}

fn meta_connection(channel: ChatChannel) -> ChannelConnection {
    let now = chrono::Utc::now();
    ChannelConnection {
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
        change_revision: 0,
        capabilities: chat_provider_policy(ChatProviderKind::Meta, channel)
            .unwrap()
            .capabilities,
        created_at: now,
        updated_at: now,
    }
}

#[tokio::test]
async fn instagram_history_skips_invalid_ids_without_faking_an_empty_page() {
    let lookup =
        r#"{"data":[{"id":"thread","participants":{"data":[{"id":"100"},{"id":"200"}]}}]}"#;
    let (base, fixture) = graph_fixture([
        lookup,
        r#"{"messages":{"data":[
            {"from":{"id":"200"},"message":"missing ID"},
            {"id":"  ","message":"blank ID"},
            {"id":"ok","from":{"id":"200"},"message":"hello"}
        ]}}"#,
        lookup,
        r#"{"messages":{"data":[{"id":"","message":"missing ID"}]}}"#,
    ])
    .await;
    let adapter = MetaInstagramChatAdapter::new(Some(base)).unwrap();
    let connection = meta_connection(ChatChannel::Instagram);
    let auth = ProviderAuthContext {
        access_token: "fixture".to_owned(),
        secondary_secret: None,
    };
    let read = || adapter.list_messages(&auth, &connection, "200", None, 20);
    let page = read().await.unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].text, "hello");
    assert!(matches!(
        read().await,
        Err(getrich_core::chat::ChatCoreError::UpstreamUnavailable)
    ));
    fixture.await.unwrap();
}

#[tokio::test]
async fn instagram_repair_includes_trusted_media_and_falls_back_to_text() {
    let (base, fixture) = graph_status_fixture([
        (200, r#"{"data":[{"id":"thread","updated_time":"2026-12-26T12:00:00Z",
            "participants":{"data":[{"id":"100"},{"id":"200"}]},"messages":{"data":[
            {"id":"photo","from":{"id":"200"},"attachments":{"data":[{"image_data":{"url":"https://scontent.fbcdn.net/image?private=fixture"}}]}},
            {"id":"other","from":{"id":"300"},"attachments":{"data":[{"image_data":{"url":"https://scontent.fbcdn.net/image"}}]}},
            {"id":"external","from":{"id":"200"},"attachments":{"data":[{"image_data":{"url":"https://example.invalid/photo"}}]}}
        ]}}]}"#),
        (400, r#"{"error":{"code":100}}"#),
        (200, r#"{"data":[{"id":"thread","updated_time":"2026-12-26T12:00:00Z",
            "participants":{"data":[{"id":"100"},{"id":"200"}]},"messages":{"data":[
            {"id":"plain","from":{"id":"200"},"message":"hello"}
        ]}}]}"#),
        (429, r#"{"error":{"code":4}}"#),
    ]).await;
    let adapter = MetaInstagramChatAdapter::new(Some(base)).unwrap();
    let connection = meta_connection(ChatChannel::Instagram);
    let auth = ProviderAuthContext {
        access_token: "fixture".to_owned(),
        secondary_secret: None,
    };
    let read = || {
        adapter.recent_messages(
            &auth,
            &connection,
            Some("same"),
            chrono::DateTime::UNIX_EPOCH,
            true,
        )
    };
    let (items, _) = read().await.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].external_message_id, "photo");
    assert!(items[0].attachments[0].source.is_some());
    assert!(
        !serde_json::to_string(&items[0])
            .unwrap()
            .contains("private=fixture")
    );
    let (items, _) = read().await.unwrap();
    assert_eq!(items[0].text, "hello");
    assert!(matches!(
        read().await,
        Err(getrich_core::chat::ChatCoreError::RateLimited)
    ));
    let requests = fixture.await.unwrap();
    for (index, request) in requests.iter().enumerate() {
        assert_eq!(request.contains("attachments"), index != 2);
        assert!(request.contains("after=same"));
    }
}

async fn run_peer_identity_roundtrip(channel: ChatChannel) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let fixture = tokio::spawn(async move {
        for (step, payload) in [
            (
                0,
                r#"{"data":[{"id":"missing"},{"id":"not_ours","participants":{"data":[{"id":"999"},{"id":"200"}]}},{"id":"group","participants":{"data":[{"id":"100"},{"id":"201"},{"id":"202"}]}},{"id":"bad","participants":{"data":[{}]}},{"id":"t_graph_id","updated_time":"2026-12-26T12:00:00Z","participants":{"data":[{"id":"100","name":"Account"},{"id":"200","name":"Visitor","username":"visitor"}]},"messages":{"data":[]}}],"paging":{"next":"ignored","cursors":{"after":"next"}}}"#,
            ),
            (
                1,
                r#"{"data":[{"id":"t_graph_id","participants":{"data":[{"id":"100"},{"id":"200"}]}}]}"#,
            ),
            (
                2,
                if channel == ChatChannel::Instagram {
                    r#"{"messages":{"data":[{"id":"m1","message":"hello","reply_to":{"mid":"m0"},"attachments":{"data":[{"mime_type":"image/png","image_data":{"url":"https://scontent.fbcdn.net/photo?token=private","width":320,"height":240}}]},"created_time":"2026-12-26T12:00:00Z","from":{"id":"200"}},{"id":"system","message":"unverified body","from":{"id":"999"}},{"id":"unsupported","message":"","is_unsupported":true,"from":{"id":"200"}}],"paging":{"next":"ignored","cursors":{"after":"old-id-only"}}}}"#
                } else {
                    r#"{"data":[{"id":"m1","message":"hello","reply_to":{"mid":"m0"},"attachments":{"data":[{"mime_type":"image/png","image_data":{"url":"https://scontent.fbcdn.net/photo?token=private","width":320,"height":240}}]},"created_time":"2026-12-26T12:00:00Z","from":{"id":"200"}},{"id":"system","message":"unverified body","from":{"id":"999"}},{"id":"unsupported","message":"","is_unsupported":true,"from":{"id":"200"}}]}"#
                },
            ),
            (
                3,
                r#"{"data":[{"id":"t_graph_id","participants":{"data":[{"id":"100"},{"id":"200"}]}}]}"#,
            ),
            (4, r#"{"recipient_id":"200","message_id":"m2"}"#),
            (
                6,
                r#"{"data":[{"id":"t_graph_id","participants":{"data":[{"id":"100"},{"id":"200"}]}}]}"#,
            ),
            (7, r#"{"recipient_id":"200","message_id":"m3"}"#),
            (8, r#"{"recipient_id":"200"}"#),
            (11, r#"{"recipient_id":"201"}"#),
            (12, r#"{"error":{"code":190}}"#),
            (
                9,
                r#"{"data":[{"id":"t_graph_id","participants":{"data":[{"id":"100"},{"id":"200"}]}}]}"#,
            ),
            (
                10,
                if channel == ChatChannel::Instagram {
                    r#"{"name":"Ada Li","username":"ada","profile_pic":"https://example.invalid/profile"}"#
                } else {
                    r#"{"id":"200","first_name":"Ada","last_name":"Li","profile_pic":"https://example.invalid/profile"}"#
                },
            ),
            (
                5,
                r#"{"data":[{"id":"other_account","participants":{"data":[{"id":"999"},{"id":"777"}]}}]}"#,
            ),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = read_request(&mut socket).await;
            let line = req.lines().next().unwrap();
            if channel == ChatChannel::Instagram {
                assert!(line.contains("/v27.0/"));
            }
            match step {
                0 => assert!(line.contains("/100/conversations?")),
                1 => {
                    assert!(line.contains("/100/conversations?"));
                    assert!(line.contains("user_id=200"));
                }
                2 => {
                    assert!(line.contains("attachments"));
                    assert!(line.contains("reply_to"));
                    assert!(line.contains("is_unsupported"));
                    if channel == ChatChannel::Instagram {
                        assert!(line.contains("/t_graph_id?"));
                        assert!(line.contains("messages.limit%2810%29"));
                    } else {
                        assert!(line.contains("/t_graph_id/messages?"));
                    }
                }
                10 => {
                    assert!(line.starts_with("GET /v27.0/200?"));
                    let fields = if channel == ChatChannel::Instagram {
                        "fields=name%2Cusername%2Cprofile_pic"
                    } else {
                        "fields=id%2Cfirst_name%2Clast_name%2Cprofile_pic"
                    };
                    assert!(line.contains(fields));
                    assert!(!line.contains("access_token"));
                }
                3 | 6 | 9 => {
                    assert!(line.contains("/100/conversations?") && line.contains("user_id=200"));
                }
                4 | 7 => {
                    assert!(line.starts_with("POST ") && line.contains("/100/messages "));
                    let content = req.split_once("\r\n\r\n").unwrap().1;
                    let data: serde_json::Value = serde_json::from_str(content).unwrap();
                    assert_eq!(data["recipient"]["id"], "200");
                    assert_eq!(
                        data.get("messaging_type").is_some(),
                        channel == ChatChannel::Facebook
                    );
                    if step == 4 {
                        assert!(data.get("reply_to").is_none());
                        assert_eq!(data["message"]["text"], "reply");
                    } else {
                        assert!(line.contains("/v27.0/"));
                        assert_eq!(data["reply_to"], serde_json::json!({"mid":"m1"}));
                        assert_eq!(
                            data["message"],
                            serde_json::json!({"attachment":{"type":"image","payload":{"url":"https://example.invalid/photo"}}})
                        );
                    }
                }
                8 | 11 | 12 => {
                    assert!(line.starts_with("POST ") && line.contains("/100/messages "));
                    assert!(!line.contains("access_token"));
                    let data: serde_json::Value =
                        serde_json::from_str(req.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(
                        data,
                        serde_json::json!({"recipient":{"id":"200"},"sender_action":"mark_seen"})
                    );
                }
                5 => assert!(line.contains("/100/conversations?") && line.contains("user_id=777")),
                _ => unreachable!(),
            }
            write_json(&mut socket, if step == 12 { 400 } else { 200 }, payload).await;
        }
    });
    let adapter: Box<dyn ChatProviderAdapter> = match channel {
        ChatChannel::Facebook => Box::new(MetaFacebookChatAdapter::new(Some(base)).unwrap()),
        ChatChannel::Instagram => Box::new(MetaInstagramChatAdapter::new(Some(base)).unwrap()),
        _ => unreachable!(),
    };
    let connection = meta_connection(channel);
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
    assert_eq!(list.items.len(), 1);
    assert_eq!(list.next_cursor.as_deref(), Some("next"));
    assert_eq!(list.items[0].external_thread_key, "200");
    let messages = adapter
        .list_messages(&auth, &connection, "200", None, 10)
        .await
        .unwrap();
    assert_eq!(messages.items[0].external_thread_key, "200");
    assert_eq!(messages.items[0].text, "hello");
    assert_eq!(
        messages.items[0]
            .interaction
            .as_ref()
            .unwrap()
            .reply_to_external_message_id
            .as_deref(),
        Some("m0")
    );
    assert_eq!(messages.items[0].attachments[0].media_type, "image/png");
    assert_eq!(messages.items[0].attachments[0].width, Some(320));
    assert_eq!(messages.items[0].attachments[0].height, Some(240));
    assert!(messages.items[0].attachments[0].source.is_some());
    assert!(
        !serde_json::to_string(&messages.items[0])
            .unwrap()
            .contains("token=private")
    );
    assert_eq!(
        messages.items[1].direction,
        getrich_core::chat::MessageDirection::System
    );
    assert!(!messages.items[1].text.contains("unverified body"));
    assert!(messages.items[1].sent_at.is_empty());
    assert_eq!(messages.items[2].text, "平台不支持显示此消息内容");
    assert!(!messages.has_more && messages.next_cursor.is_none());
    let receipt = adapter
        .send_message(
            &auth,
            &connection,
            &SendMessageCommand {
                interaction: None,
                attachment: None,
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
    let image = adapter
        .send_message(
            &auth,
            &connection,
            &SendMessageCommand {
                interaction: getrich_core::chat::ChatInteraction::inbound(Some("m1".into()), None),
                connection_id: connection.connection_id,
                external_thread_key: "200".into(),
                text: String::new(),
                idempotency_key: "fixture-image".into(),
                attachment: Some(getrich_core::chat::SendAttachment {
                    id: uuid::Uuid::new_v4(),
                    kind: "image",
                    source: Some(getrich_core::chat::MediaUrl(
                        "https://example.invalid/photo".into(),
                    )),
                }),
            },
        )
        .await
        .unwrap();
    assert_eq!(image.external_message_id.as_deref(), Some("m3"));
    assert!(connection.capabilities.mark_seen);
    assert!(adapter.mark_seen(&auth, &connection, "200").await.unwrap());
    assert!(matches!(
        adapter.mark_seen(&auth, &connection, "200").await,
        Err(getrich_core::chat::ChatCoreError::UpstreamUnavailable)
    ));
    assert!(matches!(
        adapter.mark_seen(&auth, &connection, "200").await,
        Err(getrich_core::chat::ChatCoreError::Unauthorized)
    ));
    let profile = adapter
        .participant_profile(&auth, &connection, "200", None)
        .await
        .unwrap();
    assert_eq!(profile.external_id, "200");
    assert_eq!(profile.display_name.as_deref(), Some("Ada Li"));
    assert_eq!(
        profile.username.as_deref(),
        (channel == ChatChannel::Instagram).then_some("ada")
    );
    assert!(profile.avatar_url.is_none());
    let rejected = adapter
        .send_message(
            &auth,
            &connection,
            &SendMessageCommand {
                interaction: None,
                attachment: None,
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
fn invalid_conversations_never_look_like_an_empty_inbox() {
    use getrich_core::chat::ChatCoreError;
    let project = |_: u64| Err(ChatCoreError::InvalidTarget);
    assert!(
        client::conversation_items(vec![], project)
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        client::conversation_items(vec![serde_json::json!("bad")], project),
        Err(ChatCoreError::UpstreamUnavailable)
    ));
    assert!(matches!(
        client::conversation_items(vec![serde_json::json!(1)], project),
        Err(ChatCoreError::InvalidTarget)
    ));
}

#[test]
fn quick_reply_wire_format_and_channel_envelope() {
    let command = SendMessageCommand {
        interaction: Some(
            serde_json::from_value(serde_json::json!({
                "quickReplies":[{"title":"继续","payload":"next"}]
            }))
            .unwrap(),
        ),
        connection_id: uuid::Uuid::new_v4(),
        external_thread_key: "200".into(),
        text: "继续吗".into(),
        idempotency_key: uuid::Uuid::new_v4().to_string(),
        attachment: None,
    };
    for instagram in [true, false] {
        let body = super::client::send_body(&command, instagram).unwrap();
        assert_eq!(body.get("messaging_type").is_none(), instagram);
        assert_eq!(
            body["message"],
            serde_json::json!({"text":"继续吗","quick_replies":[
                {"content_type":"text","title":"继续","payload":"next"}
            ]})
        );
    }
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
        "1234",
        "https://example.test/callback",
        "state",
    ))
    .unwrap();
    let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(url.host_str(), Some("www.facebook.com"));
    assert_eq!(url.path(), "/dialog/oauth");
    assert_eq!(params["config_id"], "1234");
    assert_eq!(params["client_id"], "app");
    assert_eq!(params["redirect_uri"], "https://example.test/callback");
    assert_eq!(params["state"], "state");
    assert_eq!(params["response_type"], "code");
    assert_eq!(params["prompt"], "login");
    for legacy in ["force_reauth", "enable_fb_login", "scope"] {
        assert!(!params.contains_key(legacy));
    }
    for config in [None, Some("5555")] {
        let url = reqwest::Url::parse(&facebook::build_facebook_oauth_url(
            "app",
            config,
            "https://example.test/facebook",
            "state",
        ))
        .unwrap();
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(params.get("config_id").map(|id| id.as_ref()), config);
        assert_eq!(params.contains_key("scope"), config.is_none());
    }
    let encoded =
        client::graph_object_url("https://example.test", "opaque+/id=", Some("messages")).unwrap();
    assert_eq!(encoded.path_segments().unwrap().count(), 3);
    assert!(encoded.as_str().contains("opaque+%2Fid="));
}
