use super::*;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use getrich_core::chat::{
    AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState, NormalizedWebhookEvent,
    NormalizedWebhookEventKind,
};
use getrich_core::routines::{ActionError, RoutineAction};
use getrich_db::{
    chat::{ChatConnectionStore, ChatConversationStore, UpsertChatConnection},
    gmail::{GmailOAuthTokens, PostgresGmailStore},
    integration_settings::IntegrationSettingsStore,
};
use getrich_server::{
    chat::inbound::process_native_event_within_tx,
    gmail_send::GmailSendJobPayload,
    integration_settings::{IntegrationAdministration, SavedGmailSettings},
    routines::{tick as run, tick_app},
};
use std::sync::atomic::{AtomicUsize, Ordering};

#[path = "routine_ai.rs"]
mod routine_ai;

pub(super) async fn verify_http_dispatch(owner: &Client, store: &TaskStore, pool: &sqlx::PgPool) {
    let [first, task] = [(); 2].map(|_| Uuid::new_v4());
    let definition = json!({"schemaVersion":1,"first":first,"trigger":{"kind":"manual"},"nodes":[
        {"id":first,"kind":"http","url":"https://orders.example.test/lookup?q={{key}}","method":"POST","body":r#"{"item":"{{item}}","name":"Hi {{key}}"}"#,"output":"response","next":task},
        {"id":task,"kind":"task","title":"确认 {{response.body.rows.0.id}}"}
    ]});
    let sample=json!({"key":"a&b","item":{"id":1},"response":{"status":200,"body":{"rows":[{"id":"preview"}]}}}).to_string();
    let preview = owner
        .post(
            &format!("{ROUTINES}/preview"),
            &json!({"definition":definition,"sample":sample}),
        )
        .await;
    assert_eq!(preview["steps"][1]["taskTitle"], "确认 preview");
    let saved = owner
        .post(
            ROUTINES,
            &json!({"name":"查订单","publish":true,"definition":definition}),
        )
        .await;
    assert_eq!(saved["publishedActions"], json!(["http"]));
    let id = saved["id"].as_str().unwrap();
    let path = format!("{ROUTINES}/{id}/run");
    let history = format!("{ROUTINES}/history?ruleId={id}");
    for revision in [Value::Null, json!(2)] {
        let outdated = owner.request(
            "POST",
            &path,
            &json!({"sample":sample,"requestId":Uuid::new_v4(),"publishedRevision":revision}),
        );
        owner.send(outdated, StatusCode::CONFLICT).await;
    }
    let start = || json!({"sample":sample,"requestId":Uuid::new_v4(),"publishedRevision":saved["publishedRevision"]});
    let request = start();
    let rec = owner.post(&path, &request).await;
    let calls = AtomicUsize::new(0);
    let send = |req: getrich_core::routines::ActionRequest| {
        calls.fetch_add(1, Ordering::SeqCst);
        async move {
            let RoutineAction::Http { url, body, .. } = req.action else {
                panic!("expected HTTP")
            };
            assert_eq!(url, "https://orders.example.test/lookup?q=a%26b");
            assert_eq!(body.unwrap(), json!({"item":{"id":1},"name":"Hi a&b"}));
            Ok(json!({"status":200,"body":{"rows":[{"id":"actual"}]}}))
        }
    };
    let (a, b) = tokio::join!(
        run(store, &owner.sessions, send),
        run(store, &owner.sessions, send)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(owner.post(&path, &request).await["id"], rec["id"]);
    run(store, &owner.sessions, send).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let history_data = owner.get(&history).await;
    assert_eq!(
        history_data["runs"][0]["steps"][1]["taskTitle"],
        "确认 actual"
    );
    let new = owner.post(&path, &start()).await;
    run(store, &owner.sessions, |_| async {
        Err(ActionError::Uncertain("无法确认请求结果".into()))
    })
    .await
    .unwrap();
    let failed = owner.get(&history).await;
    assert_eq!(failed["runs"][0]["steps"][0]["retryBlocked"], true);
    let retry = format!("{ROUTINES}/{}/retry", new["id"].as_str().unwrap());
    owner
        .send(
            owner.request("POST", &retry, &Value::Null),
            StatusCode::CONFLICT,
        )
        .await;
    // Simulate a worker dying after committing its dispatch fence but before
    // persisting the provider response. No new sender may enter the step.
    let lost = owner.post(&path, &start()).await;
    sqlx::query("UPDATE facai.routine_step_runs SET dispatch_state='sending' WHERE run_id=$1")
        .bind(Uuid::parse_str(lost["id"].as_str().unwrap()).unwrap())
        .execute(pool)
        .await
        .unwrap();
    super::tick(store, &owner.sessions).await.unwrap();
    let lost_history = owner.get(&history).await;
    assert_eq!(lost_history["runs"][0]["steps"][0]["retryBlocked"], true);
    let rejected = owner.post(&path, &start()).await;
    run(store, &owner.sessions, |_| async {
        Err(ActionError::Rejected("未提交".into()))
    })
    .await
    .unwrap();
    let retry = format!("{ROUTINES}/{}/retry", rejected["id"].as_str().unwrap());
    owner.post(&retry, &Value::Null).await;
    run(store, &owner.sessions, send).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

pub(super) async fn verify_delivery(owner: Client, pool: &sqlx::PgPool) {
    // Local-only native website conversation and synthetic Gmail queue.
    // Do not start a mail sender, or allow any provider network requests.
    let chat = ChatConnectionStore::new(pool.clone());
    let ws = chat.studio_workspace_id().await.unwrap().unwrap();
    let conn = chat
        .upsert(&UpsertChatConnection {
            workspace_id: ws,
            account_subject: None,
            channel: ChatChannel::Website,
            provider: ChatProviderKind::NativeWebsite,
            provider_integration_ref: "native_website",
            provider_account_id: "default",
            native_account_ref: Some("default"),
            display_name: "Website",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        })
        .await
        .unwrap();
    let thread = ChatConversationStore::new(pool.clone())
        .get_or_create_website_conversation(
            ws,
            conn.connection_id,
            &"c".repeat(64),
            Some("Visitor"),
            conn.auth_generation,
        )
        .await
        .unwrap()
        .id;
    let crypto = owner.state.crypto.clone().unwrap();
    let settings = IntegrationSettingsStore::new(pool.clone(), crypto.clone());
    let mut admin = IntegrationAdministration::new(settings, false, false, true)
        .await
        .unwrap();
    admin.gmail_origin_override = Some("http://127.0.0.1:1".into());
    admin.gmail.send_replace(Some(SavedGmailSettings {
        enabled: true,
        client_id: "routine-fixture".into(),
        client_secret: "fixture".into(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: true,
        tracking_enabled: false,
    }));
    let gmail = PostgresGmailStore::new(pool.clone(), crypto);
    let grant = "gmail:routines@example.test";
    gmail
        .upsert_account_with_tokens(
            "routine-fixture",
            grant,
            "routines@example.test",
            Some("routines"),
            None,
            &GmailOAuthTokens {
                access_token: "fixture".into(),
                refresh_token: "fixture".into(),
                expires_at_ms: Utc::now().timestamp_millis() + 3600000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
                token_type: "Bearer".into(),
            },
        )
        .await
        .unwrap();
    let mailbox = gmail.mail_notification_account_id(grant);
    drop(owner.app);
    let mut state = Arc::try_unwrap(owner.state).ok().unwrap();
    let (runtime, calls) = routine_ai::runtime();
    state.agent_runtime = runtime;
    let prefs = getrich_db::agent::AgentStore::new(pool.clone());
    prefs
        .update_preferences(
            "admin@example.test",
            &getrich_core::agent::AgentPreferencesPatch {
                default_provider_id: Some("fixture-ai".into()),
                default_model_id: None,
                default_reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    state.agent_store = Some(prefs);
    state.config.mail_provider = MailProviderMode::Gmail;
    state.gmail_store = Some(gmail);
    state.mail = Some(Arc::new(getrich_server::state::MailRuntime {
        archive: Some(getrich_db::mail_archive::MailArchiveStore::new(
            pool.clone(),
        )),
        handles: Default::default(),
        handle_secret: [42; 32],
        picture_cache: Default::default(),
    }));
    state.integrations = Some(admin);
    let state = Arc::new(state);
    let owner = Client {
        app: build_router(state.clone()),
        state: state.clone(),
        ..owner
    };
    let [js, ai, reply, mail, task] = [(); 5].map(|_| Uuid::new_v4());
    let def = json!({"schemaVersion":1,"first":js,"trigger":{"kind":"chat","sourceAccountId":conn.connection_id},"nodes":[
        {"id":js,"kind":"script","code":"return {text: '收到 ' + input.text, to:'team@example.test'}","output":"result","next":ai},
        {"id":ai,"kind":"ai_agent","instruction":routine_ai::INSTRUCTION,"body":"{{result.text}}",
            "jsonOutput":true,"output":"aiResult","next":reply},
        {"id":reply,"kind":"reply_chat","body":"{{aiResult.data.reply}}","output":"chatResult","next":mail},
        {"id":mail,"kind":"send_mail","mailAccountId":mailbox,"to":"{{result.to}}",
            "subject":"客户跟进","body":"{{aiResult.data.reply}}，消息 {{chatResult.messageId}}","output":"mailResult","next":task},
        {"id":task,"kind":"task","title":"检查邮件 {{mailResult.jobId}}"}
    ]});
    let preview = owner
        .post(
            &format!("{ROUTINES}/preview"),
            &json!({"definition":def,"sample":"{\"text\":\"test\"}"}),
        )
        .await;
    assert_eq!(preview["steps"][4]["taskTitle"], "检查邮件 preview");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let saved = owner
        .post(
            ROUTINES,
            &json!({"name":"回复并通知","publish":true,"definition":def}),
        )
        .await;
    assert!(
        saved["publishedActions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|kind| kind == "ai_agent")
    );
    let rule = saved["id"].as_str().unwrap();
    let manual = owner.request(
        "POST",
        &format!("{ROUTINES}/{rule}/run"),
        &json!({"sample":"{\"conversationId\":\"spoof\"}","requestId":Uuid::new_v4(),"publishedRevision":saved["publishedRevision"]}),
    );
    owner.send(manual, StatusCode::BAD_REQUEST).await;
    let mut tx = pool.begin().await.unwrap();
    for (id, text) in [
        ("unique-message", "询价"),
        ("unique-message", "询价"),
        ("malformed-output", "无效输出"),
    ] {
        process_native_event_within_tx(
            &owner.state,
            &mut tx,
            &conn,
            NormalizedWebhookEvent {
                event_ms: None,
                interaction: None,
                provider: conn.provider,
                channel: Some(conn.channel),
                event_id: id.into(),
                provider_account_id: Some(conn.provider_account_id.clone()),
                external_thread_key: Some(thread.to_string()),
                external_message_id: Some(id.into()),
                sender_name: Some("Visitor".into()),
                attachments: vec![],
                message_preview: Some(text.into()),
                kind: NormalizedWebhookEventKind::MessageReceived,
            },
        )
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
    Box::pin(tick_app(&state)).await.unwrap();
    let history = state
        .tasks
        .as_ref()
        .unwrap()
        .routine_history(
            "admin@example.test",
            getrich_db::routines::HistoryFilter {
                rule_id: Some(rule.parse().unwrap()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(history.runs.len(), 2);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let [failed, success] = ["failed", "succeeded"].map(|status| {
        history
            .runs
            .iter()
            .find(|r| r.status == status)
            .unwrap_or_else(|| panic!("missing {status} run: {:?}", history.runs))
    });
    assert_eq!(failed.steps.len(), 2);
    assert_eq!(failed.steps[1].node_id, ai);
    assert_eq!(failed.steps[1].status, "failed");
    let replies: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, body_text FROM facai.chat_messages WHERE conversation_id=$1 AND sender_kind='staff'",
    )
    .bind(thread)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].1, "请告知所需数量");
    let mail_jobs: Vec<(Uuid, sqlx::types::Json<GmailSendJobPayload>)> = sqlx::query_as(
        "SELECT id, payload FROM facai.background_jobs WHERE queue='mail_send' AND workspace_id=$1",
    )
    .bind(getrich_db::jobs::SYSTEM_WORKSPACE_ID)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(mail_jobs.len(), 1);
    let (job, payload) = &mail_jobs[0];
    assert_eq!(payload.recipient_emails, ["team@example.test"]);
    let mime = String::from_utf8(URL_SAFE_NO_PAD.decode(&payload.raw_mime_b64).unwrap()).unwrap();
    let expected_body = format!("请告知所需数量，消息 {}", replies[0].0);
    assert!(
        mime.replace("\r\n", "")
            .contains(&STANDARD.encode(expected_body))
    );
    assert_eq!(
        success.steps[4].task_title.as_ref().unwrap(),
        &format!("检查邮件 {job}")
    );
    Box::pin(verify_ai_text(&owner, &calls)).await;
    Box::pin(verify_instagram_withdrawal(&owner, pool)).await;
}

async fn verify_instagram_withdrawal(owner: &Client, pool: &sqlx::PgPool) {
    use NormalizedWebhookEventKind::{MessageDeleted, MessageReceived};
    use getrich_db::chat::instagram;
    use getrich_server::chat::inbound::process_normalized_events;

    let chat = ChatConnectionStore::new(pool.clone());
    let conn = chat
        .upsert(&UpsertChatConnection {
            workspace_id: chat.studio_workspace_id().await.unwrap().unwrap(),
            account_subject: None,
            channel: ChatChannel::Instagram,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-instagram",
            provider_account_id: "123456789",
            native_account_ref: Some("123456789"),
            display_name: "Instagram fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        })
        .await
        .unwrap();
    let [ai, reply] = [(); 2].map(|_| Uuid::new_v4());
    let saved = owner.post(ROUTINES, &json!({"name":"撤回测试","publish":true,"definition":{
        "schemaVersion":1,"first":ai,"trigger":{"kind":"chat","sourceAccountId":conn.connection_id},
        "nodes":[
            {"id":ai,"kind":"ai_agent","instruction":"分析","body":"{{text}}","output":"result","next":reply},
            {"id":reply,"kind":"reply_chat","body":"{{result.text}}","output":"receipt"}
        ]}})).await;
    let generation = Uuid::new_v4();
    let event = |mid: &str, kind: NormalizedWebhookEventKind| {
        let msg = NormalizedWebhookEvent {
            event_ms: Some(Utc::now().timestamp_millis() + 1),
            provider: conn.provider,
            channel: Some(conn.channel),
            event_id: Uuid::new_v4().to_string(),
            provider_account_id: Some(conn.provider_account_id.clone()),
            external_thread_key: Some("987654321".into()),
            external_message_id: Some(mid.into()),
            message_preview: (kind == MessageReceived).then(|| mid.into()),
            interaction: None,
            sender_name: None,
            attachments: vec![],
            kind,
        };
        process_normalized_events(
            &owner.state,
            "meta-instagram",
            generation,
            None,
            false,
            std::slice::from_ref(&conn),
            vec![msg],
        )
    };
    let store = owner.state.tasks.as_ref().unwrap();
    event("inbox", MessageReceived).await.unwrap();
    event("inbox", MessageDeleted).await.unwrap();
    event("inbox", MessageReceived).await.unwrap();
    for mid in ["queued", "inflight", "keep"] {
        event(mid, MessageReceived).await.unwrap();
    }
    store.dispatch_routine_inbox(|_| true).await.unwrap();
    // Polling may confirm deletion before a signed unsend arrives.
    let crypto = owner.state.crypto.as_ref().unwrap();
    let mut deleted = instagram::history(pool, crypto, &conn, "987654321", None, 20)
        .await
        .unwrap()
        .items
        .into_iter()
        .find(|m| m.external_message_id == "queued")
        .unwrap();
    deleted.deleted = true;
    instagram::sync_history(pool, crypto, &conn, "987654321", &[deleted])
        .await
        .unwrap();
    run(store, &owner.sessions, |req| async {
        match req.action {
            RoutineAction::AiAgent { body, .. } => {
                if body == "inflight" {
                    event("inflight", MessageDeleted).await.unwrap();
                } else {
                    assert_eq!(body, "keep");
                }
                Ok(json!({"text":body}))
            }
            RoutineAction::ReplyChat { body, .. } => {
                assert_eq!(body, "keep");
                Ok(json!({"messageId":"fixture"}))
            }
            _ => panic!("unexpected action"),
        }
    })
    .await
    .unwrap();
    let rule = saved["id"].as_str().unwrap();
    let history = owner
        .get(&format!("{ROUTINES}/history?ruleId={rule}"))
        .await;
    let runs = history["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 3);
    assert_eq!(
        runs.iter().filter(|r| r["status"] == "succeeded").count(),
        1
    );
    for failed in runs.iter().filter(|r| r["status"] == "failed") {
        assert_eq!(failed["steps"][0]["retryBlocked"], true);
        let path = format!("{ROUTINES}/{}/retry", failed["id"].as_str().unwrap());
        owner
            .send(
                owner.request("POST", &path, &Value::Null),
                StatusCode::CONFLICT,
            )
            .await;
    }
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT bool_and(context='{}' AND status IN ('succeeded','failed')) FROM facai.routine_runs WHERE rule_id=$1"
    ).bind(rule.parse::<Uuid>().unwrap()).fetch_one(pool).await.unwrap());
}

async fn verify_ai_text(owner: &Client, calls: &AtomicUsize) {
    let [ai, task] = [(); 2].map(|_| Uuid::new_v4());
    let saved = owner.post(ROUTINES, &json!({
        "name":"分析文字","publish":true,"definition":{
            "schemaVersion":1,"first":ai,"trigger":{"kind":"manual"},"nodes":[
                {"id":ai,"kind":"ai_agent","instruction":"提炼主题","body":"{{note}}","output":"summary","next":task},
                {"id":task,"kind":"task","title":"核对 {{summary.text}}"}
            ]
        }
    })).await;
    assert_eq!(saved["publishedActions"], json!(["ai_agent"]));
    let rule = saved["id"].as_str().unwrap();
    let path = format!("{ROUTINES}/{rule}/run");
    let history = format!("{ROUTINES}/history?ruleId={rule}");
    let mut request = json!({"requestId":Uuid::new_v4(),"sample":r#"{"note":"节日备货计划"}"#});
    owner
        .send(owner.request("POST", &path, &request), StatusCode::CONFLICT)
        .await;
    request["publishedRevision"] = saved["publishedRevision"].clone();
    let run = owner.post(&path, &request).await;
    let retry = format!("{ROUTINES}/{}/retry", run["id"].as_str().unwrap());
    let initial = calls.load(Ordering::SeqCst);
    let store = owner.state.agent_store.as_ref().unwrap();
    for model in ["missing", "fixture-default"] {
        store
            .update_preferences(
                "admin@example.test",
                &getrich_core::agent::AgentPreferencesPatch {
                    default_provider_id: None,
                    default_model_id: Some(model.into()),
                    default_reasoning_effort: None,
                },
            )
            .await
            .unwrap();
        if model != "missing" {
            owner.post(&retry, &Value::Null).await;
        }
        tick_app(&owner.state).await.unwrap();
        let runs = owner.get(&history).await;
        let latest = &runs["runs"][0];
        if model == "missing" {
            assert_eq!(latest["status"], "failed");
            assert_eq!(calls.load(Ordering::SeqCst), initial);
        } else {
            assert_eq!(latest["steps"][1]["taskTitle"], "核对 节日备货");
            assert_eq!(calls.load(Ordering::SeqCst), initial + 1);
        }
    }
}
