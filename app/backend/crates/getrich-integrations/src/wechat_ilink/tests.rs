use super::*;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

async fn fixture(
    status: u16,
    body: &'static str,
) -> (IlinkClient, tokio::task::JoinHandle<(String, Value)>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut client = IlinkClient::new().unwrap();
    client.fixture_origin = Some(format!("http://{}", listener.local_addr().unwrap()));
    let capture = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut io = BufReader::new(socket);
        let mut head = String::new();
        while !head.ends_with("\r\n\r\n") {
            assert_ne!(io.read_line(&mut head).await.unwrap(), 0);
        }
        let size = head
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length: ")?
                    .parse::<usize>()
                    .ok()
            })
            .unwrap_or_default();
        let mut bytes = vec![0; size];
        io.read_exact(&mut bytes).await.unwrap();
        let response = format!(
            "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        io.write_all(response.as_bytes()).await.unwrap();
        let payload = if size == 0 {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (head, payload)
    });
    (client, capture)
}

#[tokio::test]
async fn login_is_self_only_and_pin_is_query_encoded_without_bot_authority() {
    let (client, capture) = fixture(
        200,
        r#"{"qrcode":"a+&b","qrcode_img_content":"https://ilinkai.weixin.qq.com/ilink/q/show"}"#,
    )
    .await;
    let qr = client.qr().await.unwrap();
    let (head, payload) = capture.await.unwrap();
    assert!(head.starts_with("POST /ilink/bot/get_bot_qrcode?bot_type=3 "));
    assert!(head.contains("authorizationtype: ilink_bot_token"));
    assert!(head.contains("x-wechat-uin: "));
    assert!(!head.contains("authorization:"));
    assert_eq!(payload, json!({"local_token_list":[]}));
    let data = qr_data_url(&qr.content).unwrap();
    let png = STANDARD
        .decode(data.strip_prefix("data:image/png;base64,").unwrap())
        .unwrap();
    assert!(image::load_from_memory_with_format(&png, image::ImageFormat::Png).is_ok());

    let (client, capture) = fixture(200, r#"{"status":"confirmed_but_need_verifycode"}"#).await;
    let result = client
        .qr_status(BASE_URL, &qr.key, Some("0012"))
        .await
        .unwrap();
    assert!(matches!(result, LoginStatus::NeedPin));
    let (head, payload) = capture.await.unwrap();
    assert!(head.starts_with("GET /ilink/bot/get_qrcode_status?qrcode=a%2B%26b&verify_code=0012 "));
    assert!(head.contains("ilink-app-id: bot"));
    assert!(!head.contains("authorization"));
    assert!(!head.contains("x-wechat-uin"));
    assert!(payload.is_null());
}

#[test]
fn login_fails_closed_for_unknown_status_missing_owner_or_foreign_origin() {
    assert!(login_status(&json!({"status":"confirm"}), BASE_URL).is_err());
    let mut confirmed = json!({"status":"confirmed", "bot_token":"test", "ilink_bot_id":"bot"});
    assert!(login_status(&confirmed, BASE_URL).is_err());
    confirmed["ilink_user_id"] = json!("owner");
    confirmed["baseurl"] = json!("https://ilinkai.weixin.qq.com/");
    assert!(
        matches!(login_status(&confirmed, BASE_URL), Ok(LoginStatus::Confirmed {base_url, ..}) if base_url == BASE_URL)
    );
    for invalid in [
        "http://ilinkai.weixin.qq.com",
        "https://ilinkai.weixin.qq.com.evil.invalid",
        "https://ilinkai.weixin.qq.com@evil.invalid",
        "https://127.0.0.1",
        "https://idc-2.weixin.qq.com:8080",
        "https://ilinkai.weixin.qq.com/path",
        "https://idc-.weixin.qq.com",
    ] {
        confirmed["baseurl"] = json!(invalid);
        assert!(login_status(&confirmed, BASE_URL).is_err());
    }
    let mut redirect =
        json!({"status":"scaned_but_redirect","redirect_host":"idc-3.weixin.qq.com"});
    assert!(
        matches!(login_status(&redirect, BASE_URL), Ok(LoginStatus::Redirect(host)) if host == "https://idc-3.weixin.qq.com")
    );
    redirect["redirect_host"] = json!("evil.invalid");
    assert!(login_status(&redirect, BASE_URL).is_err());
}

#[tokio::test]
async fn poll_keeps_uint64_ids_and_scopes_auth_headers_and_cursor() {
    let (client, capture) = fixture(
        200,
        r#"{"ret":0,"get_updates_buf":"next","msgs":[{
        "message_id":18446744073709551615,"from_user_id":"owner","to_user_id":"bot",
        "create_time_ms":1700000000000,"message_type":1,"message_state":2,"context_token":"reply",
        "item_list":[{"type":1,"text_item":{"text":"/状态"}}]
    }]}"#,
    )
    .await;
    let batch = client
        .poll(BASE_URL, "fixture-token", "previous")
        .await
        .unwrap();
    assert_eq!(batch.cursor.as_deref(), Some("next"));
    assert_eq!(batch.messages.len(), 1);
    assert_eq!(batch.messages[0].id, u64::MAX.to_string());
    assert_eq!(batch.messages[0].context_token.as_deref(), Some("reply"));
    let (head, payload) = capture.await.unwrap();
    assert!(head.starts_with("POST /ilink/bot/getupdates "));
    assert!(head.contains("authorization: Bearer fixture-token"));
    assert!(head.contains("ilink-app-clientversion: 132106"));
    assert_eq!(payload["get_updates_buf"], "previous");
    assert!(payload.get("sync_buf").is_none());
    assert!(
        payload["base_info"]["bot_agent"]
            .as_str()
            .unwrap()
            .starts_with("GetRich/")
    );
}

#[test]
fn skip_groups_bot_echoes_partial_deleted_and_mixed_items_and_quoted_commands() {
    let valid = json!({
        "message_id":"123","from_user_id":"owner","to_user_id":"bot","create_time_ms":1700000000000_i64,
        "message_type":1, "message_state":2,
        "item_list":[{"type":1,"text_item":{"text":"收到"},"ref_msg":{"message_item":{"text_item":{"text":"/状态"}}}}]
    });
    assert_eq!(direct_text(&valid).unwrap().text, "收到");
    for (key, value) in [
        ("group_id", json!("group")),
        ("message_type", json!(2)),
        ("message_state", json!(1)),
        ("delete_time_ms", json!(99)),
        ("from_user_id", json!("")),
        ("to_user_id", json!("")),
        ("message_id", json!(0)),
        ("message_id", json!(1.5)),
        (
            "item_list",
            json!([{"type":1, "text_item":{"text":"/状态"}},{"type":2}]),
        ),
        (
            "item_list",
            json!([{"type":1, "text_item":{"text":"/状态"},"is_completed":false}]),
        ),
    ] {
        let mut msg = valid.clone();
        msg[key] = value;
        assert!(direct_text(&msg).is_none(), "{key}");
    }
    assert!(
        batch(&json!({"ret":0,"get_updates_buf":"","sync_buf":"obsolete"}))
            .unwrap()
            .cursor
            .is_none()
    );
    assert!(batch(&json!({"msgs":{}, "get_updates_buf":"next"})).is_err());
}

#[tokio::test]
async fn send_checks_transport_business_status_and_server_id() {
    for (status, response, expected) in [
        (
            200,
            r#"{"ret":0,"message_id":"9007199254740993"}"#,
            Ok("9007199254740993".to_owned()),
        ),
        (200, r#"{"ret":0}"#, Err(Error::Uncertain)),
        (200, r#"{"ret":1,"message_id":"123"}"#, Err(Error::Refused)),
        (200, r#"{"errcode":-14,"ret":0}"#, Err(Error::Expired)),
        (200, r#"{"errcode":1,"ret":0}"#, Err(Error::Refused)),
        (200, "", Err(Error::Uncertain)),
        (429, "", Err(Error::RateLimited)),
        (503, "", Err(Error::Uncertain)),
    ] {
        let (client, capture) = fixture(status, response).await;
        assert_eq!(
            client
                .send(BASE_URL, "token", "owner", "context", "request", "回复")
                .await,
            expected
        );
        let (head, body) = capture.await.unwrap();
        assert!(head.starts_with("POST /ilink/bot/sendmessage "));
        assert_eq!(
            body["msg"],
            json!({
                "from_user_id":"", "to_user_id":"owner", "client_id":"request",
                "message_type":2, "message_state":2, "context_token":"context",
                "item_list":[{"type":1,"text_item":{"text":"回复"}}]
            })
        );
    }
}

#[test]
fn registry_accepts_only_the_exact_package_and_stable_versions() {
    let valid = json!({"name":PACKAGE,"version":PROTOCOL_VERSION});
    assert_eq!(stable_version(&valid).unwrap(), PROTOCOL_VERSION);
    for version in ["3.0.0-beta-1", "2.9", "2.3.+2", "2.03.5", "1.2.3.4"] {
        assert!(stable_version(&json!({"name":PACKAGE,"version":version})).is_err());
    }
    assert!(stable_version(&json!({"name":"other","version":"3.0.0"})).is_err());
}
