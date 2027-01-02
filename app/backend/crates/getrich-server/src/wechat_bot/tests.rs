use super::worker::{claim, commit, failure};
use super::*;
use getrich_core::contracts::{WechatBotAction, WechatBotManageRequest};
use getrich_db::{
    chat::ChatConnectionStore,
    jobs::BackgroundJobQueue,
    wechat_bot::{COMMAND, QUEUE},
};
use getrich_integrations::wechat_ilink::{BASE_URL, Batch, Error, InboundMessage};

#[test]
fn only_reviewed_commands_and_stable_updates() {
    assert!(worker::command(" /待办 "));
    for other in [
        "/状态\n/待办",
        "/执行",
        "/帮助 a",
        "/待办删除",
        "/待办\u{200b}",
    ] {
        assert!(!worker::command(other));
    }
    assert!(newer("2.4.11"));
    assert!(!newer("2.4.9"));
    assert!(!newer("3.0.0-beta.1"));
    assert!(!newer(PROTOCOL_VERSION));
}

fn grant() -> Grant {
    Grant {
        bot_id: Uuid::new_v4().to_string(),
        owner_id: Uuid::new_v4().to_string(),
        base_url: BASE_URL.into(),
        token: "only-for-isolated-test".into(),
    }
}
fn incoming(grant: &Grant, id: &str, at: i64, body: &str) -> InboundMessage {
    InboundMessage {
        id: id.to_owned(),
        from: grant.owner_id.clone(),
        to: grant.bot_id.clone(),
        text: body.into(),
        context_token: Some(format!("context-{id}")),
        timestamp_ms: at,
    }
}

#[tokio::test]
#[ignore = "isolated migrated PostgreSQL"]
async fn wechat_accounts_leases_command_fences_and_recovery() {
    let url = std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").expect("isolated database");
    let pool = getrich_db::pool::open_url_pool(&url, 6).await.unwrap();
    let crypto = CredentialCrypto::from_encoded(&"A".repeat(43)).unwrap();
    let store = ChatConnectionStore::new(pool.clone());
    let ws = store.studio_workspace_id().await.unwrap().unwrap();
    let a = grant();
    let b = grant();
    let user = "admin@example.invalid";
    let initial = status(&pool).await.unwrap();
    let add_a = BindTarget::Add("甲".into());
    let add_b = BindTarget::Add("乙".into());
    let id = bind(&pool, &crypto, user, initial.revision, &add_a, &a)
        .await
        .unwrap();
    assert!(matches!(
        bind(&pool, &crypto, user, initial.revision, &add_b, &b).await,
        Err(ChangeError::Changed)
    ));
    let id2 = bind(
        &pool,
        &crypto,
        user,
        status(&pool).await.unwrap().revision,
        &add_b,
        &b,
    )
    .await
    .unwrap();
    let current = status(&pool).await.unwrap();
    assert_eq!(current.accounts.len(), 2);
    assert!(current.enabled);
    let safe = serde_json::to_string(&current).unwrap();
    assert!(!safe.contains(&a.token) && !safe.contains(&a.owner_id));
    let mut swapped = grant();
    swapped.bot_id = a.bot_id.clone();
    assert!(matches!(
        bind(&pool, &crypto, user, current.revision, &add_b, &swapped).await,
        Err(ChangeError::Conflict)
    ));
    // Adding an already bound account must not silently rename it or bypass reauthorization.
    assert!(matches!(
        bind(&pool, &crypto, user, current.revision, &add_b, &a).await,
        Err(ChangeError::Conflict)
    ));
    let renew = BindTarget::Reauthorize(id);
    let mut other_bot = grant();
    other_bot.owner_id = a.owner_id.clone();
    for (admin, scanned) in [
        (user, &b),
        (user, &swapped),
        (user, &other_bot),
        ("another@example.invalid", &a),
    ] {
        assert!(matches!(
            bind(&pool, &crypto, admin, current.revision, &renew, scanned).await,
            Err(ChangeError::Mismatch)
        ));
    }
    assert_eq!(status(&pool).await.unwrap().revision, current.revision);
    let conn = store.get_by_id(ws, id).await.unwrap().unwrap();
    let (auth, _) = storage::open_authority(&pool, &crypto, &conn)
        .await
        .unwrap();
    assert_eq!(auth.access_token, a.token);
    assert_eq!(auth.secondary_secret.as_deref(), Some(BASE_URL));
    let (one, two) = tokio::join!(claim(&pool, ws), claim(&pool, ws));
    let leases: Vec<_> = one.unwrap().into_iter().chain(two.unwrap()).collect();
    assert_eq!(leases.len(), 2);
    let lease = leases.iter().find(|l| l.connection == id).unwrap();
    let second = leases.iter().find(|l| l.connection == id2).unwrap();
    failure(&pool, second, Error::RateLimited).await.unwrap();
    let node = Uuid::new_v4();
    let rule=getrich_db::tasks::TaskStore::new(pool.clone()).save_routine(user,
        serde_json::from_value(serde_json::json!({"name":"微信消息","publish":true,"definition":{
            "schemaVersion":1,"trigger":{"kind":"chat","channel":"wechat","sourceAccountId":id},
            "first":node,"nodes":[{"id":node,"kind":"extract","field":"text","output":"body"}]
        }})).unwrap()).await.unwrap();
    let now = chrono::Utc::now().timestamp_millis() + 100;
    // Force failure after the first insert and queue write. The cursor, messages
    // and jobs must roll back together so a restart can replay this batch.
    let mut broken = incoming(&a, "81", now, "/帮助");
    broken.context_token = Some(String::new());
    let failed = Batch {
        cursor: Some("uncommitted".into()),
        messages: vec![incoming(&a, "80", now, "/状态"), broken],
    };
    assert!(commit(&pool, &crypto, &conn, lease, failed).await.is_err());
    let cursor: String = sqlx::query_scalar(
        "SELECT cursor_value FROM facai.wechat_bot_accounts WHERE connection_id=$1",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(cursor.is_empty());
    let rolled_back = store.get_by_id(ws, id).await.unwrap().unwrap();
    assert_eq!(rolled_back.change_revision, conn.change_revision);
    let mut spoof = incoming(&a, "9", now, "/待办");
    spoof.from = b.owner_id.clone();
    let mut wrong = incoming(&a, "10", now, "/帮助");
    wrong.to = b.bot_id.clone();
    let batch = Batch {
        cursor: Some("first".into()),
        messages: vec![
            incoming(&a, "1", now, "/状态"),
            incoming(&a, "1", now, "/状态"),
            spoof,
            wrong,
            incoming(&a, "2", now - 10, "普通消息"),
            incoming(&a, "3", now - 1_000_000, "/待办"),
        ],
    };
    assert!(commit(&pool, &crypto, &conn, lease, batch).await.unwrap());
    let staged: Vec<String> = sqlx::query_scalar(
        "SELECT input->>'text' FROM facai.routine_inbox WHERE rule_id=$1 ORDER BY input->>'text'",
    )
    .bind(rule.id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(staged, ["/状态", "普通消息"]);
    let thread: Uuid =
        sqlx::query_scalar("SELECT id FROM facai.chat_conversations WHERE connection_id=$1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM facai.chat_messages WHERE conversation_id=$1")
            .bind(thread)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(count, 3);
    let window = getrich_db::chat::changes::window(&pool, &conn, &thread.to_string())
        .await
        .unwrap();
    assert_eq!(window.state, getrich_core::chat::ReplyWindowState::Open);
    let (peer, context) = reply_target(&pool, &crypto, &conn, thread).await.unwrap();
    assert_eq!(peer, a.owner_id);
    assert_eq!(context, "context-1");
    assert!(
        reply_target(
            &pool,
            &crypto,
            &store.get_by_id(ws, id2).await.unwrap().unwrap(),
            thread
        )
        .await
        .is_err()
    );
    let queue = BackgroundJobQueue::new(pool.clone(), ws, QUEUE).unwrap();
    let job = queue.claim(&[COMMAND], 60_000).await.unwrap().unwrap();
    let message = Uuid::parse_str(&job.subject_ref).unwrap();
    let (target, connection, body) =
        storage::command_source(&pool, ws, message, conn.auth_generation)
            .await
            .unwrap()
            .unwrap();
    assert_eq!((target, connection), (thread, id));
    assert_eq!(body, "/状态");
    assert!(
        worker::reply(&body, &conn.display_name, user, None)
            .await
            .unwrap()
            .contains("甲")
    );
    assert!(
        worker::reply("/执行", &conn.display_name, user, None)
            .await
            .is_err()
    );
    let tasks = getrich_db::tasks::TaskStore::new(pool.clone());
    assert!(
        worker::reply("/待办", &conn.display_name, user, Some(&tasks))
            .await
            .unwrap()
            .contains("暂无待办")
    );
    assert_eq!(
        job.payload.unwrap(),
        serde_json::json!({"generation":conn.auth_generation})
    );
    assert!(queue.claim(&[COMMAND], 60_000).await.unwrap().is_none());
    queue
        .finish(job.id, job.lease_token.unwrap(), "succeeded", None, None)
        .await
        .unwrap();
    let next = claim(&pool, ws).await.unwrap();
    assert_eq!(next.len(), 1);
    let resumed = &next[0];
    assert_eq!(resumed.connection, id);
    let cursor: String = sqlx::query_scalar(
        "SELECT cursor_value FROM facai.wechat_bot_accounts WHERE connection_id=$1",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(cursor, "first");
    let paused = manage(&pool, Edit::Global(false, current.revision))
        .await
        .unwrap();
    assert!(!paused.enabled);
    assert!(
        storage::command_source(&pool, ws, message, conn.auth_generation)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        storage::open_authority(&pool, &crypto, &conn)
            .await
            .is_err()
    );
    let stale = Batch {
        cursor: Some("invalid".into()),
        messages: vec![incoming(&a, "99", now, "/帮助")],
    };
    assert!(!commit(&pool, &crypto, &conn, resumed, stale).await.unwrap());
    assert!(claim(&pool, ws).await.unwrap().is_empty());
    let active = manage(&pool, Edit::Global(true, paused.revision))
        .await
        .unwrap();
    assert!(active.enabled);
    failure(&pool, resumed, Error::Expired).await.unwrap();
    let next = claim(&pool, ws).await.unwrap();
    let next = next.iter().find(|l| l.connection == id).unwrap();
    failure(&pool, next, Error::Expired).await.unwrap();
    let expired = status(&pool).await.unwrap();
    assert!(
        expired
            .accounts
            .iter()
            .any(|a| a.connection_id == id && a.state == "expired")
    );
    assert!(matches!(
        bind(&pool, &crypto, user, active.revision, &renew, &a).await,
        Err(ChangeError::Changed)
    ));
    let mut replacement = a;
    replacement.token = "new-isolated-token".into();
    let refreshed = bind(&pool, &crypto, user, expired.revision, &renew, &replacement)
        .await
        .unwrap();
    assert_eq!(id, refreshed);
    let fresh = store.get_by_id(ws, id).await.unwrap().unwrap();
    assert_eq!(fresh.display_name, "甲");
    assert_eq!(
        storage::open_authority(&pool, &crypto, &fresh)
            .await
            .unwrap()
            .0
            .access_token,
        replacement.token
    );
    let retained: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.chat_messages m JOIN facai.chat_conversations t ON t.id=m.conversation_id
         WHERE t.id=$1 AND t.connection_id=$2",
    ).bind(thread).bind(id).fetch_one(&pool).await.unwrap();
    assert_eq!(retained, count);
    assert_ne!(conn.auth_generation, fresh.auth_generation);
    assert!(reply_target(&pool, &crypto, &fresh, thread).await.is_err());
    let window = getrich_db::chat::changes::window(&pool, &fresh, &thread.to_string())
        .await
        .unwrap();
    assert_eq!(window.state, getrich_core::chat::ReplyWindowState::Unknown);
    let disabled = manage(
        &pool,
        Edit::Account(WechatBotManageRequest {
            connection_id: id2,
            action: WechatBotAction::Disable,
            revision: status(&pool).await.unwrap().revision,
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        bind(
            &pool,
            &crypto,
            user,
            disabled.revision,
            &BindTarget::Reauthorize(id2),
            &b
        )
        .await
        .unwrap(),
        id2
    );
    let after = status(&pool).await.unwrap();
    assert_eq!(after.accounts.len(), 2);
    assert!(
        after
            .accounts
            .iter()
            .any(|account| account.connection_id == id2
                && !account.enabled
                && account.state == "disabled")
    );
    let mut revision = after.revision;
    for (connection_id, action) in [
        (id, WechatBotAction::Unbind),
        (id2, WechatBotAction::Unbind),
    ] {
        revision = manage(
            &pool,
            Edit::Account(WechatBotManageRequest {
                connection_id,
                action,
                revision,
            }),
        )
        .await
        .unwrap()
        .revision;
    }
    let final_state = status(&pool).await.unwrap();
    assert!(!final_state.enabled && final_state.accounts.is_empty());
}
