use super::{AccountSessionStore, Arc, build_router, test_state};
use getrich_db::account::AccountMailPreferencesStore;
use getrich_db::notifications::{NewNotificationEvent, UnifiedNotificationStore};
use getrich_server::state::{MailForegroundHub, NotificationRuntime, notification_subject};
use serde_json::json;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use uuid::Uuid;

const EMAIL: &str = "admin@example.test";
const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires app/backend/tests/run-rust-postgres.sh and disposable getrich_push_test"]
async fn online_delivery_over_http() {
    let dsn = std::env::var("GETRICH_PUSH_TEST_APP_URL").unwrap();
    let db = url::Url::parse(&dsn).unwrap();
    assert_eq!(db.host_str(), Some("127.0.0.1"));
    assert!(db.port().is_some_and(|port| port > 1023 && port != 5432));
    assert_eq!(db.path(), "/getrich_push_test");
    assert_eq!(db.username(), "getrich_mail_app");
    let pool = getrich_db::pool::open_url_pool(&dsn, 5).await.unwrap();
    let browser_dist = std::env::var_os("GETRICH_NOTIFICATION_DIST");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");
    let mut shared = test_state(browser_dist.clone().map(Into::into).unwrap_or_default());
    let state = Arc::get_mut(&mut shared).unwrap();
    state.config.dev_mode = true;
    state.config.mail_provider = super::MailProviderMode::Gmail;
    state.config.port = addr.port();
    state.config.public_port = addr.port();
    state.config.public_origin = origin.clone();
    state.config.allowed_hosts = vec![addr.to_string()];
    state.config.admin_email = Some(EMAIL.into());
    let subject = notification_subject(&state.config, EMAIL);
    let sessions = Arc::new(AccountSessionStore::new(
        Some(VERIFIER.into()),
        Some(EMAIL.into()),
        false,
        addr.port(),
    ));
    state.sessions = Some(sessions.clone());
    let prefs = AccountMailPreferencesStore::new(pool.clone());
    prefs
        .update(
            &subject,
            &serde_json::from_value(json!({
                "browserNotificationsEnabled":true,"mailNotificationsEnabled":true,
                "mailNotificationPreview":true,"mailNotificationScope":"all",
                "chatNotificationsEnabled":true,"taskNotificationsEnabled":true
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    state.prefs_store = Some(prefs);
    state.tasks = Some(getrich_db::tasks::TaskStore::new(pool.clone()));
    let runtime = Arc::new(NotificationRuntime {
        store: UnifiedNotificationStore::new(pool.clone()),
        foreground: Arc::new(MailForegroundHub::new()),
    });
    state.notifications = Some(runtime.clone());
    let (stop, rx) = tokio::sync::watch::channel(false);
    let worker = getrich_server::notifications::start(state, rx).unwrap();
    let server =
        tokio::spawn(async move { axum::serve(listener, build_router(shared)).await.unwrap() });

    let enqueue = |kind: &str| {
        let event = NewNotificationEvent {
            event_key: Uuid::new_v4().simple().to_string(),
            kind: kind.into(),
            workspace_scope: "local-preview".into(),
            recipient_subject: subject.clone(),
            source_account_id: "a".repeat(64),
            channel: (kind == "chat_message").then(|| "instagram".to_string()),
            target_type: match kind {
                "task_reminder" => "task_detail",
                "chat_message" => "chat_conversation",
                _ => "mail_thread",
            }
            .into(),
            target_payload: json!({"threadId":Uuid::new_v4(),"taskId":Uuid::new_v4(),
               "accountId":"fixture","conversationId":"conversation","senderEmail":"sender@example.test"}),
            sender_label: Some("Synthetic sender".into()),
            title_label: Some("Synthetic notice".into()),
            preview_snippet: Some("Synthetic preview".into()),
        };
        let r = runtime.clone();
        async move {
            let id = r.store.enqueue_event_tx(&event).await.unwrap().unwrap();
            assert!(r.store.enqueue_event_tx(&event).await.unwrap().is_none());
            id
        }
    };
    let (token, _) = sessions
        .authenticate(EMAIL, "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let post = |path: &str| {
        client
            .post(format!("{origin}/api/account/notifications/{path}"))
            .header("Origin", &origin)
            .header("Cookie", format!("getrich_session_{}={token}", addr.port()))
    };
    let wait = post("wait")
        .json(&json!({"surface":"foreground","timeZone":"UTC"}))
        .send();
    let (response, id) = tokio::join!(wait, enqueue("mail_new"));
    let offer = response
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    let receipt = offer["event"]["receipt"]
        .as_str()
        .expect("worker did not deliver");
    for expected in [true, false] {
        let answer = post("claim")
            .json(&json!({"receipt":receipt,"accept":true}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<serde_json::Value>()
            .await
            .unwrap();
        assert_eq!(answer["accepted"], expected);
    }
    let mut ids = vec![id];
    if browser_dist.is_some() {
        let mut child = tokio::process::Command::new("node")
            .arg("../../../../scripts/browser/notification-delivery.mjs")
            .arg(&origin)
            .env_clear()
            .envs(
                ["PATH", "HOME", "TMPDIR", "CHROME_BINARY"]
                    .into_iter()
                    .filter_map(|key| std::env::var_os(key).map(|value| (key, value))),
            )
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        while let Some(line) =
            tokio::time::timeout(std::time::Duration::from_secs(45), lines.next_line())
                .await
                .unwrap()
                .unwrap()
        {
            if let Some(kind) = line.strip_prefix("offer ") {
                ids.push(enqueue(kind).await);
            } else {
                println!("{line}");
            }
        }
        assert!(child.wait().await.unwrap().success());
        assert_eq!(ids.len(), 5);
    }
    for id in ids {
        let deliveries:i64 = sqlx::query_scalar("SELECT count(*) FROM facai.notification_deliveries WHERE event_id=$1 AND status='foreground_sent'")
            .bind(id).fetch_one(&pool).await.unwrap();
        assert_eq!(deliveries, 1);
    }
    stop.send(true).unwrap();
    worker.await.unwrap();
    server.abort();
}
