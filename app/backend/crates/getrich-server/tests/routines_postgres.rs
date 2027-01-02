use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::Utc;
use getrich_core::crypto::CredentialCrypto;
use getrich_db::{pool::open_url_pool, tasks::TaskStore};
use getrich_server::{
    auth::AccountSessionStore,
    config::{AppConfig, MailProviderMode, RuntimeMode},
    routes::build_router,
    state::{AppState, build_agent_subsystems},
};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::sync::Arc;
use tower::ServiceExt;
use uuid::Uuid;

const ROUTINES: &str = "/api/account/routines";
async fn tick(store: &TaskStore, sessions: &AccountSessionStore) -> Result<(), &'static str> {
    getrich_server::routines::tick(store, sessions, |_| async {
        panic!("unexpected external action")
    })
    .await
}
const HOST: &str = "127.0.0.1:4180";

struct Client {
    app: Router,
    state: Arc<AppState>,
    cookie: String,
    sessions: Arc<AccountSessionStore>,
}

impl Client {
    async fn new(store: &TaskStore, email: &str, verifier: &str, password: &str) -> Self {
        let config = AppConfig {
            runtime: RuntimeMode::Host,
            mail_provider: MailProviderMode::None,
            dev_mode: false,
            port: 4180,
            public_port: 4180,
            public_origin: format!("http://{HOST}"),
            allowed_hosts: vec![HOST.into()],
            admin_email: Some(email.into()),
            admin_verifier: Some(verifier.into()),
            production_admin: false,
            local_mail_sync: false,
            frankfurter_defaults: None,
            web_push_enabled: false,
            web_push_vapid_file: String::new(),
            mail_pixel_origin: None,
            app_data_dir: std::env::temp_dir().join(Uuid::new_v4().to_string()),
            dist_dir: std::env::temp_dir().join("routines-test-dist"),
        };
        let sessions = AccountSessionStore::new(
            config.admin_verifier.clone(),
            config.admin_email.clone(),
            true,
            config.public_port,
        );
        let (token, _) = sessions.authenticate(email, password, None).await.unwrap();
        let cookie = sessions.cookie_header(&token, 600);
        let (codex, codex_enabled, agent_runtime) =
            build_agent_subsystems(&config.app_data_dir, false);
        let sessions = Arc::new(sessions);
        let state = Arc::new(AppState {
            config,
            crypto: Some(
                CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                    .unwrap(),
            ),
            sessions: Some(sessions.clone()),
            prefs_store: None,
            mail_translation: None,
            crm_store: None,
            frankfurter_store: None,
            frankfurter_mem: Default::default(),
            http_client: getrich_integrations::http_client_builder().build().unwrap(),
            gmail_client: getrich_integrations::gmail::GmailClient::new(),
            gmail_store: None,
            gmail_token_manager: getrich_server::gmail_auth::GmailTokenManager::new(),
            mail: None,
            push: None,
            notifications: None,
            tasks: Some(store.clone()),
            integrations: None,
            codex,
            codex_enabled,
            agent_runtime,
            agent_store: None,
            infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
            webdav: Arc::new(getrich_server::webdav_dav::WebDavRuntime::disabled()),
        });
        Self {
            app: build_router(state.clone()),
            state,
            sessions,
            cookie: cookie.split(';').next().unwrap().into(),
        }
    }

    async fn send(&self, req: Request<Body>, expected: StatusCode) -> Value {
        let path = req.uri().to_string();
        let response = self.app.clone().oneshot(req).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        let diagnostic = if status == StatusCode::BAD_REQUEST {
            std::str::from_utf8(&bytes).unwrap_or_default()
        } else {
            ""
        };
        assert_eq!(status, expected, "{path} {diagnostic}");
        if expected.is_success() {
            serde_json::from_slice(&bytes).unwrap()
        } else {
            Value::Null
        }
    }

    fn request(&self, method: &str, path: &str, body: &Value) -> Request<Body> {
        let mut req = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, HOST)
            .header(header::ORIGIN, format!("http://{HOST}"))
            .header(header::COOKIE, &self.cookie);
        if body.is_null() {
            req.body(Body::empty()).unwrap()
        } else {
            req = req.header(header::CONTENT_TYPE, "application/json");
            req.body(Body::from(body.to_string())).unwrap()
        }
    }

    async fn get(&self, path: &str) -> Value {
        self.send(self.request("GET", path, &Value::Null), StatusCode::OK)
            .await
    }

    async fn post(&self, path: &str, payload: &Value) -> Value {
        self.send(self.request("POST", path, payload), StatusCode::OK)
            .await
    }
}

fn delivery(key: &Value, id: Uuid, body: &str, skew_seconds: i64) -> Request<Body> {
    let secret = key["secret"]
        .as_str()
        .unwrap()
        .strip_prefix("whsec_")
        .unwrap();
    let timestamp = Utc::now().timestamp() + skew_seconds;
    let mut mac = Hmac::<Sha256>::new_from_slice(&STANDARD.decode(secret).unwrap()).unwrap();
    mac.update(format!("{id}.{timestamp}.{body}").as_bytes());
    let signature = STANDARD.encode(mac.finalize().into_bytes());
    Request::post(key["path"].as_str().unwrap())
        .header(header::HOST, HOST)
        .header(header::CONTENT_TYPE, "application/json")
        .header("webhook-id", id.to_string())
        .header("webhook-timestamp", timestamp)
        .header("webhook-signature", format!("v1,{signature}"))
        .body(Body::from(body.to_owned()))
        .unwrap()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL via app/backend/tests/run-rust-postgres.sh"]
async fn authenticated_routines_and_signed_webhooks_create_tasks_once() {
    let url = std::env::var("GETRICH_ROUTINES_TEST_DB_URL").expect("disposable PostgreSQL fixture");
    let pool = open_url_pool(&url, 8).await.unwrap();
    let store = TaskStore::new(pool.clone());
    // Same synthetic account fixtures as the CRM / Tasks HTTP regression.
    let owner = Client::new(
        &store,
        "admin@example.test",
        "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036",
        "correct-horse-battery-staple",
    ).await;
    let other = Client::new(
        &store,
        "other-crm-http@example.test",
        "0123456789abcdef0123456789abcdef:688e65dcbb36a46c17194c26b738160ab7ed652517454ba9b48f6763f5959f89",
        "only-used-by-the-test-fixture",
    ).await;
    let mut anonymous = owner.request("GET", ROUTINES, &Value::Null);
    anonymous.headers_mut().remove(header::COOKIE);
    owner.send(anonymous, StatusCode::UNAUTHORIZED).await;

    let marker = Uuid::new_v4();
    let tasks = format!("/api/account/tasks?originType=routine&search={marker}");
    let sample = json!({"name":marker,"html":"<script>ignore</script><b>需要报价</b>"}).to_string();
    let [html, condition, task] = [(); 3].map(|_| Uuid::new_v4());
    let mut definition = json!({
        "schemaVersion":1, "first":html, "trigger":{"kind":"manual"},
        "nodes":[
            {"kind":"html","id":html,"field":"html","output":"body","next":condition},
            {"kind":"condition","id":condition,"field":"body","operator":"contains","value":"报价","next":task},
            {"kind":"task","id":task,"title":"跟进 {{name}}","description":"{{body}}",
             "priority":"high","dueHours":24,"remind":true}
        ]
    });
    let preview = owner
        .post(
            &format!("{ROUTINES}/preview"),
            &json!({"definition":definition,"sample":sample}),
        )
        .await;
    assert_eq!(preview["steps"][2]["taskTitle"], format!("跟进 {marker}"));
    tick(&store, &owner.sessions).await.unwrap();
    assert_eq!(owner.get(&tasks).await["items"], json!([]));

    let rule = owner
        .post(
            ROUTINES,
            &json!({
                "definition":definition,"name":"报价跟进","publish":true
            }),
        )
        .await;
    let id = rule["id"].as_str().unwrap();
    let run_path = format!("{ROUTINES}/{id}/run");
    let start = json!({"requestId":Uuid::new_v4(),"sample":sample});
    other
        .send(
            other.request("POST", &run_path, &start),
            StatusCode::NOT_FOUND,
        )
        .await;
    let (first, duplicate) =
        tokio::join!(owner.post(&run_path, &start), owner.post(&run_path, &start));
    assert!(first["id"].is_string());
    assert_eq!(first["id"], duplicate["id"]);

    // Edit the definition while the old version has already been queued.
    definition["trigger"]["kind"] = json!("webhook");
    definition["nodes"][2]["title"] = json!("网站 {{name}} {{date}}");
    let publish = json!({
        "id":id,"revision":rule["revision"],"name":"网页询盘","definition":definition,"publish":true
    });
    let updated = owner.post(ROUTINES, &publish).await;
    owner
        .send(
            owner.request("POST", ROUTINES, &publish),
            StatusCode::CONFLICT,
        )
        .await;
    tick(&store, &owner.sessions).await.unwrap();
    let result = owner.get(&tasks).await;
    assert_eq!(result["items"].as_array().unwrap().len(), 1);
    let task_id = result["items"][0]["id"].as_str().unwrap();
    let task_path = format!("/api/account/tasks/{task_id}");
    let record = owner.get(&task_path).await;
    assert_eq!(record["title"], format!("跟进 {marker}"));
    assert_eq!(record["description"], "需要报价");
    assert_eq!(record["originType"], "routine");
    assert_eq!(record["status"], "not_started");
    assert_eq!(record["priority"], "high");
    assert_eq!(record["reminder"]["preset"], "at_due");
    let history_path = format!("{ROUTINES}/history?taskId={task_id}");
    let history = owner.get(&history_path).await;
    assert_eq!(history["runs"][0]["id"], first["id"]);
    assert_eq!(history["runs"][0]["status"], "succeeded");
    assert_eq!(history["runs"][0]["steps"][2]["taskId"], task_id);
    assert_eq!(other.get(&history_path).await["runs"], json!([]));
    assert_eq!(other.get(&tasks).await["items"], json!([]));
    assert_eq!(owner.get(ROUTINES).await["lastTaskId"], task_id);

    let key = owner
        .post(&format!("{ROUTINES}/{id}/rotate-key"), &Value::Null)
        .await;
    let event = Uuid::new_v4();
    let signed = || delivery(&key, event, &sample, 0);
    let mut tampered = signed();
    *tampered.body_mut() = Body::from(format!("{sample} "));
    for invalid in [tampered, delivery(&key, event, &sample, -3600)] {
        let response = owner.app.clone().oneshot(invalid).await.unwrap();
        assert!(response.status().is_client_error());
    }
    let before = Utc::now().date_naive();
    let (delivery_a, delivery_b) = tokio::join!(
        owner.send(signed(), StatusCode::ACCEPTED),
        owner.send(signed(), StatusCode::ACCEPTED),
    );
    let after = Utc::now().date_naive();
    assert!(delivery_a["runId"].is_string());
    assert_eq!(delivery_a["runId"], delivery_b["runId"]);
    tick(&store, &owner.sessions).await.unwrap();
    let items = owner.get(&tasks).await;
    let items = items["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!([before, after].iter().any(|date| {
        items
            .iter()
            .any(|task| task["title"] == format!("网站 {marker} {date}"))
    }));
    let supplied = Uuid::new_v4();
    let body = json!({"name":supplied,"date":"2025-03-09","html":"报价"}).to_string();
    owner
        .send(
            delivery(&key, Uuid::new_v4(), &body, 0),
            StatusCode::ACCEPTED,
        )
        .await;
    tick(&store, &owner.sessions).await.unwrap();
    let explicit = owner
        .get(&format!(
            "/api/account/tasks?originType=routine&search={supplied}"
        ))
        .await;
    assert_eq!(
        explicit["items"][0]["title"],
        format!("网站 {supplied} 2025-03-09")
    );
    let stopped = owner
        .post(
            &format!("{ROUTINES}/{id}/toggle"),
            &json!({"revision":updated["revision"],"enabled":false}),
        )
        .await;
    assert_eq!(stopped["enabled"], false);
    let paused = delivery(&key, Uuid::new_v4(), &sample, 0);
    assert!(
        owner
            .app
            .clone()
            .oneshot(paused)
            .await
            .unwrap()
            .status()
            .is_client_error()
    );
    verify_scheduled_delay(&owner, &store, &pool).await;
    verify_customer_retry(&owner, &store).await;
    verify_http_dispatch(&owner, &store, &pool).await;
    verify_chat_and_scripts(&owner, &other, &store, &pool).await;
    let revoked = owner
        .post(
            &run_path,
            &json!({"requestId":Uuid::new_v4(),"sample":sample}),
        )
        .await;
    tick(&store, &other.sessions).await.unwrap();
    let after_change = owner.get(&format!("{ROUTINES}/history?ruleId={id}")).await;
    assert_eq!(after_change["runs"][0]["id"], revoked["id"]);
    assert_eq!(after_change["runs"][0]["status"], "failed");
    assert_eq!(
        owner.get(&tasks).await["items"].as_array().unwrap().len(),
        2
    );
    Box::pin(verify_delivery(owner, &pool)).await;
}

#[path = "support/routine_actions.rs"]
mod actions;
use actions::{verify_delivery, verify_http_dispatch};

async fn verify_chat_and_scripts(
    owner: &Client,
    other: &Client,
    store: &TaskStore,
    pool: &sqlx::PgPool,
) {
    use getrich_core::chat::{
        AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState, NormalizedWebhookEvent,
        NormalizedWebhookEventKind,
    };
    use getrich_db::chat::{ChatConnectionStore, UpsertChatConnection};
    use getrich_server::chat::inbound::process_native_event_within_tx;
    let chat = ChatConnectionStore::new(pool.clone());
    let ws = chat.studio_workspace_id().await.unwrap().unwrap();
    let conn = chat
        .upsert(&UpsertChatConnection {
            workspace_id: ws,
            account_subject: None,
            channel: ChatChannel::Website,
            provider: ChatProviderKind::NativeWebsite,
            provider_integration_ref: "native_website",
            provider_account_id: "routine-site",
            native_account_ref: None,
            display_name: "Fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        })
        .await
        .unwrap();
    let marker = Uuid::new_v4();
    let [script, check, task, other_branch] = [(); 4].map(|_| Uuid::new_v4());
    let mut script_only = json!({"name":"只计算","publish":true,"definition":{
        "schemaVersion":1,"trigger":{"kind":"chat"},"first":script,
        "nodes":[{"id":script,"kind":"script","code":"return (","output":"result"}]
    }});
    owner
        .send(
            owner.request("POST", ROUTINES, &script_only),
            StatusCode::BAD_REQUEST,
        )
        .await;
    script_only["definition"]["nodes"][0]["code"] =
        json!("return { quote: input.text.includes('报价'), title: input.name.trim() };");
    let passive = owner.post(ROUTINES, &script_only).await;
    let mut rule = script_only.clone();
    rule["name"] = json!("按条件生成");
    rule["definition"]["trigger"] =
        json!({"kind":"chat","channel":"website","sourceAccountId":conn.connection_id});
    let nodes = rule["definition"]["nodes"].as_array_mut().unwrap();
    nodes[0]["next"] = json!(check);
    nodes.push(json!({"id":check,"kind":"condition","field":"result.quote","operator":"equals","value":"true","next":task,"otherwise":other_branch}));
    nodes.push(json!({"id":task,"kind":"task","title":format!("{marker} {{{{result.title}}}}")}));
    nodes.push(json!({"id":other_branch,"kind":"script","output":"unused","code":"throw Error('private');"}));
    let preview = owner
        .post(
            &format!("{ROUTINES}/preview"),
            &json!({"definition":rule["definition"],
        "sample":json!({"text":"报价","name":" A "}).to_string()}),
        )
        .await;
    let output: Value =
        serde_json::from_str(preview["steps"][0]["outputJson"].as_str().unwrap()).unwrap();
    assert_eq!(output, json!({"quote":true,"title":"A"}));
    assert_eq!(preview["steps"][2]["taskTitle"], format!("{marker} A"));
    let saved = owner.post(ROUTINES, &rule).await;
    other.post(ROUTINES, &rule).await;
    let id = saved["id"].as_str().unwrap();
    let history = format!("{ROUTINES}/history?ruleId={id}");
    let tasks = format!("/api/account/tasks?originType=routine&search={marker}");
    for filter in [
        json!({"kind":"chat","channel":"facebook"}),
        json!({"kind":"chat","sourceAccountId":"not-this-account"}),
        json!({"kind":"mail"}),
    ] {
        let mut mismatch = rule.clone();
        mismatch["definition"]["trigger"] = filter;
        owner.post(ROUTINES, &mismatch).await;
    }
    let event = |mid: &str, text: &str, ms: Option<i64>| NormalizedWebhookEvent {
        event_ms: ms,
        interaction: None,
        provider: conn.provider,
        channel: Some(conn.channel),
        event_id: mid.into(),
        provider_account_id: Some(conn.provider_account_id.clone()),
        external_thread_key: Some("thread-1".into()),
        external_message_id: Some(mid.into()),
        sender_name: Some(" B ".into()),
        attachments: vec![],
        message_preview: Some(text.into()),
        kind: NormalizedWebhookEventKind::MessageReceived,
    };
    let mut tx = pool.begin().await.unwrap();
    process_native_event_within_tx(
        &owner.state,
        &mut tx,
        &conn,
        event("rollback", "报价", None),
    )
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    let mut tx = pool.begin().await.unwrap();
    for msg in [
        event("initial", "报价", Some(1)),
        event("fresh", "报价", None),
        event("fresh", "报价", None),
        event("failure", "其他", None),
    ] {
        process_native_event_within_tx(&owner.state, &mut tx, &conn, msg)
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
    let staged: i64 =
        sqlx::query_scalar("SELECT count(*) FROM facai.routine_inbox WHERE source='chat'")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(staged, 4);
    owner
        .post(
            &format!("{ROUTINES}/{id}/toggle"),
            &json!({"revision":saved["revision"],"enabled":false}),
        )
        .await;
    let (one, two) = tokio::join!(tick(store, &owner.sessions), tick(store, &owner.sessions));
    one.unwrap();
    two.unwrap();
    let runs = owner.get(&history).await;
    let runs = runs["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 2);
    assert!(runs.iter().all(|r| r["source"] == "chat"));
    assert_eq!(
        runs.iter().filter(|r| r["status"] == "succeeded").count(),
        1
    );
    let failed = runs.iter().find(|r| r["status"] == "failed").unwrap();
    assert_eq!(failed["steps"][2]["kind"], "script");
    assert!(!failed.to_string().contains("private"));
    let only = format!(
        "{ROUTINES}/history?ruleId={}",
        passive["id"].as_str().unwrap()
    );
    let records = owner.get(&only).await;
    assert_eq!(records["runs"].as_array().unwrap().len(), 2);
    assert!(
        records["runs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["status"] == "succeeded" && r["steps"][0]["taskId"].is_null())
    );
    let results = owner.get(&tasks).await;
    assert_eq!(results["items"].as_array().unwrap().len(), 1);
    let detail = owner
        .get(&format!(
            "/api/account/tasks/{}",
            results["items"][0]["id"].as_str().unwrap()
        ))
        .await;
    assert_eq!(detail["title"], format!("{marker} B"));
    assert_eq!(detail["links"][0]["entityRef"], "thread-1");
    assert_eq!(
        detail["links"][0]["sourceAccountRef"],
        conn.connection_id.to_string()
    );
    let mut tx = pool.begin().await.unwrap();
    process_native_event_within_tx(&owner.state, &mut tx, &conn, event("revoked", "报价", None))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    chat.set_enabled(ws, conn.connection_id, false)
        .await
        .unwrap();
    tick(store, &owner.sessions).await.unwrap();
    assert_eq!(owner.get(&only).await["runs"][0]["status"], "failed");
    assert_eq!(
        owner.get(&history).await["runs"].as_array().unwrap().len(),
        2
    );
    owner
        .post(
            &format!("{ROUTINES}/{id}/run"),
            &json!({"requestId":Uuid::new_v4(),"sample":json!({
        "conversationId":"spoof","sourceAccountId":conn.connection_id,"name":"C","text":"报价"
    }).to_string()}),
        )
        .await;
    tick(store, &owner.sessions).await.unwrap();
    let run = owner.get(&history).await;
    let manual = run["runs"][0]["steps"][2]["taskId"].as_str().unwrap();
    assert_eq!(
        owner.get(&format!("/api/account/tasks/{manual}")).await["links"],
        json!([])
    );
}

async fn verify_customer_retry(owner: &Client, store: &TaskStore) {
    let [first, second, company] = [(); 3].map(|_| Uuid::new_v4());
    let saved = owner
        .post(
            ROUTINES,
            &json!({
                "name":"跟进公司","publish":true,
                "definition":{
                    "schemaVersion":1, "trigger":{"kind":"manual"}, "first":first,
                    "nodes":[
                        {"id":first,"kind":"task","title":"检查客户档案","next":second},
                        {"id":second,"kind":"task","title":"安排回访","customerRef":"{{company}}"}
                    ]
                }
            }),
        )
        .await;
    let rule = saved["id"].as_str().unwrap();
    let history = format!("{ROUTINES}/history?ruleId={rule}");
    let run = owner
        .post(
            &format!("{ROUTINES}/{rule}/run"),
            &json!({
                "requestId":Uuid::new_v4(),"sample":json!({"company":company}).to_string()
            }),
        )
        .await;
    tick(store, &owner.sessions).await.unwrap();
    let failed = owner.get(&history).await;
    let previous = &failed["runs"][0];
    assert_eq!(previous["status"], "failed");
    assert_eq!(previous["steps"][0]["status"], "succeeded");
    assert_eq!(previous["steps"][1]["status"], "failed");
    let ws = store
        .resolve_workspace_id("admin@example.test")
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO facai.customers (id,workspace_id,account_subject,name,kind)
        VALUES($1,$2,'admin@example.test','测试公司','company')",
    )
    .bind(company)
    .bind(ws)
    .execute(store.pool())
    .await
    .unwrap();
    let retry = format!("{ROUTINES}/{}/retry", run["id"].as_str().unwrap());
    owner.post(&retry, &Value::Null).await;
    tick(store, &owner.sessions).await.unwrap();
    let result = owner.get(&history).await;
    let current = &result["runs"][0];
    assert_eq!(current["status"], "succeeded");
    assert_eq!(
        current["steps"][0]["taskId"],
        previous["steps"][0]["taskId"]
    );
    let id = current["steps"][1]["taskId"].as_str().unwrap();
    let task = owner.get(&format!("/api/account/tasks/{id}")).await;
    assert_eq!(task["customerLabel"], "测试公司");
    assert_eq!(task["links"][0]["entityRef"], company.to_string());
    owner
        .send(
            owner.request("POST", &retry, &Value::Null),
            StatusCode::CONFLICT,
        )
        .await;
}

async fn verify_scheduled_delay(owner: &Client, store: &TaskStore, pool: &sqlx::PgPool) {
    let slot = Utc::now() - chrono::Duration::minutes(5);
    let marker = Uuid::new_v4();
    let tasks = format!("/api/account/tasks?originType=routine&search={marker}");
    let delay = Uuid::new_v4();
    let task = Uuid::new_v4();
    let saved = owner.post(ROUTINES, &json!({
        "name":"每日核对","publish":true,
        "definition":{
            "schemaVersion":1,
            "trigger":{"kind":"schedule","timezone":"UTC","time":slot.format("%H:%M").to_string()},
            "first":delay,
            "nodes":[
                {"id":delay,"kind":"delay","minutes":15,"next":task},
                {"id":task,"kind":"task","title":format!("{marker} {{{{date}}}}")}
            ]
        }
    })).await;
    let id = Uuid::parse_str(saved["id"].as_str().unwrap()).unwrap();
    assert!(saved["nextFireAt"].is_string());
    // Advance only this synthetic rule and its one delayed job, never the wall clock.
    sqlx::query("UPDATE facai.routines SET next_fire_at=$2 WHERE id=$1")
        .bind(id)
        .bind(slot)
        .execute(pool)
        .await
        .unwrap();
    let (a, b) = tokio::join!(tick(store, &owner.sessions), tick(store, &owner.sessions));
    a.unwrap();
    b.unwrap();
    assert_eq!(owner.get(&tasks).await["items"], json!([]));
    let pending = sqlx::query_scalar::<_, Uuid>(
        "SELECT j.id FROM facai.background_jobs j
         JOIN facai.routine_step_runs s ON s.job_id=j.id
         JOIN facai.routine_runs r ON s.run_id=r.id
         WHERE r.rule_id=$1 AND r.source='schedule' AND r.status='waiting'
           AND j.status='pending' AND j.next_run_at>now()",
    )
    .bind(id)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(pending.len(), 1);
    owner
        .post(
            &format!("{ROUTINES}/{id}/toggle"),
            &json!({"revision":saved["revision"],"enabled":false}),
        )
        .await;
    sqlx::query("UPDATE facai.background_jobs SET next_run_at=now() WHERE id=$1")
        .bind(pending[0])
        .execute(pool)
        .await
        .unwrap();
    let reopened = TaskStore::new(pool.clone());
    tick(&reopened, &owner.sessions).await.unwrap();
    let after = owner.get(&tasks).await;
    assert_eq!(after["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        after["items"][0]["title"],
        format!("{marker} {}", slot.date_naive())
    );
}
