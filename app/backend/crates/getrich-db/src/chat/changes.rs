//! Persist only the evidence needed to reconcile on-demand upstream history.
//! IDs can be long and opaque. Hash them separately to keep the scoped keys unambiguous.
use chrono::DateTime;
use getrich_core::chat::{
    ChannelConnection, ChatMessage, MessageDeliveryStatus as Status, MessageDirection,
    NormalizedWebhookEvent, NormalizedWebhookEventKind as Kind,
};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

pub(crate) fn key(id: &str) -> Vec<u8> {
    Sha256::digest(id.as_bytes()).to_vec()
}

pub fn notice_id(raw: &str) -> String {
    hex::encode(&key(raw)[..16])
}

pub fn conversation_notice_id(conn: &ChannelConnection, thread: &str, mid: &str) -> String {
    notice_id(&format!(
        "chat:{}:{}:{thread}:{mid}",
        conn.workspace_id, conn.connection_id
    ))
}

/// Overlay operator metadata after the provider page cache. Never write it to that cache.
pub async fn apply_stars(
    pool: &PgPool,
    connection: &ChannelConnection,
    items: &mut [getrich_core::chat::ChatConversation],
) -> Result<(), sqlx::Error> {
    if items.is_empty() {
        return Ok(());
    }
    let keys: Vec<_> = items
        .iter()
        .map(|item| key(&item.external_thread_key))
        .collect();
    let stars: std::collections::HashSet<Vec<u8>> = sqlx::query_scalar(
        "SELECT thread_hash FROM facai.chat_thread_stars
         WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3
         AND thread_hash=ANY($4::bytea[])",
    )
    .bind(connection.workspace_id)
    .bind(connection.connection_id)
    .bind(connection.auth_generation)
    .bind(&keys)
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    for (item, hash) in items.iter_mut().zip(keys) {
        item.starred = stars.contains(&hash);
    }
    Ok(())
}

pub async fn set_star(
    pool: &PgPool,
    connection: &ChannelConnection,
    thread: &str,
    starred: bool,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "SELECT 1 FROM facai.chat_connections
         WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3
           AND configuration_revision=$4 AND enabled AND connection_state='connected'
           AND authorization_state='authorized' FOR SHARE",
    )
    .bind(connection.workspace_id)
    .bind(connection.connection_id)
    .bind(connection.auth_generation)
    .bind(connection.configuration_revision)
    .fetch_one(&mut *tx)
    .await?;
    let sql = if starred {
        "INSERT INTO facai.chat_thread_stars(workspace_id,connection_id,auth_generation,thread_hash)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM facai.chat_thread_stars
         WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND thread_hash=$4"
    };
    let result = sqlx::query(sql)
        .bind(connection.workspace_id)
        .bind(connection.connection_id)
        .bind(connection.auth_generation)
        .bind(key(thread))
        .execute(&mut *tx)
        .await?;
    if result.rows_affected() > 0 {
        bump(&mut tx, connection.workspace_id, connection.connection_id).await?;
    }
    tx.commit().await
}

pub async fn bump(
    tx: &mut Transaction<'_, Postgres>,
    workspace: Uuid,
    connection: Uuid,
) -> Result<(), sqlx::Error> {
    advance_revision(&mut **tx, workspace, connection).await
}

pub async fn advance_revision<'a>(
    db: impl sqlx::Executor<'a, Database = Postgres>,
    workspace: Uuid,
    connection: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO facai.chat_connection_changes AS c(workspace_id,connection_id)
         VALUES($1,$2) ON CONFLICT (workspace_id,connection_id)
         DO UPDATE SET revision=c.revision+1",
    )
    .bind(workspace)
    .bind(connection)
    .execute(db)
    .await?;
    Ok(())
}

/// Called only on the first delivery of a verified event, inside its receipt transaction.
/// Returns true for a new customer message, including providers without a stable mid.
pub async fn apply_event(
    tx: &mut Transaction<'_, Postgres>,
    workspace: Uuid,
    connection: Uuid,
    generation: Uuid,
    event: &NormalizedWebhookEvent,
) -> Result<bool, sqlx::Error> {
    if event.kind == Kind::WebhookTest {
        return Ok(false);
    }
    let received = event.kind == Kind::MessageReceived;
    if let Some(thread) = event.external_thread_key.as_deref() {
        if let Kind::DeliveryWatermark { status, through_ms } = event.kind {
            let delivered = if status == Status::Delivered {
                through_ms
            } else {
                0
            };
            let read = if status == Status::Read {
                through_ms
            } else {
                0
            };
            let result = sqlx::query(
                "INSERT INTO facai.chat_delivery_watermarks AS w
                 (workspace_id,connection_id,auth_generation,thread_hash,delivered_ms,read_ms)
                 VALUES ($1,$2,$3,$4,$5,$6)
                 ON CONFLICT (workspace_id,connection_id,auth_generation,thread_hash)
                 DO UPDATE SET delivered_ms=GREATEST(w.delivered_ms,EXCLUDED.delivered_ms),
                               read_ms=GREATEST(w.read_ms,EXCLUDED.read_ms)
                 WHERE w.delivered_ms < EXCLUDED.delivered_ms OR w.read_ms < EXCLUDED.read_ms",
            )
            .bind(workspace)
            .bind(connection)
            .bind(generation)
            .bind(key(thread))
            .bind(delivered)
            .bind(read)
            .execute(&mut **tx)
            .await?;
            if result.rows_affected() == 0 {
                return Ok(false);
            }
        } else if let Some(mid) = event
            .external_message_id
            .as_deref()
            .filter(|s| !s.is_empty())
            && !matches!(
                event.kind,
                Kind::MessageEdited | Kind::MessageDeliveryUpdated(Status::Unknown)
            )
        {
            let status = match event.kind {
                Kind::MessageDeliveryUpdated(status) => status,
                _ => Status::Unknown,
            };
            let result = sqlx::query(
                "INSERT INTO facai.chat_message_state AS m
                  (workspace_id,connection_id,auth_generation,thread_hash,message_hash,delivery,deleted,received,echo)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                 ON CONFLICT (workspace_id,connection_id,auth_generation,thread_hash,message_hash)
                 DO UPDATE SET delivery=GREATEST(m.delivery,EXCLUDED.delivery),
                    deleted=m.deleted OR EXCLUDED.deleted, received=m.received OR EXCLUDED.received,
                    echo=m.echo OR EXCLUDED.echo, sealed_interaction=CASE WHEN EXCLUDED.deleted THEN NULL ELSE m.sealed_interaction END
                 WHERE NOT m.deleted AND (EXCLUDED.deleted OR m.delivery < EXCLUDED.delivery
                    OR (EXCLUDED.received AND NOT m.received) OR (EXCLUDED.echo AND NOT m.echo))"
            ).bind(workspace).bind(connection).bind(generation).bind(key(thread)).bind(key(mid))
             .bind(status.evidence()).bind(event.kind == Kind::MessageDeleted).bind(received)
             .bind(status==Status::Sent && !(event.provider==getrich_core::chat::ChatProviderKind::Meta && event.channel==Some(getrich_core::chat::ChatChannel::Whatsapp)))
             .execute(&mut **tx).await?;
            if result.rows_affected() == 0 {
                return Ok(false);
            }
        }
        // A replay must not extend the window, even with a newer event time.
        if received && let Some(ms) = event.event_ms {
            inbound_time(&mut **tx, (workspace, connection, generation), thread, ms).await?;
        }
    }
    if event.kind == Kind::MessageDeleted
        && let (Some(thread), Some(mid)) = (&event.external_thread_key, &event.external_message_id)
    {
        retire_media(tx, (workspace, connection, generation), thread, &[key(mid)]).await?;
    }
    bump(tx, workspace, connection).await?;
    Ok(received)
}

type Scope = (Uuid, Uuid, Uuid);

// Remember the removal under the actual account even after a credential
// change. Delivery, quote and reply evidence stays generation-specific.
async fn retire_media(
    tx: &mut Transaction<'_, Postgres>,
    scope: Scope,
    thread: &str,
    mids: &[Vec<u8>],
) -> Result<(), sqlx::Error> {
    sqlx::query("WITH removed AS (
        UPDATE facai.chat_message_state s SET deleted_media_scope=c.media_scope
        FROM facai.chat_connections c
        WHERE c.workspace_id=$1 AND c.connection_id=$2 AND c.auth_generation=$3
          AND s.workspace_id=$1 AND s.connection_id=$2 AND s.auth_generation=$3
          AND s.thread_hash=sha256(convert_to($4,'UTF8')) AND s.message_hash=ANY($5::bytea[]) AND s.deleted
        RETURNING s.message_hash,s.deleted_media_scope
      ) UPDATE facai.chat_attachments a SET expires_at=now(),retiring=true,sealed_source=NULL
        FROM removed r WHERE a.workspace_id=$1 AND a.connection_id=$2 AND a.thread_key=$4
        AND a.remote_mid_hash=r.message_hash AND (a.auth_generation=$3 OR a.archive_scope=r.deleted_media_scope)")
        .bind(scope.0).bind(scope.1).bind(scope.2).bind(thread).bind(mids).execute(&mut **tx).await?;
    Ok(())
}

pub(super) async fn mark_deleted(
    tx: &mut Transaction<'_, Postgres>,
    connection: &ChannelConnection,
    thread: &str,
    tombstones: &[Vec<u8>],
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO facai.chat_message_state AS m(workspace_id,connection_id,auth_generation,thread_hash,message_hash,deleted)
        SELECT $1,$2,$3,$4,h,true FROM (SELECT DISTINCT unnest($5::bytea[]) AS h) ids
        ON CONFLICT(workspace_id,connection_id,auth_generation,thread_hash,message_hash)
        DO UPDATE SET deleted=true,sealed_interaction=NULL WHERE NOT m.deleted")
        .bind(connection.workspace_id).bind(connection.connection_id).bind(connection.auth_generation).bind(key(thread)).bind(tombstones)
        .execute(&mut **tx).await?;
    retire_media(
        tx,
        (
            connection.workspace_id,
            connection.connection_id,
            connection.auth_generation,
        ),
        thread,
        tombstones,
    )
    .await
}
pub async fn inbound_time<'a>(
    db: impl sqlx::Executor<'a, Database = Postgres>,
    scope: Scope,
    thread: &str,
    ms: i64,
) -> Result<(), sqlx::Error> {
    if ms <= 0 || ms > chrono::Utc::now().timestamp_millis() {
        return Ok(());
    }
    sqlx::query("INSERT INTO facai.chat_delivery_watermarks AS w(workspace_id,connection_id,auth_generation,thread_hash,last_inbound_ms)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,connection_id,auth_generation,thread_hash)
        DO UPDATE SET last_inbound_ms=EXCLUDED.last_inbound_ms WHERE w.last_inbound_ms<EXCLUDED.last_inbound_ms")
        .bind(scope.0).bind(scope.1).bind(scope.2).bind(key(thread)).bind(ms).execute(db).await?;
    Ok(())
}

pub async fn window(
    pool: &PgPool,
    c: &ChannelConnection,
    thread: &str,
) -> Result<getrich_core::chat::ReplyWindow, sqlx::Error> {
    let enforced = c.capabilities.reply_window_enforced;
    let (last, closed) = if enforced {
        sqlx::query_as::<_,(i64,i64)>(
        "SELECT last_inbound_ms,window_closed_ms FROM facai.chat_delivery_watermarks WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND thread_hash=$4")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(key(thread)).fetch_optional(pool).await?.unwrap_or_default()
    } else {
        (0, 0)
    };
    let mut window = getrich_core::chat::ReplyWindow::at(
        enforced,
        last,
        closed,
        chrono::Utc::now().timestamp_millis(),
    );
    // Cloud API has no history endpoint to prove a window elsewhere.
    if c.provider == getrich_core::chat::ChatProviderKind::Meta
        && c.channel == getrich_core::chat::ChatChannel::Whatsapp
        && window.state == getrich_core::chat::ReplyWindowState::Unknown
    {
        window.state = getrich_core::chat::ReplyWindowState::Closed;
    }
    Ok(window)
}

pub async fn check_target(
    pool: &PgPool,
    c: &ChannelConnection,
    thread: &str,
    mid: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM facai.chat_message_state WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3
        AND thread_hash=$4 AND message_hash=$5 AND observed AND NOT deleted)")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(key(thread)).bind(key(mid)).fetch_one(pool).await
}

pub async fn store_interaction(
    tx: &mut Transaction<'_, Postgres>,
    scope: Scope,
    thread: &str,
    mid: &str,
    sealed: &str,
    from_send: bool,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO facai.chat_message_state AS m(workspace_id,connection_id,auth_generation,thread_hash,message_hash,sealed_interaction)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(workspace_id,connection_id,auth_generation,thread_hash,message_hash)
        DO UPDATE SET sealed_interaction=$6 WHERE NOT m.deleted AND ($7 OR m.sealed_interaction IS NULL)")
        .bind(scope.0).bind(scope.1).bind(scope.2).bind(key(thread)).bind(key(mid)).bind(sealed).bind(from_send).execute(&mut **tx).await?;
    Ok(())
}

pub async fn merge_history(
    pool: &PgPool,
    connection: &ChannelConnection,
    thread: &str,
    messages: &mut [ChatMessage],
) -> Result<Vec<Option<String>>, sqlx::Error> {
    if messages.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<_> = messages
        .iter()
        .map(|m| key(&m.external_message_id))
        .collect();
    let mut secrets = vec![None; messages.len()];
    let evidence = sqlx::query_as::<_, (i64, Option<i16>, Option<bool>, Option<i64>, Option<i64>,Option<bool>,Option<bool>,Option<String>,bool)>(
        "SELECT ids.n, m.delivery, m.deleted, w.delivered_ms, w.read_ms,m.echo,m.observed,m.sealed_interaction,
                coalesce(m.received,false)
         FROM unnest($5::bytea[]) WITH ORDINALITY ids(hash,n)
         LEFT JOIN facai.chat_message_state m ON m.workspace_id=$1 AND m.connection_id=$2
            AND m.auth_generation=$3 AND m.thread_hash=$4 AND m.message_hash=ids.hash
         LEFT JOIN facai.chat_delivery_watermarks w ON w.workspace_id=$1 AND w.connection_id=$2
            AND w.auth_generation=$3 AND w.thread_hash=$4",
    )
    .bind(connection.workspace_id)
    .bind(connection.connection_id)
    .bind(connection.auth_generation)
    .bind(key(thread))
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    let mut fresh = vec![];
    let mut tombstones = vec![];
    let cloud = connection.provider == getrich_core::chat::ChatProviderKind::Meta
        && connection.channel == getrich_core::chat::ChatChannel::Whatsapp;
    let instagram = super::instagram::applies(connection);
    for (index, delivery, deleted, delivered_ms, read_ms, echo, observed, secret, received) in
        evidence
    {
        let message = &mut messages[(index - 1) as usize];
        if deleted == Some(true) || message.deleted {
            if deleted != Some(true) {
                tombstones.push(ids[(index - 1) as usize].clone());
            }
            message.can_quote = false;
            message.echo = false;
            message.interaction = None;
            message.text.clear();
            message.attachments.clear();
            message.deleted = true;
        }
        if !message.deleted
            && matches!(
                message.direction,
                MessageDirection::Inbound | MessageDirection::Outbound
            )
            && message.visibility == getrich_core::chat::MessageVisibility::Public
        {
            secrets[(index - 1) as usize] = secret;
            message.echo = echo.unwrap_or(false) && message.direction == MessageDirection::Outbound;
            // Only a verified current poll, inbound event or observation under
            // this generation can grant quote authority for retained history.
            message.can_quote = connection.capabilities.quote_reply
                && ((!cloud && !instagram)
                    || (instagram && message.can_quote)
                    || received
                    || observed == Some(true))
                && message.external_message_id.len() <= 1024
                && getrich_core::chat::interaction::bounded(&message.external_message_id, 1024);
            if message.can_quote && !observed.unwrap_or(false) {
                fresh.push(ids[(index - 1) as usize].clone());
            }
        }
        if message.direction != MessageDirection::Outbound {
            continue;
        }
        message.delivery_status.merge(delivery.unwrap_or_default());
        if let Ok(sent) = DateTime::parse_from_rfc3339(&message.sent_at)
            .or_else(|_| DateTime::parse_from_str(&message.sent_at, "%Y-%m-%dT%H:%M:%S%.f%z"))
        {
            let ms = sent.timestamp_millis();
            if ms > 0 && read_ms.is_some_and(|end| ms <= end) {
                message.delivery_status.merge(Status::Read.evidence());
            } else if ms > 0 && delivered_ms.is_some_and(|end| ms <= end) {
                message.delivery_status.merge(Status::Delivered.evidence());
            }
        }
    }
    // History can expose a deletion before the webhook arrives. Invalidate a
    // previously observed quote target even for a different open client.
    if !tombstones.is_empty() {
        let mut tx = pool.begin().await?;
        mark_deleted(&mut tx, connection, thread, &tombstones).await?;
        tx.commit().await?;
    }
    if !fresh.is_empty() {
        sqlx::query("INSERT INTO facai.chat_message_state AS m(workspace_id,connection_id,auth_generation,thread_hash,message_hash,observed)
            SELECT $1,$2,$3,$4,h,true FROM (SELECT DISTINCT unnest($5::bytea[]) AS h) ids
            ON CONFLICT(workspace_id,connection_id,auth_generation,thread_hash,message_hash) DO UPDATE SET observed=true WHERE NOT m.deleted")
            .bind(connection.workspace_id).bind(connection.connection_id).bind(connection.auth_generation).bind(key(thread)).bind(fresh).execute(pool).await?;
    }
    Ok(secrets)
}
