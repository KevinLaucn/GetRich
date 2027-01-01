use super::*;
use getrich_core::chat::{MessageDeliveryStatus as Status, NormalizedWebhookEventKind as Kind};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[test]
fn cloud_media_checks_provider_size_and_digest_before_chat_storage() {
    let data = b"sample";
    let digest = Sha256::digest(data);
    let meta = json!({"file_size":"6","sha256":STANDARD.encode(digest)});
    assert_eq!(media_size(&meta).unwrap(), Some(data.len()));
    assert!(verify_media(&meta, data).is_ok());
    assert!(verify_media(&meta, b"sample2").is_err());
    assert!(verify_media(&meta, b"differ").is_err());
    assert!(verify_media(&json!({"file_size":6,"sha256":hex::encode(digest)}), data).is_ok());
    assert!(media_size(&json!({"file_size":CHAT_FILE_BYTES+1})).is_err());
    assert!(media_size(&json!({"file_size":"bad"})).is_err());
}

#[test]
fn replies_preserve_quote_and_only_use_supported_media_payloads() {
    use getrich_core::chat::{ChatInteraction, MediaUrl, SendAttachment};
    let mut command = SendMessageCommand {
        connection_id: uuid::Uuid::new_v4(),
        external_thread_key: "15550000001".into(),
        idempotency_key: uuid::Uuid::new_v4().to_string(),
        interaction: Some(ChatInteraction {
            reply_to_external_message_id: Some("wamid.in".into()),
            ..Default::default()
        }),
        text: "reply".into(),
        attachment: None,
    };
    let payload = reply_payload(&command).unwrap();
    assert_eq!(payload["context"]["message_id"], "wamid.in");
    assert_eq!(payload["text"]["body"], "reply");
    for (kind, expected) in [
        ("image", "image"),
        ("video", "video"),
        ("file", "document"),
        ("audio", "audio"),
    ] {
        let link = "https://example.invalid/fixture";
        command.attachment = Some(SendAttachment {
            id: uuid::Uuid::new_v4(),
            kind,
            source: Some(MediaUrl(link.into())),
        });
        if kind == "audio" {
            assert!(reply_payload(&command).is_err());
            command.text.clear();
        }
        let payload = reply_payload(&command).unwrap();
        assert_eq!(payload["type"], expected);
        assert_eq!(payload[expected]["link"], link);
        assert_eq!(payload["context"]["message_id"], "wamid.in");
        if kind != "audio" {
            assert_eq!(payload[expected]["caption"], "reply");
        }
    }
    command.attachment.as_mut().unwrap().source = None;
    assert!(reply_payload(&command).is_err());
}

#[test]
fn events_are_scoped_to_one_phone_and_distinguish_status_from_content() {
    let fixture = json!({"object":"whatsapp_business_account","entry":[{"id":"100","changes":[{"field":"messages","value":{
        "messaging_product":"whatsapp","metadata":{"phone_number_id":"200"},
        "contacts":[{"wa_id":"15550123456","profile":{"name":"Test"}}],
        "messages":[
            {"id":"wamid.in","type":"text","timestamp":"1700000000","from":"15550123456","text":{"body":"hello"}},
            {"id":"wamid.img","type":"image","timestamp":"1700000001","from_user_id":"US.1234abc","image":{"mime_type":"image/jpeg","id":"4321","caption":"sample"}},
            {"id":"wamid.group","group_id":"123","type":"text","timestamp":"1700000000","from":"15550123456","text":{"body":"skip"}}
        ],
        "statuses":(["sent","delivered","read","failed"].map(|s|json!({"status":s,"id":"wamid.out","recipient_id":"15550123456","timestamp":"1700000010"})))
    }}]}]});
    let raw = serde_json::to_vec(&fixture).unwrap();
    assert!(parse_events(&raw, "101", "200").unwrap().is_empty());
    assert!(parse_events(&raw, "100", "201").unwrap().is_empty());
    let events = parse_events(&raw, "100", "200").unwrap();
    assert_eq!(events.len(), 6);
    assert_eq!(events[0].message_preview.as_deref(), Some("hello"));
    assert_eq!(events[0].sender_name.as_deref(), Some("Test"));
    assert_eq!(events[1].external_thread_key.as_deref(), Some("US.1234abc"));
    assert_eq!(events[1].attachments[0].source.as_ref().unwrap().0, "4321");
    for (event, expected) in events[2..].iter().zip([
        Status::Sent,
        Status::Delivered,
        Status::Read,
        Status::Failed,
    ]) {
        assert_eq!(event.kind, Kind::MessageDeliveryUpdated(expected));
        assert!(event.message_preview.is_none());
    }
    assert_ne!(events[2].event_id, events[3].event_id);
    assert_eq!(
        events[2].event_id,
        parse_events(&raw, "100", "200").unwrap()[2].event_id
    );
}

#[test]
fn controlled_template_parameters_and_status() {
    let samples = ["A".to_owned(), "B".to_owned()];
    assert!(template_create("bad", "en_US", "UTILITY", "{{2}}", &samples).is_err());
    assert!(template_create("bad", "en_US", "AUTHENTICATION", "code", &[]).is_err());
    let body = "Order {{1}} for {{2}}";
    let create = template_create("order_details", "en_US", "UTILITY", body, &samples).unwrap();
    assert_eq!(
        create["components"][0]["example"]["body_text"][0],
        json!(["A", "B"])
    );
    let mut t = Template {
        id: "1".into(),
        status: "PENDING".into(),
        language: "en_US".into(),
        name: "order_details".into(),
        category: "UTILITY".into(),
        reason: None,
        parameters: Some(2),
        body: body.into(),
        body_chars: body.chars().count(),
    };
    assert!(matches!(
        render_template(&t, &samples),
        Err(Error::Conflict("whatsapp_template_changed"))
    ));
    t.status = "APPROVED".into();
    assert!(matches!(
        render_template(&t, &[]),
        Err(Error::InvalidTarget)
    ));
    let (out, preview) = render_template(&t, &samples).unwrap();
    assert_eq!(out["components"][0]["parameters"][1]["text"], "B");
    assert_eq!(preview, "Order A for B");
    assert_eq!(
        out,
        template_identity(&t.name, &t.language, &samples).unwrap()
    );
    assert_eq!(
        out,
        json!({"name":"order_details","language":{"code":"en_US"},"components":[{"type":"body","parameters":[{"type":"text","text":"A"},{"type":"text","text":"B"}]}]})
    );
    assert_eq!(
        template_identity("hello_world", "en_US", &[]).unwrap(),
        json!({"name":"hello_world","language":{"code":"en_US"}})
    );
    assert!(template_identity("bad name", "en_US", &samples).is_err());
    assert!(template_identity("hello", "en\n", &samples).is_err());
    assert!(template_identity("hello", "en_US", &vec!["a".into(); 11]).is_err());
    assert!(template_identity("hello", "en_US", &["".into()]).is_err());
    t.status = "PAUSED".into();
    assert!(matches!(
        render_template(&t, &samples),
        Err(Error::Conflict("whatsapp_template_changed"))
    ));
    assert_eq!(
        out,
        template_identity(&t.name, &t.language, &samples).unwrap()
    );
    t.status = "APPROVED".into();
    t.body = format!("{}{{{{1}}}}", "a".repeat(1019));
    t.body_chars = 1024;
    t.parameters = Some(1);
    assert!(render_template(&t, &["12345".into()]).is_ok());
    assert!(matches!(
        render_template(&t, &["123456".into()]),
        Err(Error::InvalidTarget)
    ));
}

#[tokio::test]
async fn graph_test_number_rejections_are_actionable_and_never_echo_provider_text() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let fixture = tokio::spawn(async move {
        for (status, code) in [
            (400, 131030),
            (403, 131005),
            (400, 132001),
            (400, 132000),
            (503, 131030),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0; 2048];
            assert!(socket.read(&mut buf).await.unwrap() > 0);
            let body = json!({"error":{"code":code,"message":"fixture-private"}}).to_string();
            let response = format!(
                "HTTP/1.1 {status} Error\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let http = crate::http_client_builder().no_proxy().build().unwrap();
    let cloud = Cloud {
        http: &http,
        token: "fixture-only",
        base: &base,
    };
    let send = || cloud.send("200", "15550123456", json!({"type":"template"}));
    for reason in [
        "whatsapp_recipient_not_allowed",
        "permission",
        "whatsapp_template_changed",
        "whatsapp_template_parameters",
    ] {
        let error = send().await.unwrap_err();
        assert!(error.is_definitely_not_sent());
        match error {
            Error::PermissionDenied => assert_eq!(reason, "permission"),
            Error::Refused { detail, .. } => assert_eq!(detail.as_deref(), Some(reason)),
            _ => panic!("unexpected rejection: {error:?}"),
        }
    }
    assert!(matches!(send().await, Err(Error::UncertainDelivery)));
    fixture.await.unwrap();
}

#[tokio::test]
async fn graph_requests_use_scoped_ids_and_no_implicit_retry() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let fixture = tokio::spawn(async move {
        for (path, body) in [
            (
                "GET /v27.0/100/phone_numbers?",
                json!({"data":[{"id":"200","display_phone_number":"+1 555 012 3456"}]}),
            ),
            (
                "GET /v27.0/100/phone_numbers?",
                json!({"data":[{"id":"201"}],"paging":{"next":"https://example.invalid","cursors":{"after":"next-page"}}}),
            ),
            ("GET /v27.0/100/phone_numbers?", json!({"data":[]})),
            ("GET /v27.0/100/phone_numbers?", json!({"data":[{}]})),
            (
                "GET /v27.0/100/message_templates?",
                json!({"data":[{"id":"21","name":"order_details","language":"en_US","status":"APPROVED","category":"UTILITY","components":[{"type":"BODY","text":"Order {{1}}"}]}]}),
            ),
            (
                "GET /v27.0/100/message_templates?",
                json!({"data":[{"id":"5001","name":"deep_page","language":"en_US","status":"APPROVED","category":"UTILITY","components":[{"type":"BODY","text":"Deep page"}]}]}),
            ),
            ("GET /v27.0/100/message_templates?", json!({"data":[]})),
            (
                "GET /v27.0/100/message_templates?",
                json!({"data":[], "paging":{"next":"https://example.invalid/unused","cursors":{"after":"page-two"}}}),
            ),
            (
                "GET /v27.0/100/message_templates?",
                json!({"data":[{"id":"22","name":"sample","language":"en_US","status":"APPROVED","category":"UTILITY","components":[{"type":"HEADER","format":"TEXT","text":"Notice"},{"type":"BODY","text":"Order {{1}}"},{"type":"FOOTER","text":"End"}]}]}),
            ),
            (
                "POST /v27.0/100/message_templates ",
                json!({"id":"23","status":"PENDING"}),
            ),
            (
                "POST /v27.0/200/messages ",
                json!({"messages":[{"id":"wamid.out","message_status":"held_for_quality_assessment"}],"contacts":[{"wa_id":"15550009999"}]}),
            ),
            ("POST /v27.0/200/messages ", json!({})),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![];
            loop {
                let mut chunk = [0; 2048];
                let n = socket.read(&mut chunk).await.unwrap();
                assert!(n > 0);
                buf.extend_from_slice(&chunk[..n]);
                if let Some(index) = buf.windows(4).position(|s| s == b"\r\n\r\n") {
                    let headers = std::str::from_utf8(&buf[..index]).unwrap();
                    let size = headers
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: "))
                        .unwrap_or("0")
                        .parse::<usize>()
                        .unwrap();
                    if buf.len() >= index + 4 + size {
                        break;
                    }
                }
            }
            let request = String::from_utf8(buf).unwrap();
            assert!(request.starts_with(path));
            if body["data"][0]["id"] == "5001" {
                assert!(request.contains("after=page-100"));
            }
            assert!(request.contains("authorization: Bearer fixture-only"));
            if path.ends_with("/messages ") {
                assert!(request.contains(r#""recipient":"US.1234abc""#))
            }
            let reply = format!(
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                body.to_string().len(),
                body
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
        }
    });
    let http = crate::http_client_builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .unwrap();
    let cloud = Cloud {
        http: &http,
        token: "fixture-only",
        base: &base,
    };
    assert_eq!(
        cloud.verify_number("100", "200").await.unwrap(),
        "+1 555 012 3456"
    );
    assert!(matches!(
        cloud.verify_number("100", "200").await,
        Err(Error::Conflict("whatsapp_phone_missing"))
    ));
    assert!(matches!(
        cloud.verify_number("100", "200").await,
        Err(Error::UpstreamUnavailable)
    ));
    let (page, _) = cloud.templates("100", None).await.unwrap();
    assert_eq!(page[0].parameters, Some(1));
    assert_eq!(
        cloud
            .find_template_at("100", "deep_page", "5001", Some("page-100"))
            .await
            .unwrap()
            .unwrap()
            .body,
        "Deep page"
    );
    let next = cloud
        .find_template_at("100", "sample", "22", Some("stale"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(next.body, "Notice\nOrder {{1}}\nEnd");
    assert_eq!(
        render_template(&next, &["123".into()]).unwrap().1,
        "Notice\nOrder 123\nEnd"
    );
    let payload = template_create(
        "order_details",
        "en_US",
        "UTILITY",
        "Order {{1}}",
        &["123".into()],
    )
    .unwrap();
    assert_eq!(
        cloud.create_template("100", &payload).await.unwrap().1,
        "PENDING"
    );
    let tpl = render_template(&page[0], &["123".into()]).unwrap().0;
    let msg = json!({"type":"template","template":tpl});
    assert_eq!(
        cloud.send("200", "US.1234abc", msg.clone()).await.unwrap(),
        ("wamid.out".into(), Some("15550009999".into()), true)
    );
    assert!(matches!(
        cloud.send("200", "US.1234abc", msg).await,
        Err(Error::UncertainDelivery)
    ));
    fixture.await.unwrap();
}
