use super::*;
use crate::chat::{service::ChatCoreService, wechat::record_inbound};
use chrono::{DateTime, Utc};
use getrich_db::{
    chat::ChatConnectionStore,
    jobs::{BackgroundJob, BackgroundJobQueue},
    tasks::TaskListFilter,
    wechat_bot::{COMMAND, QUEUE, WechatBinding, enqueue_command},
};
use getrich_integrations::wechat_ilink::{Batch, Error, IlinkClient};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::watch,
    task::{JoinHandle, JoinSet},
};

pub fn start(state: &Arc<AppState>, mut stop: watch::Receiver<bool>) -> JoinHandle<()> {
    let state = state.clone();
    tokio::spawn(async move {
        let (Some(admin), Some(_), Some(sessions)) =
            (&state.integrations, &state.crypto, &state.sessions)
        else {
            return;
        };
        if !sessions.is_configured() {
            return;
        }
        let pool = admin.store.pool();
        let Ok(client) = IlinkClient::new() else {
            tracing::warn!("微信 Bot HTTP 客户端不可用");
            return;
        };
        let mut requests = JoinSet::new();
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut idle = 0;
        let mut commands: Option<JoinHandle<()>> = None;
        let mut version_tick = 0;
        while !*stop.borrow() {
            tokio::select! {
                _ = stop.changed() => break,
                Some(done) = requests.join_next(), if !requests.is_empty() => {
                    if !matches!(done, Ok(Ok(()))) {
                        tracing::warn!("微信 Bot 后台任务未完成，等待下次检查");
                    }
                    continue;
                }
                _ = tick.tick() => {}
            }
            if idle > 0 {
                idle -= 1;
                continue;
            }
            let ws = sqlx::query_scalar::<_, Uuid>(
                "SELECT workspace_id FROM facai.wechat_bot_settings
                  WHERE enabled AND workspace_id=(SELECT id FROM facai.workspaces WHERE slug='studio')",
            ).fetch_optional(pool).await;
            let ws = match ws {
                Ok(Some(ws)) => ws,
                Ok(None) => {
                    idle = 4;
                    continue;
                }
                Err(_) => {
                    tracing::warn!("微信 Bot 设置暂不可读");
                    idle = 14;
                    continue;
                }
            };
            if version_tick == 0 {
                let (pool, http) = (pool.clone(), client.clone());
                requests.spawn(async move { check_version(&pool, ws, &http).await });
                version_tick = 3600;
            }
            version_tick -= 1;
            if commands.as_ref().is_none_or(|j| j.is_finished()) {
                let app = state.clone();
                if let Ok(queue) = BackgroundJobQueue::new(pool.clone(), ws, QUEUE) {
                    commands = Some(tokio::spawn(async move {
                        if run_commands(&app, &queue).await.is_err() {
                            tracing::warn!("微信指令队列暂不可用")
                        }
                    }));
                }
            }
            match claim(pool, ws).await {
                Ok(leases) => {
                    for lease in leases {
                        let (app, http) = (state.clone(), client.clone());
                        requests.spawn(async move { poll(&app, &http, lease).await });
                    }
                }
                Err(_) => {
                    tracing::warn!("微信 Bot 轮询租约暂不可用");
                    idle = 4;
                }
            }
        }
        requests.abort_all();
        if let Some(job) = commands {
            job.abort();
        }
    })
}

async fn check_version(pool: &PgPool, ws: Uuid, client: &IlinkClient) -> Result<(), sqlx::Error> {
    let due = sqlx::query(
        "UPDATE facai.wechat_bot_settings SET check_after=now()+interval '1 hour'
        WHERE workspace_id=$1 AND enabled AND check_after<=now()",
    )
    .bind(ws)
    .execute(pool)
    .await?;
    if due.rows_affected() == 1
        && let Ok(version) = client.latest_plugin().await
    {
        sqlx::query("UPDATE facai.wechat_bot_settings SET latest_version=$2,check_after=now()+interval '24 hours'
            WHERE workspace_id=$1").bind(ws).bind(version).execute(pool).await?;
    }
    Ok(())
}

pub(super) struct Lease {
    pub(super) connection: Uuid,
    workspace: Uuid,
    generation: Uuid,
    token: Uuid,
    cursor: String,
}
/// 60s lease covers the bounded 40s HTTP request. No database connection is held while waiting.
pub(super) async fn claim(pool: &PgPool, ws: Uuid) -> Result<Vec<Lease>, sqlx::Error> {
    let rows=sqlx::query("WITH due AS (
        SELECT a.connection_id,c.auth_generation FROM facai.wechat_bot_accounts a
        JOIN facai.chat_connections c USING(workspace_id,connection_id)
        JOIN facai.wechat_bot_settings s USING(workspace_id)
        WHERE a.workspace_id=$1 AND a.enabled AND s.enabled AND c.enabled AND c.provider='wechat_ilink'
          AND c.authorization_state='authorized' AND c.connection_state='connected' AND a.next_poll_at<=now()
        ORDER BY a.next_poll_at LIMIT 16 FOR UPDATE OF a SKIP LOCKED
    ) UPDATE facai.wechat_bot_accounts a SET next_poll_at=now()+interval '60 seconds',poll_lease=gen_random_uuid()
      FROM due WHERE due.connection_id=a.connection_id
      RETURNING a.connection_id, a.poll_lease, a.cursor_value, due.auth_generation")
        .bind(ws).fetch_all(pool).await?;
    Ok(rows
        .into_iter()
        .map(|r| Lease {
            connection: r.get("connection_id"),
            workspace: ws,
            generation: r.get("auth_generation"),
            token: r.get("poll_lease"),
            cursor: r.get("cursor_value"),
        })
        .collect())
}

async fn poll(state: &AppState, http: &IlinkClient, lease: Lease) -> Result<(), sqlx::Error> {
    let (Some(admin), Some(crypto)) = (&state.integrations, &state.crypto) else {
        return Ok(());
    };
    let pool = admin.store.pool();
    let Some(conn) = ChatConnectionStore::new(pool.clone())
        .get_by_id(lease.workspace, lease.connection)
        .await?
        .filter(|conn| conn.auth_generation == lease.generation)
    else {
        return Ok(());
    };
    let response = match authority(state, &conn).await {
        Ok((auth, _)) => {
            http.poll(
                auth.secondary_secret.as_deref().unwrap_or_default(),
                &auth.access_token,
                &lease.cursor,
            )
            .await
        }
        Err(_) => Err(Error::Unavailable),
    };
    match response {
        Ok(batch) => {
            if commit(pool, crypto, &conn, &lease, batch).await? {
                ChatCoreService::new(state)
                    .invalidate_connection_cache(lease.workspace, lease.connection)
                    .await;
            }
        }
        Err(error) => failure(pool, &lease, error).await?,
    }
    Ok(())
}

pub(super) async fn failure(pool: &PgPool, lease: &Lease, error: Error) -> Result<(), sqlx::Error> {
    if error == Error::Expired {
        let _guard = WECHAT_WRITE.lock().await;
        let mut tx = pool.begin().await?;
        sqlx::query(
            "SELECT workspace_id FROM facai.wechat_bot_settings WHERE workspace_id=$1 FOR UPDATE",
        )
        .bind(lease.workspace)
        .fetch_one(&mut *tx)
        .await?;
        let updated=sqlx::query("UPDATE facai.chat_connections c SET authorization_state='expired',
            connection_state='disconnected',auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid(),
            updated_at=now() FROM facai.wechat_bot_accounts a
            WHERE c.connection_id=a.connection_id AND a.connection_id=$1 AND a.poll_lease=$2 AND c.auth_generation=$3")
            .bind(lease.connection).bind(lease.token).bind(lease.generation).execute(&mut *tx).await?;
        if updated.rows_affected() == 1 {
            sqlx::query("UPDATE facai.wechat_bot_accounts SET encrypted_context=NULL,context_ms=NULL,poll_lease=NULL
                WHERE connection_id=$1").bind(lease.connection).execute(&mut *tx).await?;
            sqlx::query("UPDATE facai.wechat_bot_settings SET revision=gen_random_uuid() WHERE workspace_id=$1")
                .bind(lease.workspace).execute(&mut *tx).await?;
        }
        return tx.commit().await;
    }
    sqlx::query("UPDATE facai.wechat_bot_accounts SET poll_lease=NULL,failures=least(failures+1,10),
        next_poll_at=now()+make_interval(secs=>greatest($3::float8,least(300,power(2,failures+1)))+random())
        WHERE connection_id=$1 AND poll_lease=$2").bind(lease.connection).bind(lease.token)
        .bind(if error==Error::RateLimited {60.0_f64}else{2.0}).execute(pool).await?;
    Ok(())
}

pub(super) fn command(text: &str) -> bool {
    matches!(text.trim(), "/帮助" | "/状态" | "/待办")
}

pub(super) async fn commit(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    lease: &Lease,
    batch: Batch,
) -> Result<bool, sqlx::Error> {
    if (conn.workspace_id, conn.connection_id, conn.auth_generation)
        != (lease.workspace, lease.connection, lease.generation)
    {
        return Ok(false);
    }
    let mut tx = pool.begin().await?;
    let Some(row) = sqlx::query(
        "SELECT a.credential_id,a.owner_id,a.accept_after FROM facai.wechat_bot_accounts a
        JOIN facai.chat_connections c USING(workspace_id,connection_id)
        WHERE a.connection_id=$1 AND a.poll_lease=$2 AND c.auth_generation=$3 AND a.next_poll_at>clock_timestamp()
        AND c.enabled AND a.enabled AND c.authorization_state='authorized' FOR UPDATE OF c,a",
    )
    .bind(lease.connection)
    .bind(lease.token)
    .bind(lease.generation)
    .fetch_optional(&mut *tx)
    .await? else {return Ok(false)};
    let binding = WechatBinding::new(
        conn.workspace_id,
        conn.connection_id,
        row.get("credential_id"),
    );
    let after = row
        .get::<DateTime<Utc>, _>("accept_after")
        .timestamp_millis();
    let now = Utc::now().timestamp_millis();
    let mut inserted = false;
    for msg in batch.messages {
        if msg.from != row.get::<&str, _>("owner_id")
            || msg.to != conn.provider_account_id
            || msg.timestamp_ms > now + 60_000
        {
            continue;
        }
        let Some((thread, id)) = record_inbound(&mut tx, conn, &msg).await? else {
            continue;
        };
        inserted = true;
        if msg.timestamp_ms < after {
            continue;
        }
        // iLink uses a polling cursor instead of the HTTP webhook receipt.
        // Only newly inserted, owner-verified messages reach this point.
        if let (Some(owner), Some(received)) = (
            conn.account_subject.as_deref(),
            DateTime::from_timestamp_millis(msg.timestamp_ms),
        ) {
            getrich_db::routines::stage_chat(&mut tx,Some(conn.workspace_id),owner,
                &format!("wechat:{id}"),received,
                serde_json::json!({
                    "name":conn.display_name,"text":msg.text.chars().filter(|c|*c!='\0').take(240).collect::<String>(),
                    "sourceAccountId":conn.connection_id
                }),
                &serde_json::json!({"connectionId":conn.connection_id,"authGeneration":conn.auth_generation,
                    "provider":conn.provider.as_str(),"accountId":conn.provider_account_id,
                    "channel":conn.channel.as_str(),"conversationId":thread})
            ).await?;
        }
        if let Some(context) = msg.context_token {
            let sealed = crypto
                .encrypt(&context, &binding.context())
                .map_err(|_| sqlx::Error::Protocol("wechat context".into()))?;
            sqlx::query(
                "UPDATE facai.wechat_bot_accounts SET encrypted_context=$2,context_ms=$3
                WHERE connection_id=$1 AND (context_ms IS NULL OR context_ms<=$3)",
            )
            .bind(lease.connection)
            .bind(sealed)
            .bind(msg.timestamp_ms)
            .execute(&mut *tx)
            .await?;
            getrich_db::chat::changes::inbound_time(
                &mut *tx,
                (conn.workspace_id, conn.connection_id, conn.auth_generation),
                &thread.to_string(),
                msg.timestamp_ms.min(now),
            )
            .await?;
            if command(&msg.text) && msg.timestamp_ms >= now - 300_000 {
                enqueue_command(&mut tx, conn.workspace_id, id, conn.auth_generation).await?;
            }
        }
    }
    sqlx::query(
        "UPDATE facai.wechat_bot_accounts SET cursor_value=coalesce($3,cursor_value),
        failures=0,poll_lease=NULL,next_poll_at=now() WHERE connection_id=$1 AND poll_lease=$2",
    )
    .bind(lease.connection)
    .bind(lease.token)
    .bind(batch.cursor)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(inserted)
}

async fn run_commands(
    state: &AppState,
    queue: &BackgroundJobQueue,
) -> Result<(), getrich_db::pool::DbError> {
    for _ in 0..16 {
        let Some(job) = queue.claim(&[COMMAND], 60_000).await? else {
            break;
        };
        let Some(token) = job.lease_token else { break };
        let (status, error, retry) = match execute(state, &job).await {
            Ok(()) => ("succeeded", None, None),
            Err(ChatCoreError::UpstreamUnavailable) => (
                "failed",
                Some("wechat.unavailable"),
                Some(Utc::now() + chrono::Duration::seconds(5)),
            ),
            Err(ChatCoreError::UncertainDelivery) => ("blocked", Some("wechat.unknown"), None),
            Err(_) => ("blocked", Some("wechat.rejected"), None),
        };
        queue.finish(job.id, token, status, error, retry).await?;
    }
    Ok(())
}

async fn execute(state: &AppState, job: &BackgroundJob) -> Result<(), ChatCoreError> {
    let id = Uuid::parse_str(&job.subject_ref).map_err(|_| ChatCoreError::InvalidTarget)?;
    let generation = job
        .payload
        .as_ref()
        .and_then(|p| p["generation"].as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or(ChatCoreError::Unauthorized)?;
    let pool = state
        .integrations
        .as_ref()
        .ok_or(ChatCoreError::UpstreamUnavailable)?
        .store
        .pool();
    let (thread, connection, body) =
        storage::command_source(pool, job.workspace_id, id, generation)
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            .ok_or(ChatCoreError::Unauthorized)?;
    let service = ChatCoreService::new(state);
    let conn = service.get_connection(connection).await?;
    let admin = conn
        .account_subject
        .as_deref()
        .ok_or(ChatCoreError::Unauthorized)?;
    if conn.auth_generation != generation
        || !state
            .sessions
            .as_ref()
            .is_some_and(|s| s.is_super_admin(admin))
    {
        return Err(ChatCoreError::Unauthorized);
    }
    let response = reply(&body, &conn.display_name, admin, state.tasks.as_ref()).await?;
    // Multiple commands can produce identical text. Keep separate requests identifiable
    // to the operator even when iLink provides no acceptance ID for the first one.
    let reply = format!("{response}\n请求号 {}", &id.simple().to_string()[..8]);
    service
        .send_message(
            crate::chat::service::ReplyTarget {
                connection_id: connection,
                expected: (generation, conn.configuration_revision),
                external_thread_key: &thread.to_string(),
            },
            &reply,
            None,
            None,
            &id.to_string(),
        )
        .await?;
    Ok(())
}

pub(super) async fn reply(
    body: &str,
    display_name: &str,
    admin: &str,
    tasks: Option<&getrich_db::tasks::TaskStore>,
) -> Result<String, ChatCoreError> {
    let reply = match body.trim() {
        "/帮助" => "搞钱办指令\n/状态 查看连接\n/待办 查看最近的未完成待办".to_owned(),
        "/状态" => format!("搞钱办在线\n当前连接  {}", display_name),
        "/待办" => {
            let store = tasks.ok_or(ChatCoreError::UpstreamUnavailable)?;
            let tasks = store
                .list_tasks(
                    admin,
                    &TaskListFilter {
                        open_only: true,
                        limit: 5,
                        ..Default::default()
                    },
                )
                .await
                .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
            let mut out = "未完成待办".to_string();
            if tasks.items.is_empty() {
                out.push_str("\n暂无待办")
            }
            for (n, t) in tasks.items.iter().enumerate() {
                let title: String = t
                    .title
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(80)
                    .collect();
                out.push_str(&format!("\n{}. {title}", n + 1));
            }
            out
        }
        _ => return Err(ChatCoreError::PermissionDenied),
    };
    Ok(reply)
}
