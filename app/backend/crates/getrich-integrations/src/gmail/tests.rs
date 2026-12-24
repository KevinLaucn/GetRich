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

fn sample_settings(base: Option<String>) -> GmailSettings {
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
    for valid in [true, false] {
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
