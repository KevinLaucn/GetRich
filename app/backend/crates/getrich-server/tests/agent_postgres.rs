use getrich_core::agent::{
    AgentPreferencesPatch, AgentRunStatus, CODEX_PROVIDER_ID, CreateAgentSessionRequest,
    ReasoningEffort, UsageInfo,
};
use getrich_db::agent::AgentStore;
use getrich_db::pool::open_url_pool;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn agent_sessions_messages_runs_and_startup_recovery_work_in_postgres() {
    let url = std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL")
        .expect("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL must be set");
    let pool = open_url_pool(&url, 5).await.expect("connect test pg pool");
    let store = AgentStore::new(pool.clone());

    let account_a = "agent-test-a@example.com";
    let account_b = "agent-test-b@example.com";

    // 1. Preferences
    let prefs = store
        .update_preferences(
            account_a,
            &AgentPreferencesPatch {
                default_provider_id: Some(CODEX_PROVIDER_ID.to_string()),
                default_model_id: Some("gpt-5.3-codex".to_string()),
                default_reasoning_effort: Some(ReasoningEffort::High),
            },
        )
        .await
        .expect("update agent prefs");
    assert_eq!(prefs.default_model_id.as_deref(), Some("gpt-5.3-codex"));
    assert_eq!(prefs.default_reasoning_effort, Some(ReasoningEffort::High));

    // 2. Session creation & cross-account isolation
    let session = store
        .create_session(
            account_a,
            &CreateAgentSessionRequest {
                title: None,
                purpose: Some("assistant".to_string()),
                provider_id: None,
                model_id: None,
                reasoning_effort: None,
                route_context: Some("home".to_string()),
            },
            CODEX_PROVIDER_ID,
            "gpt-5.3-codex",
        )
        .await
        .expect("create session");
    assert!(
        store
            .get_session(account_b, session.id)
            .await
            .expect("b")
            .is_none()
    );

    // 3. Begin turn & finalize
    let (run_id, msg_id) = store
        .begin_turn(
            account_a,
            session.id,
            CODEX_PROVIDER_ID,
            "gpt-5.3-codex",
            "assistant",
            "总结今天的客户询盘",
            Some("req-1"),
        )
        .await
        .expect("begin turn");

    store
        .finalize_turn(
            account_a,
            run_id,
            msg_id,
            session.id,
            AgentRunStatus::Completed,
            "已完成汇总。",
            &UsageInfo {
                input_tokens: Some(15),
                output_tokens: Some(9),
                cached_tokens: Some(2),
            },
            None,
            None,
        )
        .await
        .expect("finalize turn");

    let msgs = store
        .list_messages(account_a, session.id, None, 20)
        .await
        .expect("list messages");
    assert_eq!(msgs.items.len(), 2);
    assert_eq!(msgs.items[1].content, "已完成汇总。");

    let usage = store.usage_summary(account_a).await.expect("usage summary");
    assert_eq!(usage.completed_runs, 1);
    assert_eq!(usage.total_input_tokens, 15);

    // 3b. Long-session cursor pagination and recent context query
    for idx in 0..5 {
        let (r, m) = store
            .begin_turn(
                account_a,
                session.id,
                CODEX_PROVIDER_ID,
                "gpt-5.3-codex",
                "assistant",
                &format!("问题 {idx}"),
                None,
            )
            .await
            .expect("begin extra turn");
        store
            .finalize_turn(
                account_a,
                r,
                m,
                session.id,
                AgentRunStatus::Completed,
                &format!("回答 {idx}"),
                &UsageInfo::default(),
                None,
                None,
            )
            .await
            .expect("finalize extra turn");
    }
    let latest_page = store
        .list_messages(account_a, session.id, None, 3)
        .await
        .expect("list latest page");
    assert_eq!(latest_page.items.len(), 3);
    assert!(latest_page.has_more);
    assert_eq!(latest_page.items[1].content, "问题 4");
    assert_eq!(latest_page.items[2].content, "回答 4");
    let prev_cursor = latest_page
        .next_cursor
        .as_deref()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let older_page = store
        .list_messages(account_a, session.id, Some(prev_cursor), 3)
        .await
        .expect("list older page");
    assert_eq!(older_page.items.len(), 3);
    assert!(
        older_page.items.last().unwrap().sequence < latest_page.items.first().unwrap().sequence
    );
    let recent_ctx = store
        .list_recent_context_messages(account_a, session.id, 2)
        .await
        .expect("recent context");
    assert_eq!(recent_ctx.len(), 2);
    assert_eq!(recent_ctx[0].content, "问题 4");
    assert_eq!(recent_ctx[1].content, "回答 4");

    // 4. Unfinished run recovery on startup
    let (unfinished_run, unfinished_msg) = store
        .begin_turn(
            account_a,
            session.id,
            CODEX_PROVIDER_ID,
            "gpt-5.3-codex",
            "assistant",
            "中断测试",
            None,
        )
        .await
        .expect("begin unfinished turn");

    store
        .mark_interrupted_runs_on_startup()
        .await
        .expect("mark interrupted");

    let after = store
        .list_messages(account_a, session.id, None, 20)
        .await
        .expect("list after recovery");
    let recovered = after.items.iter().find(|m| m.id == unfinished_msg).unwrap();
    assert_eq!(recovered.status, AgentRunStatus::Interrupted);
    let _ = unfinished_run;
}
