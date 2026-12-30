use crate::gmail::mime::{
    OutboundAttachment, OutboundMimeSpec, build_outbound_mime, decode_base64url,
    parse_gmail_message,
};
use crate::gmail::oauth::{build_authorization_url, generate_pkce_challenge};
use crate::gmail::quota::{GmailQuotaLimiter, GmailQuotaMethod, GmailRequestPriority};
use crate::gmail::types::{
    GmailSettings, MessageHeader, MessagePart, MessagePartBody, MessageResource,
};
use std::time::Duration;

pub(super) fn sample_settings(base: Option<String>) -> GmailSettings {
    GmailSettings {
        client_id: "12345.apps.googleusercontent.com".to_string(),
        client_secret: "secret-xyz".to_string(),
        pubsub_project_id: Some("my-proj".to_string()),
        pubsub_topic: Some("gmail-events".to_string()),
        pubsub_subscription: None,
        pubsub_audience: Some("https://desk.example.test/webhooks/gmail/pubsub".to_string()),
        pubsub_service_account_email: None,
        base_url_override: base,
    }
}

#[test]
fn retry_after_accepts_all_http_date_formats_and_bounds_delays() {
    assert_eq!(super::parse_retry_after(" 0 "), Some(Duration::ZERO));
    assert_eq!(
        super::parse_retry_after("7200"),
        Some(Duration::from_secs(3600))
    );
    // Past HTTP dates are clamped to one second, rather than treated as a
    // malformed header and replaced by the provider-limit default.
    for past in [
        "Sun, 06 Nov 1994 08:49:37 GMT",
        "Sunday, 06-Nov-94 08:49:37 GMT",
        "Sun Nov  6 08:49:37 1994",
    ] {
        assert_eq!(
            super::parse_retry_after(past),
            Some(Duration::from_secs(1)),
            "{past}"
        );
    }
    assert_eq!(super::parse_retry_after("not a date"), None);
    let later = httpdate::fmt_http_date(std::time::SystemTime::now() + Duration::from_secs(7200));
    assert_eq!(
        super::parse_retry_after(&later),
        Some(Duration::from_secs(3600))
    );
}

#[tokio::test]
async fn gmail_empty_post_operations_send_explicit_content_length() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        for (path, body) in [
            (
                "/users/me/messages/msg/trash",
                r#"{"id":"msg","labelIds":["TRASH"]}"#,
            ),
            (
                "/users/me/messages/msg/untrash",
                r#"{"id":"msg","labelIds":["INBOX"]}"#,
            ),
            (
                "/users/me/threads/thr/trash",
                r#"{"id":"thr","messages":[]}"#,
            ),
            (
                "/users/me/threads/thr/untrash",
                r#"{"id":"thr","messages":[]}"#,
            ),
            ("/users/me/stop", "{}"),
        ] {
            let (mut peer, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            loop {
                let mut chunk = [0; 1024];
                let n = peer.read(&mut chunk).await.unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&chunk[..n]);
                if bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let request = String::from_utf8(bytes).unwrap();
            assert!(request.lines().next().unwrap().starts_with("POST "));
            assert!(request.lines().next().unwrap().contains(path));
            assert!(
                request.ends_with("\r\n\r\n"),
                "expected empty body for {path}"
            );
            let explicit_empty = request.lines().any(|line| {
                line.split_once(':').is_some_and(|(name, value)| {
                    name.eq_ignore_ascii_case("content-length") && value.trim() == "0"
                })
            });
            let response = if explicit_empty {
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
            } else {
                // Google's HTTP/1.1 edge rejects empty POST without a length.
                "HTTP/1.1 411 Length Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_owned()
            };
            peer.write_all(response.as_bytes()).await.unwrap();
        }
        let (mut peer, _) = listener.accept().await.unwrap();
        let mut bytes = Vec::new();
        loop {
            let mut chunk = [0; 1024];
            let n = peer.read(&mut chunk).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&chunk[..n]);
            if bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        peer.write_all(
            b"HTTP/1.1 411 Length Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
    });
    let settings = sample_settings(Some(origin));
    let client = super::GmailClient::new();
    let trash = client
        .trash_message(&settings, "fixture", "token", "msg")
        .await;
    let restore = client
        .untrash_message(&settings, "fixture", "token", "msg")
        .await;
    let thread_trash = client
        .trash_thread(&settings, "fixture", "token", "thr")
        .await;
    let thread_restore = client
        .untrash_thread(&settings, "fixture", "token", "thr")
        .await;
    let stop = client.stop_watch(&settings, "fixture", "token").await;
    let error = client
        .trash_message(&settings, "fixture", "token", "msg")
        .await
        .unwrap_err();
    server.await.unwrap();
    assert_eq!(trash.expect("message trash").label_ids, ["TRASH"]);
    assert_eq!(restore.expect("message restore").label_ids, ["INBOX"]);
    assert_eq!(thread_trash.expect("thread trash").id, "thr");
    assert_eq!(thread_restore.expect("thread restore").id, "thr");
    stop.expect("stop watch");
    assert_eq!(error.status, Some(411));
    assert_eq!(error.code, "provider_request_rejected");
    assert!(
        !error.is_retryable_read(),
        "a deterministic protocol rejection cannot recover by retrying identical requests"
    );
}

#[tokio::test]
async fn send_admitted_does_not_retry_or_redirect_and_preserves_uncertain_submission() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn read_request(peer: &mut tokio::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        let (header_end, content_length) = loop {
            if let Some(index) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let header_end = index + 4;
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                let length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                break (header_end, length);
            }
            let mut chunk = [0; 1024];
            let n = peer.read(&mut chunk).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&chunk[..n]);
        };
        while bytes.len() < header_end + content_length {
            let mut chunk = [0; 1024];
            let n = peer.read(&mut chunk).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&chunk[..n]);
        }
        String::from_utf8(bytes).unwrap()
    }

    let ok_body = r#"{"id":"sent-fixture","threadId":"thread-fixture"}"#;
    let success = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ok_body}",
        ok_body.len()
    );
    for draft_id in [None, Some("draft-fixture")] {
        for (status, thread_id) in [
            (Some(200), None),
            (Some(200), Some("thread-fixture")),
            (Some(307), None),
            (Some(503), None),
            (None, None),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let (done_tx, done_rx) = tokio::sync::oneshot::channel();
            let expected_path = if draft_id.is_some() {
                "/drafts/send"
            } else {
                "/messages/send"
            };
            let response = match status {
                Some(200) => Some(success.clone()),
                Some(307) => Some(format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: {origin}/unexpected-resubmit\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")),
                Some(503) => Some("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned()),
                None => None,
                _ => unreachable!(),
            };
            let second_response = success.clone();
            let server = tokio::spawn(async move {
                let (mut peer, _) = listener.accept().await.unwrap();
                let request = read_request(&mut peer).await;
                assert!(request.lines().next().unwrap().starts_with("POST "));
                assert!(request.lines().next().unwrap().contains(expected_path));
                assert!(request.contains(r#""raw":"fixture-mime""#));
                let (_, body) = request.split_once("\r\n\r\n").unwrap();
                let payload: serde_json::Value = serde_json::from_str(body).unwrap();
                let message = if draft_id.is_some() {
                    &payload["message"]
                } else {
                    &payload
                };
                assert_eq!(message["threadId"].as_str(), thread_id);
                if let Some(response) = response {
                    peer.write_all(response.as_bytes()).await.unwrap();
                }
                // EOF with no response represents an unknown submission outcome.
                drop(peer);
                tokio::select! {
                    biased;
                    second = listener.accept() => {
                        let (mut peer, _) = second.unwrap();
                        let _ = read_request(&mut peer).await;
                        peer.write_all(second_response.as_bytes()).await.unwrap();
                        2
                    }
                    _ = done_rx => 1,
                }
            });
            let client = super::GmailClient::new();
            let generation = client.admit_send("fixture").await.unwrap();
            let result = tokio::time::timeout(
                Duration::from_secs(5),
                client.send_admitted(
                    &sample_settings(Some(origin)),
                    "fixture",
                    "fixture-token",
                    draft_id,
                    "fixture-mime",
                    thread_id,
                    generation,
                ),
            )
            .await;
            let _ = done_tx.send(());
            assert_eq!(
                server.await.unwrap(),
                1,
                "draft={draft_id:?} status={status:?}"
            );
            let result = result.expect("bounded local test send");
            if status == Some(200) {
                assert_eq!(result.unwrap().id, "sent-fixture");
            } else {
                let err = result.unwrap_err();
                assert_eq!(err.status, status);
                assert!(err.uncertain_submission);
            }
        }
    }
}

#[tokio::test]
async fn gmail_http_429_accepts_obsolete_retry_after_date_and_sets_cooldown() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let date =
        (chrono::Utc::now() + chrono::Duration::seconds(300)).format("%A, %d-%b-%y %H:%M:%S GMT");
    let response = format!(
        "HTTP/1.1 429 Too Many Requests\r\nRetry-After: {date}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    let server = tokio::spawn(async move {
        let (mut peer, _) = listener.accept().await.unwrap();
        let mut received = Vec::new();
        while !received.windows(4).any(|w| w == b"\r\n\r\n") {
            let mut chunk = [0; 1024];
            let n = peer.read(&mut chunk).await.unwrap();
            assert!(n > 0);
            received.extend_from_slice(&chunk[..n]);
        }
        assert!(String::from_utf8_lossy(&received).contains("/users/me/profile"));
        peer.write_all(response.as_bytes()).await.unwrap();
    });
    let client = super::GmailClient::new();
    let err = client
        .get_profile(
            &sample_settings(Some(origin)),
            "mailbox",
            "fixture-token",
            GmailRequestPriority::Interactive,
        )
        .await
        .unwrap_err();
    server.await.unwrap();
    assert_eq!(err.status, Some(429));
    let delay = err.retry_after.expect("HTTP date parsed");
    assert!(delay >= Duration::from_secs(270) && delay <= Duration::from_secs(300));
    let cooldown = client.quota().cooldown_remaining("mailbox").await.unwrap();
    assert!(cooldown >= Duration::from_secs(260));
    assert!(client.admit_send("other-mailbox").await.is_ok());
}

#[test]
fn oauth_url_includes_pkce_offline_consent_and_required_scopes() {
    let settings = sample_settings(None);
    let pkce = generate_pkce_challenge();
    let url = build_authorization_url(
        &settings,
        "https://desk.example.test/api/integrations/gmail/callback",
        "state-abc",
        &pkce.code_challenge,
        Some("alice@example.com"),
    )
    .expect("build auth url");

    assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"));
    assert!(url.contains("access_type=offline"));
    assert!(url.contains("prompt=consent"));
    assert!(url.contains("code_challenge_method=S256"));
    assert!(url.contains("state=state-abc"));
    assert!(url.contains("login_hint=alice%40example.com"));
    assert!(url.contains("gmail.modify"));
    assert!(url.contains("gmail.settings.basic"));
}

#[test]
fn build_and_parse_outbound_mime_preserves_headers_cid_and_attachments() {
    let spec = OutboundMimeSpec {
        from_email: "alice@example.com".to_string(),
        from_name: Some("Alice 张".to_string()),
        to: vec![(Some("Bob".to_string()), "bob@example.com".to_string())],
        cc: vec![(None, "carol@example.com".to_string())],
        bcc: vec![(None, "secret@example.com".to_string())],
        reply_to: Some("reply@example.com".to_string()),
        subject: "测试订单 #1001".to_string(),
        body_html: "<p>Hello <img src=\"cid:logo1\"/></p>".to_string(),
        body_text: Some("Hello".to_string()),
        rfc_message_id: "msg-unique-123@getrich.mail".to_string(),
        in_reply_to: Some("prev-999@example.com".to_string()),
        references: Some("<root-1@example.com> <prev-999@example.com>".to_string()),
        attachments: vec![
            OutboundAttachment {
                filename: "logo.png".to_string(),
                content_type: "image/png".to_string(),
                bytes: b"\x89PNG\r\n\x1a\n".to_vec(),
                content_id: Some("logo1".to_string()),
                is_inline: true,
            },
            OutboundAttachment {
                filename: "invoice.pdf".to_string(),
                content_type: "application/pdf".to_string(),
                bytes: b"%PDF-1.4\n".to_vec(),
                content_id: None,
                is_inline: false,
            },
        ],
    };

    let (raw_bytes, b64) = build_outbound_mime(&spec).expect("build mime");
    let raw_str = String::from_utf8(raw_bytes.clone()).expect("utf8 mime");
    assert!(raw_str.contains("Message-ID: <msg-unique-123@getrich.mail>"));
    assert!(raw_str.contains("In-Reply-To: <prev-999@example.com>"));
    assert!(raw_str.contains("References: <root-1@example.com> <prev-999@example.com>"));
    assert!(raw_str.contains("To: \"Bob\" <bob@example.com>"));
    assert!(raw_str.contains("Cc: carol@example.com"));
    assert!(raw_str.contains("Bcc: secret@example.com"));
    assert!(raw_str.contains("Content-ID: <logo1>"));
    assert!(raw_str.contains("Content-Disposition: attachment; filename=\"invoice.pdf\""));

    let decoded = decode_base64url(&b64).expect("decode b64");
    assert_eq!(decoded, raw_bytes);
}

#[test]
fn parse_gmail_message_extracts_rfc_headers_and_labels() {
    use base64::Engine;
    let html_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("<p>Hi</p>");
    let msg = MessageResource {
        id: "gm-1".to_string(),
        thread_id: Some("th-1".to_string()),
        label_ids: vec![
            "INBOX".to_string(),
            "UNREAD".to_string(),
            "STARRED".to_string(),
        ],
        snippet: Some("Hi".to_string()),
        history_id: Some(42),
        internal_date: Some(1_700_000_000_000),
        size_estimate: Some(1024),
        raw: None,
        payload: Some(MessagePart {
            part_id: Some("0".to_string()),
            mime_type: Some("text/html".to_string()),
            filename: None,
            headers: vec![
                MessageHeader {
                    name: "Message-ID".to_string(),
                    value: "<abc-123@mail.gmail.com>".to_string(),
                },
                MessageHeader {
                    name: "From".to_string(),
                    value: "\"Sender\" <sender@example.com>".to_string(),
                },
                MessageHeader {
                    name: "Subject".to_string(),
                    value: "Order Update".to_string(),
                },
            ],
            body: Some(MessagePartBody {
                attachment_id: None,
                size: Some(9),
                data: Some(html_b64),
            }),
            parts: vec![],
        }),
    };

    let parsed = parse_gmail_message(&msg);
    assert_eq!(
        parsed.rfc_message_id.as_deref(),
        Some("abc-123@mail.gmail.com")
    );
    assert!(parsed.unread);
    assert!(parsed.starred);
    assert_eq!(parsed.body_html.as_deref(), Some("<p>Hi</p>"));
    assert_eq!(parsed.from[0].email, "sender@example.com");
}

#[tokio::test]
async fn quota_limiter_reserves_headroom_and_enforces_cooldown() {
    let limiter = GmailQuotaLimiter::new();
    limiter
        .acquire(
            "mb-1",
            GmailQuotaMethod::MessagesSend,
            GmailRequestPriority::Send,
        )
        .await;
    limiter
        .note_rate_limit("mb-1", Duration::from_millis(50))
        .await;
    let start = std::time::Instant::now();
    limiter
        .acquire(
            "mb-1",
            GmailQuotaMethod::MessagesGetFull,
            GmailRequestPriority::Interactive,
        )
        .await;
    assert!(start.elapsed() >= Duration::from_millis(40));
}

#[tokio::test]
async fn cooldown_gen_prevents_stale_success_from_clearing_newer_rate_limit() {
    let limiter = GmailQuotaLimiter::new();
    let gen_before = limiter
        .acquire(
            "mb-race",
            GmailQuotaMethod::MessagesGetMinimal,
            GmailRequestPriority::Interactive,
        )
        .await;
    limiter
        .note_rate_limit("mb-race", Duration::from_millis(80))
        .await;
    // Early request returning late 200 with stale gen_before must NOT clear newer 429 cooldown.
    limiter
        .clear_cooldown_if_unmodified("mb-race", gen_before)
        .await;
    let start = std::time::Instant::now();
    limiter
        .acquire(
            "mb-race",
            GmailQuotaMethod::MessagesGetMinimal,
            GmailRequestPriority::Interactive,
        )
        .await;
    assert!(start.elapsed() >= Duration::from_millis(60));
}

#[test]
fn utf8_truncation_handles_multibyte_chinese_without_panic() {
    let chinese = "邮件服务暂时不可用，请稍后重试：".repeat(30);
    let truncated = super::truncate_utf8(&chinese, 512);
    assert!(truncated.len() <= 512);
    assert!(std::str::from_utf8(truncated.as_bytes()).is_ok());
}

#[test]
fn dsn_parser_handles_partial_failure_transient_delay_and_missing_original_id() {
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    let dsn_body = "Reporting-MTA: dns; mail.example.test\r\n\
Original-Message-ID: <sent-123@example.test>\r\n\r\n\
Final-Recipient: rfc822; ok@example.test\r\n\
Action: delivered\r\n\
Status: 2.0.0\r\n\r\n\
Final-Recipient: rfc822; bounce@example.test\r\n\
Action: failed\r\n\
Status: 5.1.1\r\n\
Diagnostic-Code: smtp; 550 5.1.1 User unknown\r\n";

    let msg = MessageResource {
        id: "dsn-1".to_string(),
        thread_id: Some("th-dsn".to_string()),
        label_ids: vec!["INBOX".to_string()],
        snippet: None,
        history_id: None,
        internal_date: Some(1_700_000_000_000),
        size_estimate: None,
        raw: None,
        payload: Some(MessagePart {
            part_id: None,
            mime_type: Some("multipart/report".to_string()),
            filename: None,
            headers: vec![MessageHeader {
                name: "Content-Type".to_string(),
                value: "multipart/report; report-type=delivery-status; boundary=b1".to_string(),
            }],
            body: None,
            parts: vec![MessagePart {
                part_id: Some("1".to_string()),
                mime_type: Some("message/delivery-status".to_string()),
                filename: None,
                headers: vec![],
                body: Some(MessagePartBody {
                    attachment_id: None,
                    size: Some(dsn_body.len() as i64),
                    data: Some(URL_SAFE_NO_PAD.encode(dsn_body.as_bytes())),
                }),
                parts: vec![],
            }],
        }),
    };

    let report = super::parse_dsn_message(&msg).expect("parsed dsn");
    assert!(!report.ambiguous);
    assert_eq!(
        report.original_rfc_message_id.as_deref(),
        Some("sent-123@example.test")
    );
    assert_eq!(report.recipients.len(), 1);
    assert_eq!(
        report.recipients[0].final_recipient.as_deref(),
        Some("bounce@example.test")
    );
    assert_eq!(report.recipients[0].smtp_code, Some(550));
    assert_eq!(
        report.recipients[0].failure_kind,
        super::DsnFailureKind::Permanent
    );

    // Ambiguous DSN missing Original-Message-ID
    let ambiguous_body = "Final-Recipient: rfc822; delay@example.test\r\n\
Action: delayed\r\n\
Status: 4.4.1\r\n";
    let mut msg2 = msg.clone();
    msg2.payload.as_mut().unwrap().parts[0]
        .body
        .as_mut()
        .unwrap()
        .data = Some(URL_SAFE_NO_PAD.encode(ambiguous_body.as_bytes()));
    let report2 = super::parse_dsn_message(&msg2).expect("parsed ambiguous dsn");
    assert!(report2.ambiguous);
    assert_eq!(
        report2.recipients[0].failure_kind,
        super::DsnFailureKind::Transient
    );
    assert_eq!(report2.recipients[0].smtp_code, Some(451));
}

#[tokio::test]
async fn gmail_long_cooldown_does_not_block_healthy_mailbox_admission() {
    let client = crate::gmail::GmailClient::new();
    client
        .quota()
        .note_rate_limit("slow", Duration::from_secs(300))
        .await;
    let started = std::time::Instant::now();
    let delay = client.admit_send("slow").await.unwrap_err();
    assert!(delay > Duration::from_secs(290));
    assert!(client.admit_send("healthy").await.is_ok());
    let settings = sample_settings(Some("http://127.0.0.1:1".to_owned()));
    let err = client
        .get_profile(
            &settings,
            "slow",
            "fixture",
            GmailRequestPriority::Interactive,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err.kind,
        crate::gmail::types::GmailErrorKind::RateLimited
    ));
    assert!(err.retry_after.unwrap() > Duration::from_secs(290));
    // No request to the deliberately unreachable endpoint occurred.
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[test]
fn mime_decodes_multibyte_and_legacy_charsets_and_malformed_declarations() {
    use crate::gmail::types::{MessageHeader, MessagePart, MessagePartBody, MessageResource};
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    let make_msg = |content_type: &str, raw: &[u8]| -> MessageResource {
        MessageResource {
            id: "m1".to_string(),
            thread_id: Some("t1".to_string()),
            label_ids: vec!["INBOX".to_string()],
            snippet: None,
            history_id: Some(1),
            internal_date: Some(1_700_000_000_000),
            size_estimate: None,
            payload: Some(MessagePart {
                part_id: Some("0".to_string()),
                mime_type: Some("text/plain".to_string()),
                filename: None,
                headers: vec![MessageHeader {
                    name: "Content-Type".to_string(),
                    value: content_type.to_string(),
                }],
                body: Some(MessagePartBody {
                    attachment_id: None,
                    size: Some(raw.len() as i64),
                    data: Some(URL_SAFE_NO_PAD.encode(raw)),
                }),
                parts: Vec::new(),
            }),
            raw: None,
        }
    };

    // 1. UTF-8
    let utf8_parsed = crate::gmail::mime::parse_gmail_message(&make_msg(
        "text/plain; charset=utf-8",
        "你好世界 €".as_bytes(),
    ));
    assert_eq!(utf8_parsed.body_text.as_deref(), Some("你好世界 €"));

    // 2. GBK / GB2312
    let (gbk_bytes, _, _) = encoding_rs::GBK.encode("搞钱办邮件测试");
    let gbk_parsed = crate::gmail::mime::parse_gmail_message(&make_msg(
        "text/plain; charset=\"gb2312\"",
        &gbk_bytes,
    ));
    assert_eq!(gbk_parsed.body_text.as_deref(), Some("搞钱办邮件测试"));

    // 3. GB18030
    let (gb18030_bytes, _, _) = encoding_rs::GB18030.encode("简体中文€扩展");
    let gb18030_parsed = crate::gmail::mime::parse_gmail_message(&make_msg(
        "text/plain; charset=GB18030",
        &gb18030_bytes,
    ));
    assert_eq!(gb18030_parsed.body_text.as_deref(), Some("简体中文€扩展"));

    // 4. Big5
    let (big5_bytes, _, _) = encoding_rs::BIG5.encode("繁體中文測試");
    let big5_parsed = crate::gmail::mime::parse_gmail_message(&make_msg(
        "text/plain; charset='big5'",
        &big5_bytes,
    ));
    assert_eq!(big5_parsed.body_text.as_deref(), Some("繁體中文測試"));

    // 5. Windows-1252
    let cp1252_parsed = crate::gmail::mime::parse_gmail_message(&make_msg(
        "text/plain; charset=windows-1252",
        &[0x80, 0x20, 0x43, 0x61, 0x66, 0xE9],
    ));
    assert_eq!(cp1252_parsed.body_text.as_deref(), Some("€ Café"));

    // 6. ISO-8859-1
    let latin1_parsed = crate::gmail::mime::parse_gmail_message(&make_msg(
        "text/plain; charset=iso-8859-1",
        &[0x43, 0x61, 0x66, 0xE9],
    ));
    assert_eq!(latin1_parsed.body_text.as_deref(), Some("Café"));

    // 7. Shift-JIS
    let (sjis_bytes, _, _) = encoding_rs::SHIFT_JIS.encode("日本語テスト");
    let sjis_parsed = crate::gmail::mime::parse_gmail_message(&make_msg(
        "text/plain; charset=shift_jis",
        &sjis_bytes,
    ));
    assert_eq!(sjis_parsed.body_text.as_deref(), Some("日本語テスト"));

    // 8. Malformed / unknown charset declaration falls back cleanly to UTF-8
    let malformed_parsed = crate::gmail::mime::parse_gmail_message(&make_msg(
        "text/plain; charset=\"bogus-charset-999\"",
        "正常回退UTF8".as_bytes(),
    ));
    assert_eq!(malformed_parsed.body_text.as_deref(), Some("正常回退UTF8"));
}

#[tokio::test]
async fn external_text_body_restores_bytes_and_charset_or_reports_failure() {
    use std::io::{Read, Write};
    for (valid, related) in [(true, false), (false, false), (true, true), (false, true)] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let task = std::thread::spawn(move || {
            let (mut peer, _) = listener.accept().unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut received = Vec::new();
            while !received.windows(4).any(|w| w == b"\r\n\r\n") {
                let mut buffer = [0_u8; 1024];
                let size = peer.read(&mut buffer).unwrap();
                assert!(size > 0);
                received.extend_from_slice(&buffer[..size]);
            }
            assert!(String::from_utf8_lossy(&received).contains("/messages/m1/attachments/a1"));
            let json = if valid {
                r#"{"size":4,"data":"Q2Fm6Q"}"#
            } else {
                r#"{"size":4,"data":"%%%"}"#
            };
            write!(peer, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", json.len(), json).unwrap();
        });
        let mut msg = MessageResource {
            id: "m1".into(),
            thread_id: Some("t1".into()),
            label_ids: vec!["INBOX".into()],
            snippet: None,
            history_id: Some(1),
            internal_date: Some(1),
            size_estimate: None,
            raw: None,
            payload: Some(MessagePart {
                part_id: Some("0".into()),
                mime_type: Some("text/plain".into()),
                filename: None,
                headers: vec![MessageHeader {
                    name: "Content-Type".into(),
                    value: "text/plain; charset=iso-8859-1".into(),
                }],
                body: Some(MessagePartBody {
                    attachment_id: Some("a1".into()),
                    size: Some(4),
                    data: None,
                }),
                parts: vec![],
            }),
        };
        if related {
            let mut root = msg.payload.take().unwrap();
            root.headers.push(MessageHeader {
                name: "Content-ID".into(),
                value: "<main-body>".into(),
            });
            msg.payload = Some(MessagePart {
                part_id: None,
                mime_type: Some("multipart/related".into()),
                filename: None,
                headers: vec![MessageHeader {
                    name: "Content-Type".into(),
                    value: "multipart/related; start=\"<main-body>\"".into(),
                }],
                body: None,
                parts: vec![root],
            });
        }
        assert_eq!(parse_gmail_message(&msg).external_body_parts.len(), 1);
        let client = super::GmailClient::new();
        let res = client
            .hydrate_external_body(
                &sample_settings(Some(origin)),
                "fixture",
                "fixture",
                &mut msg,
                GmailRequestPriority::Interactive,
            )
            .await;
        task.join().unwrap();
        if valid {
            res.unwrap();
            let parsed = parse_gmail_message(&msg);
            assert_eq!(parsed.body_text.as_deref(), Some("Café"));
            assert!(parsed.external_body_parts.is_empty());
            assert!(parsed.attachments.is_empty());
        } else {
            assert!(res.is_err());
            let parsed = parse_gmail_message(&msg);
            assert!(parsed.body_text.is_none());
            assert_eq!(parsed.external_body_parts.len(), 1);
        }
    }
}

#[test]
fn outbound_mime_folds_long_headers_without_changing_values() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let subject = format!("{} {}", "跨境订单 😀 ".repeat(30), "A".repeat(200));
    let sender_name = "凯文, \"印刷\" ☀ ".repeat(12);
    let recipients = (0..50)
        .map(|i| {
            (
                Some(format!("Contact {i}, region")),
                format!("recipient{i}@example.test"),
            )
        })
        .collect::<Vec<_>>();
    let references = (0..100)
        .map(|i| format!("<message-{i}@example.test>"))
        .collect::<Vec<_>>()
        .join(" ");
    let filename = format!("{}.pdf", "设计稿".repeat(20));
    let spec = OutboundMimeSpec {
        from_email: "sender@example.test".into(),
        from_name: Some(sender_name.clone()),
        to: recipients.clone(),
        cc: vec![(
            Some("quote\" and slash\\ name".into()),
            "copy@example.test".into(),
        )],
        bcc: vec![(None, "secret@example.test".into())],
        reply_to: Some("reply@example.test".into()),
        subject: subject.clone(),
        body_html: "<p>Hello</p>".into(),
        body_text: None,
        rfc_message_id: "new@example.test".into(),
        in_reply_to: Some("message-99@example.test".into()),
        references: Some(references.clone()),
        attachments: vec![OutboundAttachment {
            filename: filename.clone(),
            content_type: "application/pdf".into(),
            bytes: b"fixture".to_vec(),
            content_id: None,
            is_inline: false,
        }],
    };
    let (raw, _) = build_outbound_mime(&spec).unwrap();
    let text = String::from_utf8(raw).unwrap();
    assert!(text.split("\r\n").all(|line| line.len() <= 998));
    let headers = text.split("\r\n\r\n").next().unwrap().replace("\r\n ", " ");
    let header = |name: &str| {
        headers
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .unwrap()
            .trim_start()
            .to_owned()
    };
    let decode_words = |value: &str| -> String {
        value
            .split_whitespace()
            .map(|word| {
                assert!(word.len() <= 75);
                let data = word
                    .strip_prefix("=?UTF-8?B?")
                    .unwrap()
                    .strip_suffix("?=")
                    .unwrap();
                // Each word must independently decode complete UTF-8 characters.
                String::from_utf8(STANDARD.decode(data).unwrap()).unwrap()
            })
            .collect()
    };
    assert_eq!(decode_words(&header("Subject:")), subject);
    let from = header("From:");
    let (display, address) = from.rsplit_once(" <").unwrap();
    assert_eq!(decode_words(display), sender_name.trim());
    assert_eq!(address, "sender@example.test>");
    assert_eq!(header("References:"), references);
    let to = header("To:");
    assert_eq!(to.matches("@example.test").count(), recipients.len());
    for (_, email) in &recipients {
        assert!(to.contains(&format!("<{email}>")));
    }
    assert!(header("Cc:").contains(r#""quote\" and slash\\ name" <copy@example.test>"#));
    let unfolded = text.replace("\r\n ", " ");
    let disposition = unfolded
        .lines()
        .find(|line| line.starts_with("Content-Disposition: attachment;"))
        .unwrap();
    let encoded = disposition
        .split(';')
        .skip(1)
        .map(|part| {
            let (_, data) = part.trim().split_once('=').unwrap();
            data.strip_prefix("UTF-8''").unwrap_or(data)
        })
        .collect::<String>();
    let bytes = encoded
        .as_bytes()
        .chunks(3)
        .map(|chunk| {
            assert_eq!(chunk.first(), Some(&b'%'));
            u8::from_str_radix(std::str::from_utf8(&chunk[1..]).unwrap(), 16).unwrap()
        })
        .collect::<Vec<_>>();
    assert_eq!(String::from_utf8(bytes).unwrap(), filename);
}

#[tokio::test]
async fn draft_metadata_get_never_downloads_body_attachment() {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let task = std::thread::spawn(move || {
        let (mut peer, _) = listener.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut bytes = Vec::new();
        while !bytes.windows(4).any(|w| w == b"\r\n\r\n") {
            let mut chunk = [0u8; 1024];
            let n = peer.read(&mut chunk).unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&chunk[..n]);
        }
        let request = String::from_utf8(bytes).unwrap();
        assert!(
            request
                .lines()
                .next()
                .unwrap()
                .contains("/drafts/d1?format=metadata"),
            "{request}"
        );
        // Deliberately include an external-body descriptor: metadata path
        // must never attempt to hydrate it even if a fixture returns one.
        let json = r#"{"id":"d1","message":{"id":"m1","payload":{"mimeType":"text/plain","headers":[{"name":"Subject","value":"Fixture"}],"body":{"attachmentId":"body1","size":100}}}}"#;
        write!(peer,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",json.len(),json).unwrap();
    });
    let client = super::GmailClient::new();
    let draft = client
        .get_draft_metadata(&sample_settings(Some(origin)), "fixture", "fixture", "d1")
        .await
        .unwrap();
    task.join().unwrap();
    let parsed = parse_gmail_message(draft.message.as_ref().unwrap());
    assert_eq!(parsed.subject, "Fixture");
    assert!(parsed.body_text.is_none());
    assert_eq!(parsed.external_body_parts.len(), 1);
}

#[test]
fn draft_method_quota_matches_current_official_units_not_billing_request_counts() {
    assert_eq!(GmailQuotaMethod::DraftsList.units(), 5);
    assert_eq!(GmailQuotaMethod::DraftsGetMetadata.units(), 20);
    assert_eq!(GmailQuotaMethod::DraftsGet.units(), 60);
    assert_eq!(GmailQuotaMethod::DraftsCreate.units(), 10);
    assert_eq!(GmailQuotaMethod::DraftsUpdate.units(), 15);
    assert_eq!(GmailQuotaMethod::DraftsDelete.units(), 10);
    assert_eq!(GmailQuotaMethod::DraftsSend.units(), 100);
}

#[test]
fn attachment_resolution_matches_numeric_and_legacy_ordinals_without_nested_content() {
    use super::{AttachmentSource, resolve_attachment_source};
    let msg: super::types::MessageResource = serde_json::from_value(serde_json::json!({
        "id":"outer","payload":{"mimeType":"multipart/mixed","parts":[
            {"partId":"0","mimeType":"text/plain","body":{"data":"T1VURVI"}},
            {"partId":"1","mimeType":"application/pdf","filename":"large.pdf","body":{"attachmentId":"opaque-id","size":200}},
            {"partId":"2","mimeType":"image/png","filename":"numeric.png","body":{"data":"TlVNRVJJQw","size":7}},
            {"mimeType":"message/rfc822","parts":[
                {"mimeType":"text/html","body":{"data":"TkVTVEVE"}},
                {"mimeType":"image/png","filename":"inner.png","body":{"data":"SU5ORVI"}}
            ]},
            {"mimeType":"image/png","filename":"outer.png","body":{"data":"T1VURVJGTEU"}}
        ]}
    })).unwrap();
    let parsed = parse_gmail_message(&msg);
    assert_eq!(parsed.body_text.as_deref(), Some("OUTER"));
    assert!(parsed.body_html.is_none());
    assert!(!parsed.attachments.iter().any(|a| a.filename == "inner.png"));
    let tree = msg.payload.as_ref().unwrap();
    assert_eq!(
        resolve_attachment_source(tree, "2"),
        Some(AttachmentSource::Inline(b"NUMERIC".to_vec()))
    );
    assert_eq!(
        resolve_attachment_source(tree, "opaque-id"),
        Some(AttachmentSource::Provider("opaque-id".into()))
    );
    assert_eq!(
        resolve_attachment_source(tree, "part-3"),
        Some(AttachmentSource::Inline(b"OUTERFLE".to_vec()))
    );
    assert_eq!(resolve_attachment_source(tree, "part-2"), None);
    let embedded = parsed
        .attachments
        .iter()
        .find(|a| a.mime_type == "message/rfc822")
        .unwrap();
    assert_eq!(
        resolve_attachment_source(tree, &embedded.attachment_id),
        Some(AttachmentSource::Missing)
    );
}

#[test]
fn attached_message_raw_bytes_resolve_once_as_outer_attachment() {
    use super::{AttachmentSource, resolve_attachment_source};
    let msg: super::types::MessageResource = serde_json::from_value(serde_json::json!({
        "id":"outer","payload":{"mimeType":"multipart/related","parts":[
            {"partId":"0","mimeType":"text/html","body":{"data":"PGI-Xw"}},
            {"partId":"1","mimeType":"message/rfc822","filename":"forward.eml","body":{"data":"UkFX"},"parts":[
                {"mimeType":"text/plain","body":{"data":"SU5ORVI"}}
            ]},
            {"partId":"2","mimeType":"image/png","headers":[{"name":"Content-ID","value":"<related>"}],"body":{"data":"UE5H"}}
        ]}
    })).unwrap();
    let parsed = parse_gmail_message(&msg);
    assert!(parsed.body_text.is_none());
    assert_eq!(parsed.attachments.len(), 2);
    let tree = msg.payload.as_ref().unwrap();
    assert_eq!(
        resolve_attachment_source(tree, "1"),
        Some(AttachmentSource::Inline(b"RAW".to_vec()))
    );
    assert_eq!(
        resolve_attachment_source(tree, "2"),
        Some(AttachmentSource::Inline(b"PNG".to_vec()))
    );
    assert_eq!(resolve_attachment_source(tree, "related"), None);
}

#[test]
fn related_root_cid_selects_body_and_preserves_outer_ordinals() {
    use super::{AttachmentSource, resolve_attachment_source};
    let msg: super::types::MessageResource = serde_json::from_value(serde_json::json!({
        "id":"m","payload":{"mimeType":"multipart/related",
        "headers":[{"name":"Content-Type","value":"multipart/related; start=\"<root>\""}],
        "parts":[
          {"mimeType":"text/html","filename":"resource.html","body":{"data":"UkVTT1VSQ0U"}},
          {"mimeType":"text/html","headers":[{"name":"Content-ID","value":"<root>"}],"body":{"data":"Uk9PVA"}},
          {"mimeType":"image/png","headers":[{"name":"Content-ID","value":"<image>"}],"body":{"data":"UE5H"}}
        ]}
    })).unwrap();
    let parsed = parse_gmail_message(&msg);
    assert_eq!(parsed.body_html.as_deref(), Some("ROOT"));
    assert!(!parsed.body_parse_error);
    assert_eq!(parsed.attachments.len(), 2);
    let tree = msg.payload.as_ref().unwrap();
    assert_eq!(resolve_attachment_source(tree, "part-1"), None);
    assert_eq!(
        resolve_attachment_source(tree, "part-2"),
        Some(AttachmentSource::Inline(b"PNG".to_vec()))
    );
}

#[test]
fn related_root_defaults_first_child_and_nested_alternative_can_supply_body() {
    let msg: super::types::MessageResource = serde_json::from_value(serde_json::json!({
      "id":"m","payload":{"mimeType":"multipart/related","parts":[
        {"mimeType":"multipart/alternative","headers":[{"name":"Content-ID","value":"<root>"}],"parts":[
          {"mimeType":"text/plain","body":{"data":"VEVYVA"}},
          {"mimeType":"text/html","headers":[{"name":"Content-ID","value":"<html>"}],"body":{"data":"SFRNTA"}}
        ]},
        {"mimeType":"text/html","body":{"data":"UkVTT1VSQ0U"}}
      ]}
    })).unwrap();
    let parsed = parse_gmail_message(&msg);
    assert_eq!(parsed.body_text.as_deref(), Some("TEXT"));
    assert_eq!(parsed.body_html.as_deref(), Some("HTML"));
    assert!(!parsed.body_parse_error);
    assert_eq!(parsed.attachments.len(), 1);
}

#[tokio::test]
async fn malformed_primary_base64_is_not_an_empty_success() {
    let mut msg: super::types::MessageResource = serde_json::from_value(serde_json::json!({
        "id":"m","payload":{"mimeType":"text/html","body":{"data":"%%%","size":3}}
    }))
    .unwrap();
    let parsed = parse_gmail_message(&msg);
    assert!(parsed.body_parse_error);
    assert!(parsed.body_html.is_none());
    let error = super::GmailClient::new()
        .hydrate_external_body(
            &sample_settings(Some("http://127.0.0.1:1".into())),
            "fixture",
            "fixture",
            &mut msg,
            GmailRequestPriority::Interactive,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "invalid_response");
}

/// Public test-only RS256 vectors independently signed by OpenSSL. No
/// production Google keys or credentials; the fixture private key is not kept.
#[tokio::test]
async fn pubsub_rs256_accepts_legacy_wire_format_and_rejects_wrong_claims() {
    use crate::gmail::oauth::GoogleJwksCache;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const AUDIENCE: &str = "https://example.test/webhooks/gmail/pubsub";
    const ACCOUNT: &str = "push@example.test";
    const MODULUS: &str = "wATxZ5WcP1ohiYBX2VWi9PSM1pfqiMoE9PrTdZ7me1d5m9jJ5UBkDCxa7IwbuM8OjzD8TmJtAHY_igRG_puPm05uYMluPgx9GfuwX5CVsUOaRsRa-4ioORQ9lP-cBNnE01XELT5IzrBSiD6gqSZ9FDDi796ykDgSBvJV1qUvS42xtkLUA413UDAkoTyMq-MxxZXf1zFOm_5vk5yNXO4kBmXSBepuK3-vfkw4ohcTIjH_FN13zAP-sIssVIB_QZgUIKIsKW0ZEbhRV6oQWPn27wrZwVJj0K-1Bme4qDAi_eC_o-cxtQ2FgZm4TJj8cFw9QV-XPNPG4FzXIV6PYiEtcw";
    const EXPONENT: &str = "AQAB";
    const VALID: &str = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImZpeHR1cmUta2V5In0.eyJpc3MiOiJodHRwczovL2FjY291bnRzLmdvb2dsZS5jb20iLCJhdWQiOiJodHRwczovL2V4YW1wbGUudGVzdC93ZWJob29rcy9nbWFpbC9wdWJzdWIiLCJlbWFpbCI6InB1c2hAZXhhbXBsZS50ZXN0IiwiZW1haWxfdmVyaWZpZWQiOnRydWUsImV4cCI6NDEwMjQ0NDgwMH0.rVUOpcUYUzOSxobDIqpaiuO3tax57FrZl8oKlrVmPNEZz32Z7XCGANVv_zO8yVDBMR2ZAa2eWu1HUirUnN0TIpQ76WAAOeC3cH29GQawSyhtleX01jWrW6_COe_V7Pktc4NAeecmSiLiJM7rlbT3CLYphz-daUS5Xje7hUH-G3JKa5CtNZcd3VzEefcKe8yeWOBp5thYXq6NUeEVTkS5zSYibAwV2aj8HcHDGaCEOcXVy_1zdoCHT4iHEKP_yYWnxgQbCVJDtmRxAz36kjYbVqevdUVZ_t34Puggur8Ljn-Mgg-sjfBzx96ZLJTFyY3Sm5nzNK3Gf23fTfXIWLw3sw";
    const EXPIRED: &str = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImZpeHR1cmUta2V5In0.eyJpc3MiOiJodHRwczovL2FjY291bnRzLmdvb2dsZS5jb20iLCJhdWQiOiJodHRwczovL2V4YW1wbGUudGVzdC93ZWJob29rcy9nbWFpbC9wdWJzdWIiLCJlbWFpbCI6InB1c2hAZXhhbXBsZS50ZXN0IiwiZW1haWxfdmVyaWZpZWQiOnRydWUsImV4cCI6MX0.ndyClzSNMKykBvwRQ6P9IAW2bAMG3KA4QFFOT34jv641Hg3bYgp-Hq-6j6ERV28xFEtrb6bDAM0xbyvOQ_w2yENcn2fOXkn6wDPP6yolfKSydGRmWxKT3KEZ95-Dx2zj4cRafaWnEKEudUsnN3xmArKjYbXYbA1UdBOa1r2ah4wFwNqvGOtKu3b2b3zMCitkqXXGek84siyY0DO7jb-TOVgVon2ustohiC7hv2BcXAXn9sdvHxZPamZH-LLzvEjMB6GYFLUhKWb9ftET_WYnYhNug3DQRXQ4O_h-yLGbqkEpVdHRwXYmk4L6QYeDcGhY8Vrs25qFBY-SxAzUwZpqiQ";
    const UNVERIFIED: &str = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImZpeHR1cmUta2V5In0.eyJpc3MiOiJodHRwczovL2FjY291bnRzLmdvb2dsZS5jb20iLCJhdWQiOiJodHRwczovL2V4YW1wbGUudGVzdC93ZWJob29rcy9nbWFpbC9wdWJzdWIiLCJlbWFpbCI6InB1c2hAZXhhbXBsZS50ZXN0IiwiZW1haWxfdmVyaWZpZWQiOmZhbHNlLCJleHAiOjQxMDI0NDQ4MDB9.i4b9mnwVmWBBCNYoNoqSVeCbYgEBYC5djZR_M13cxwVR4uwbWdRhZhy_2Sncfb6pAPyMKZbTrupyvNo2rELPiwuUBcJjsisVRawX2KqUQgjNX7BJkqOiqMh5FUmHeMmPDWt_OkGRf7Eyb-27bfZp1OOIIw_T-wzUU8EHVTJp-cVKw82tU7oec0VEKlhmyWMNe1L7jA98-7TRXcAjYyFJq8BwLKyZh8cbUMn0jeIadYiRF_96jJWmXn-Fa-nuQti8tsYBmVX65YxCZ8iKxzTWv-LeFHl_nFwIqMQLElp1VKwKgL44zAvyYs2BPs14G3ScKXsRvb4NfM_21bj4f0hfTQ";
    const WRONG_ISSUER: &str = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImZpeHR1cmUta2V5In0.eyJpc3MiOiJodHRwczovL2V4YW1wbGUubmV0IiwiYXVkIjoiaHR0cHM6Ly9leGFtcGxlLnRlc3Qvd2ViaG9va3MvZ21haWwvcHVic3ViIiwiZW1haWwiOiJwdXNoQGV4YW1wbGUudGVzdCIsImVtYWlsX3ZlcmlmaWVkIjp0cnVlLCJleHAiOjQxMDI0NDQ4MDB9.oMqtdgkWLl-VWi7fcagLDC4G_suISNqOf-yU6Buu7Zu0tMb3BCrN62qOJtS4FGp7DQ8yJeovjDHauTBW8RHzosEWtCCHAOUdqHles6leQ6pEpZXPoOdz75v246nnRWt2jLzpZHZhA4InQUzsGQzEofwCaG9P9ibotvW3St6_dAk8zXQ6k-wXqoaYg-NxHZd-s5JUm6lCMKMZWyscnQwpUInWSJMMxWnzK2b-EEDqMYaW-S1TZJTH064Qn4iwCblV0PyqLeUNYFURj1qV5wNHPg3wBLghrwlfnjS4_4f8JrWdW0xurIyKEgmGqnxJf_eLMoR2dc3TiwICBvdyt8V7yA";

    let body = serde_json::json!({
        "keys": [{"kid":"fixture-key","kty":"RSA","n":MODULUS,"e":EXPONENT}]
    })
    .to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/jwks", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0u8; 4096];
        let count = stream.read(&mut request).await.unwrap();
        assert!(String::from_utf8_lossy(&request[..count]).starts_with("GET /jwks "));
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: max-age=300\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).await.unwrap();
    });
    let client = crate::http_client_builder().no_proxy().build().unwrap();
    let verifier = GoogleJwksCache::new();
    let valid = verifier
        .verify_pubsub_jwt(&client, &endpoint, VALID, AUDIENCE, ACCOUNT)
        .await
        .unwrap();
    assert_eq!(valid.email.as_deref(), Some(ACCOUNT));
    server.await.unwrap();

    // Cached JWKS must not permit an invalid signature, expiry, issuer,
    // audience, unverified email, or a different service account.
    let mut tampered = VALID.to_owned();
    let dot = tampered.rfind('.').unwrap() + 1;
    let replacement = if tampered.as_bytes()[dot] == b'A' {
        "B"
    } else {
        "A"
    };
    tampered.replace_range(dot..dot + 1, replacement);
    for (token, audience, account) in [
        (EXPIRED, AUDIENCE, ACCOUNT),
        (UNVERIFIED, AUDIENCE, ACCOUNT),
        (WRONG_ISSUER, AUDIENCE, ACCOUNT),
        (VALID, "https://other.example.test", ACCOUNT),
        (VALID, AUDIENCE, "other@example.test"),
        (&tampered, AUDIENCE, ACCOUNT),
    ] {
        assert!(
            verifier
                .verify_pubsub_jwt(&client, &endpoint, token, audience, account)
                .await
                .is_err()
        );
    }
}

#[test]
fn rfc5322_address_list_handles_quotes_comments_groups_and_cjk() {
    use crate::gmail::mime::parse_address_list;

    let raw = r#""Doe, John" <john@example.test>, "张 \"小\" 三, 经理" (VIP, 销售) <zhang@example.test>, 销售团队: sales1@example.test, "Li, Mei" <mei@example.test>;, Undisclosed recipients:;"#;
    let parsed = parse_address_list(raw);
    assert_eq!(parsed.len(), 4);
    assert_eq!(parsed[0].name, "Doe, John");
    assert_eq!(parsed[0].email, "john@example.test");
    assert_eq!(parsed[1].name, r#"张 "小" 三, 经理"#);
    assert_eq!(parsed[1].email, "zhang@example.test");
    assert_eq!(parsed[2].email, "sales1@example.test");
    assert_eq!(parsed[3].name, "Li, Mei");
    assert_eq!(parsed[3].email, "mei@example.test");
}

#[test]
fn multipart_mixed_preserves_multiple_bodies_and_non_image_cid_attachments() {
    use crate::gmail::mime::parse_gmail_message;
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    let b64 = |s: &str| URL_SAFE_NO_PAD.encode(s.as_bytes());
    let msg = MessageResource {
        id: "msg-mixed-1".to_string(),
        thread_id: Some("thr-1".to_string()),
        label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
        snippet: None,
        history_id: Some(100),
        internal_date: Some(1_700_000_000_000),
        size_estimate: None,
        raw: None,
        payload: Some(MessagePart {
            part_id: Some("0".to_string()),
            mime_type: Some("multipart/mixed".to_string()),
            filename: None,
            headers: vec![],
            body: None,
            parts: vec![
                MessagePart {
                    part_id: Some("0.0".to_string()),
                    mime_type: Some("text/plain".to_string()),
                    filename: None,
                    headers: vec![MessageHeader {
                        name: "Content-Type".to_string(),
                        value: "text/plain; charset=utf-8".to_string(),
                    }],
                    body: Some(MessagePartBody {
                        attachment_id: None,
                        size: Some(10),
                        data: Some(b64("Main plain")),
                    }),
                    parts: vec![],
                },
                MessagePart {
                    part_id: Some("0.1".to_string()),
                    mime_type: Some("text/html".to_string()),
                    filename: None,
                    headers: vec![MessageHeader {
                        name: "Content-Type".to_string(),
                        value: "text/html; charset=utf-8".to_string(),
                    }],
                    body: Some(MessagePartBody {
                        attachment_id: None,
                        size: Some(18),
                        data: Some(b64("<p>Footer HTML</p>")),
                    }),
                    parts: vec![],
                },
                MessagePart {
                    part_id: Some("0.2".to_string()),
                    mime_type: Some("application/pdf".to_string()),
                    filename: Some("quote.pdf".to_string()),
                    headers: vec![
                        MessageHeader {
                            name: "Content-ID".to_string(),
                            value: "<pdf-1>".to_string(),
                        },
                        MessageHeader {
                            name: "Content-Disposition".to_string(),
                            value: "inline; filename=\"quote.pdf\"".to_string(),
                        },
                    ],
                    body: Some(MessagePartBody {
                        attachment_id: Some("att-pdf-1".to_string()),
                        size: Some(1234),
                        data: None,
                    }),
                    parts: vec![],
                },
                MessagePart {
                    part_id: Some("0.3".to_string()),
                    mime_type: Some("image/png".to_string()),
                    filename: Some("unreferenced.png".to_string()),
                    headers: vec![MessageHeader {
                        name: "Content-ID".to_string(),
                        value: "<img-unref>".to_string(),
                    }],
                    body: Some(MessagePartBody {
                        attachment_id: Some("att-img-unref".to_string()),
                        size: Some(500),
                        data: None,
                    }),
                    parts: vec![],
                },
            ],
        }),
    };

    let parsed = parse_gmail_message(&msg);
    let html = parsed.body_html.as_deref().unwrap_or("");
    assert!(html.contains("Main plain"));
    assert!(html.contains("Footer HTML"));
    assert_eq!(parsed.attachments.len(), 2);
    // Non-image PDF with CID + inline disposition must remain downloadable (is_inline = false)
    assert!(!parsed.attachments[0].is_inline);
    // Unreferenced image CID must not be hidden as inline-only
    assert!(!parsed.attachments[1].is_inline);
}

#[test]
fn mislabeled_iso8859_utf8_and_c1_controls_are_decoded_cleanly() {
    use crate::gmail::mime::parse_gmail_message;
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    let utf8_bytes = "报价 €100 中文".as_bytes();
    let mut with_c1 = utf8_bytes.to_vec();
    with_c1.push(0xC2);
    with_c1.push(0x81); // U+0081 C1 control char in UTF-8

    let msg = MessageResource {
        id: "msg-charset-1".to_string(),
        thread_id: None,
        label_ids: vec![],
        snippet: None,
        history_id: None,
        internal_date: None,
        size_estimate: None,
        raw: None,
        payload: Some(MessagePart {
            part_id: Some("0".to_string()),
            mime_type: Some("text/plain".to_string()),
            filename: None,
            headers: vec![MessageHeader {
                name: "Content-Type".to_string(),
                value: "text/plain; charset=iso-8859-1".to_string(),
            }],
            body: Some(MessagePartBody {
                attachment_id: None,
                size: Some(with_c1.len() as i64),
                data: Some(URL_SAFE_NO_PAD.encode(&with_c1)),
            }),
            parts: vec![],
        }),
    };

    let parsed = parse_gmail_message(&msg);
    let text = parsed.body_text.unwrap_or_default();
    assert_eq!(text, "报价 €100 中文");
}

#[test]
fn oauth_deleted_client_maps_to_configuration_invalid_without_revoking_grant() {
    use crate::gmail::types::GmailErrorKind;
    let err = crate::gmail::oauth::map_oauth_token_error(
        401,
        r#"{"error":"deleted_client","error_description":"The OAuth client was deleted."}"#,
    );
    assert_eq!(err.kind, GmailErrorKind::Unavailable);
    assert_eq!(err.code, "provider_configuration_invalid");
}

#[test]
fn quota_inflight_permit_caps_sync_without_starving_interactive_or_send() {
    use crate::gmail::quota::{GmailQuotaLimiter, GmailQuotaMethod, GmailRequestPriority};

    let limiter = GmailQuotaLimiter::new();
    let p1 = limiter
        .try_acquire_permit(
            "acct-1",
            GmailQuotaMethod::MessagesGetFull,
            GmailRequestPriority::BackgroundSync,
        )
        .expect("sync 1");
    let p2 = limiter
        .try_acquire_permit(
            "acct-1",
            GmailQuotaMethod::MessagesGetFull,
            GmailRequestPriority::BackgroundSync,
        )
        .expect("sync 2");
    let p3 = limiter
        .try_acquire_permit(
            "acct-1",
            GmailQuotaMethod::MessagesGetFull,
            GmailRequestPriority::BackgroundSync,
        )
        .expect("sync 3");
    // 4th concurrent BackgroundSync must be deferred
    assert!(
        limiter
            .try_acquire_permit(
                "acct-1",
                GmailQuotaMethod::MessagesGetFull,
                GmailRequestPriority::BackgroundSync
            )
            .is_err()
    );
    // Interactive and Send must still succeed while BackgroundSync is at its cap
    let interactive = limiter
        .try_acquire_permit(
            "acct-1",
            GmailQuotaMethod::MessagesGetMinimal,
            GmailRequestPriority::Interactive,
        )
        .expect("interactive");
    let send = limiter
        .try_acquire_permit(
            "acct-1",
            GmailQuotaMethod::MessagesSend,
            GmailRequestPriority::Send,
        )
        .expect("send");
    drop((p1, interactive, send));
    // Releasing one sync permit allows another sync request
    let _p4 = limiter
        .try_acquire_permit(
            "acct-1",
            GmailQuotaMethod::MessagesGetFull,
            GmailRequestPriority::BackgroundSync,
        )
        .expect("sync 4 after drop");
    drop((p2, p3));
}

#[test]
fn cid_reference_ignores_html_comments_and_prose_and_decodes_url_encoded_cid() {
    use crate::gmail::mime::parse_gmail_message;
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    let html = r#"<!-- <img src="cid:commented-out@test"> --><p>Mention "cid:prose-only@test" in text</p><a href="cid:prose-only@test">link</a><img title="cid:prose-only@test" src="cid:real%40img.test">"#;
    let b64 = |s: &str| URL_SAFE_NO_PAD.encode(s.as_bytes());
    let mk_img = |cid: &str, att_id: &str| MessagePart {
        part_id: Some(att_id.to_string()),
        mime_type: Some("image/png".to_string()),
        filename: Some(format!("{att_id}.png")),
        headers: vec![MessageHeader {
            name: "Content-ID".to_string(),
            value: format!("<{cid}>"),
        }],
        body: Some(MessagePartBody {
            attachment_id: Some(att_id.to_string()),
            size: Some(100),
            data: None,
        }),
        parts: vec![],
    };

    let msg = MessageResource {
        id: "msg-cid-ctx".to_string(),
        thread_id: None,
        label_ids: vec![],
        snippet: None,
        history_id: None,
        internal_date: None,
        size_estimate: None,
        raw: None,
        payload: Some(MessagePart {
            part_id: Some("0".to_string()),
            mime_type: Some("multipart/related".to_string()),
            filename: None,
            headers: vec![],
            body: None,
            parts: vec![
                MessagePart {
                    part_id: Some("0.0".to_string()),
                    mime_type: Some("text/html".to_string()),
                    filename: None,
                    headers: vec![],
                    body: Some(MessagePartBody {
                        attachment_id: None,
                        size: Some(html.len() as i64),
                        data: Some(b64(html)),
                    }),
                    parts: vec![],
                },
                mk_img("commented-out@test", "att-comment"),
                mk_img("prose-only@test", "att-prose"),
                mk_img("real@img.test", "att-real"),
            ],
        }),
    };
    let parsed = parse_gmail_message(&msg);
    assert_eq!(parsed.attachments.len(), 3);
    assert!(!parsed.attachments[0].is_inline);
    assert!(!parsed.attachments[1].is_inline);
    assert!(parsed.attachments[2].is_inline);
}

#[test]
fn google_error_detail_whitelist_never_leaks_reflected_message_or_non_json() {
    use crate::gmail::mod_for_test_extract_safe_error;
    let json_secret = r#"{"error":{"code":400,"message":"Invalid token Bearer ya29.secret-leak","errors":[{"reason":"invalidArgument"}]}}"#;
    let detail = mod_for_test_extract_safe_error(json_secret, Some("invalidArgument"));
    assert_eq!(detail, "invalidArgument");
    assert!(!detail.contains("ya29.secret-leak"));

    let unknown_reason = r#"{"error":{"message":"Sensitive body text","errors":[{"reason":"customSensitiveReason"}]}}"#;
    assert_eq!(
        mod_for_test_extract_safe_error(unknown_reason, Some("customSensitiveReason")),
        "google_api_error"
    );

    assert_eq!(
        mod_for_test_extract_safe_error("Plaintext sensitive error: token=abc", None),
        "google_api_non_json_error"
    );
}

#[test]
fn alternative_selects_preferred_body_and_empty_html_does_not_discard_text() {
    let part = |mime: &str, text: &str| {
        serde_json::json!({
            "mimeType": mime, "body": {"data": base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, text)}
        })
    };
    let message = |parts| {
        serde_json::from_value::<MessageResource>(serde_json::json!({
        "id": "alternative-fixture", "payload": {"mimeType": "multipart/alternative", "parts": parts}
    })).unwrap()
    };
    let parsed = parse_gmail_message(&message(vec![
        part("text/plain", "plain"),
        part("text/html", "<p>obsolete alternative</p>"),
        part("text/html", "<p>preferred alternative</p>"),
        part("text/html", ""),
    ]));
    assert_eq!(
        parsed.body_html.as_deref(),
        Some("<p>preferred alternative</p>")
    );
    assert_eq!(parsed.body_text.as_deref(), Some("plain"));
    let parsed = parse_gmail_message(&message(vec![
        part("text/plain", "plain"),
        part("text/html", ""),
    ]));
    assert_eq!(parsed.body_html, None);
    assert_eq!(parsed.body_text.as_deref(), Some("plain"));
}

#[test]
fn stable_attachment_part_id_survives_provider_token_rotation_without_name_guessing() {
    use super::{AttachmentSource, resolve_attachment_source};
    let message = |token: &str, second: &str| -> super::types::MessageResource {
        serde_json::from_value(serde_json::json!({
            "id":"same-message","payload":{"mimeType":"multipart/mixed","parts":[
                {"partId":"1","mimeType":"application/pdf","filename":"same.pdf","body":{"attachmentId":token,"size":69}},
                {"partId":second,"mimeType":"application/pdf","filename":"same.pdf","body":{"attachmentId":"different","size":69}}
            ]}
        })).unwrap()
    };
    let old = message("old-token", "2");
    let current = message("new-token", "2");
    let old_parsed = parse_gmail_message(&old);
    let new_parsed = parse_gmail_message(&current);
    assert_eq!(old_parsed.attachments[0].stable_part_ref, "gmail-part:1");
    assert_eq!(
        old_parsed.attachments[0].stable_part_ref,
        new_parsed.attachments[0].stable_part_ref
    );
    assert_eq!(new_parsed.attachments[0].attachment_id, "new-token");
    let tree = current.payload.as_ref().unwrap();
    assert_eq!(
        resolve_attachment_source(tree, "gmail-part:1"),
        Some(AttachmentSource::Provider("new-token".into()))
    );
    assert_eq!(
        resolve_attachment_source(tree, "gmail-part:2"),
        Some(AttachmentSource::Provider("different".into()))
    );
    assert_eq!(resolve_attachment_source(tree, "old-token"), None);
    assert_eq!(resolve_attachment_source(tree, "same.pdf"), None);
    let ambiguous = message("new-token", "1");
    assert_eq!(
        resolve_attachment_source(ambiguous.payload.as_ref().unwrap(), "gmail-part:1"),
        None
    );
}

#[test]
fn oauth_url_requests_read_only_avatar_scopes() {
    let settings = sample_settings(None);
    let pkce = generate_pkce_challenge();
    let url = build_authorization_url(
        &settings,
        "https://desk.example.test/api/integrations/gmail/callback",
        "state-people",
        &pkce.code_challenge,
        None,
    )
    .expect("build auth url");
    let parsed = reqwest::Url::parse(&url).unwrap();
    let scopes = parsed
        .query_pairs()
        .find(|(key, _)| key == "scope")
        .unwrap()
        .1;
    let scopes: Vec<_> = scopes.split_whitespace().collect();
    for scope in super::types::GMAIL_REQUIRED_SCOPES
        .iter()
        .chain(super::types::GMAIL_AVATAR_SCOPES)
    {
        assert!(scopes.contains(scope));
    }
    assert!(!scopes.contains(&"https://www.googleapis.com/auth/contacts"));
}

#[test]
fn people_photo_extraction_matches_exact_email_and_skips_default() {
    let payload: super::PeopleSearchResponse = serde_json::from_value(serde_json::json!({
        "results": [
            {
                "person": {
                    "emailAddresses": [{ "value": "other@example.com" }],
                    "photos": [{ "url": "https://lh3.googleusercontent.com/wrong.jpg", "default": false }]
                }
            },
            {
                "person": {
                    "emailAddresses": [{ "value": "Target@Example.com" }],
                    "photos": [
                        { "url": "https://lh3.googleusercontent.com/default.jpg", "default": true, "metadata": { "primary": true } },
                        { "url": "http://insecure.example.com/avatar.jpg", "default": false },
                        { "url": "https://lh3.googleusercontent.com/secondary.jpg", "default": false },
                        { "url": "https://lh3.googleusercontent.com/primary.jpg", "default": false, "metadata": { "primary": true } }
                    ]
                }
            }
        ]
    }))
    .expect("parse people response");

    assert_eq!(
        super::extract_matching_person_photo(&payload, "target@example.com").as_deref(),
        Some("https://lh3.googleusercontent.com/primary.jpg")
    );
    assert_eq!(
        super::extract_matching_person_photo(&payload, "missing@example.com"),
        None
    );
}

#[test]
fn gmail_avatar_url_rejects_third_party_and_private_hosts() {
    assert!(
        super::sanitize_https_avatar_url("https://lh3.googleusercontent.com/a/photo?s=128")
            .is_some()
    );
    for url in [
        "https://evil.example/track",
        "https://lh3.googleusercontent.com.evil.test/photo",
        "https://127.0.0.1/photo",
        "https://user@lh3.googleusercontent.com/a",
        "https://lh3.googleusercontent.com:444/a",
        "http://lh3.googleusercontent.com/a",
    ] {
        assert_eq!(super::sanitize_https_avatar_url(url), None);
    }
}
