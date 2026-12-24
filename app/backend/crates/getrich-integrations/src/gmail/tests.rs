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
