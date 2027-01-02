//! Local Instagram history. Only the provider's latest window is retrievable.
//! A missing row in a poll therefore cannot serve as evidence of deletion.
use super::changes::key;
use chrono::{DateTime, Utc};
use getrich_core::{
    chat::{
        ChannelConnection, ChatChannel, ChatMessage, ChatProviderKind, MessageDeliveryStatus,
        MessageDirection, MessagePage, MessageVisibility, NormalizedWebhookEvent,
        NormalizedWebhookEventKind as Kind, SendMessageCommand, SendMessageReceipt,
    },
    crypto::{CredentialCrypto, EncryptionContext},
};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use std::collections::BTreeMap;
use uuid::Uuid;

pub fn applies(conn: &ChannelConnection) -> bool {
    conn.provider == ChatProviderKind::Meta && conn.channel == ChatChannel::Instagram
}

fn invalid() -> sqlx::Error {
    sqlx::Error::Protocol("Invalid Instagram history record or scope".into())
}

pub(crate) fn record_id(connection: Uuid, account: &[u8], thread: &[u8], mid: &[u8]) -> String {
    hex::encode(
        Sha256::new()
            .chain_update(connection.as_bytes())
            .chain_update(account)
            .chain_update(thread)
            .chain_update(mid)
            .finalize(),
    )
}

// A provider timestamp supersedes local acceptance time. Polling can correct
// provisional messages, but never restore content after a signed deletion.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(i16)]
enum Origin {
    Incomplete = 0,
    Accepted = 1,
    Webhook = 2,
    History = 3,
}

fn sent_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .or_else(|_| DateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f%z"))
        .ok()
        .map(|time| time.timestamp_millis())
}

/// Graph's order for equal timestamps can differ from the archive's read cursor.
pub fn latest_inbound(items: &[ChatMessage]) -> Option<&str> {
    items
        .iter()
        .filter(|m| !m.deleted && m.direction == MessageDirection::Inbound)
        .max_by_key(|m| {
            (
                sent_ms(&m.sent_at).unwrap_or(0),
                key(&m.external_message_id),
            )
        })
        .map(|m| m.external_message_id.as_str())
}

fn classify(
    conn: &ChannelConnection,
    msg: &ChatMessage,
    origin: Origin,
) -> Result<Origin, sqlx::Error> {
    if !applies(conn)
        || msg.provider != conn.provider
        || msg.channel != conn.channel
        || msg.connection_id != conn.connection_id
        || msg.visibility != MessageVisibility::Public
        || msg.external_message_id.is_empty()
        || msg.external_thread_key.is_empty()
    {
        return Err(invalid());
    }
    if msg.deleted {
        return Ok(origin);
    }
    if msg.direction == MessageDirection::System {
        return Ok(Origin::Incomplete);
    }
    if msg.text.trim().is_empty()
        || matches!(
            msg.text.as_str(),
            "平台不支持显示此消息内容" | "此消息的内容当前无法从平台读取"
        )
    {
        // Verified media can repair a placeholder, but must not displace
        // a complete webhook or history body.
        return Ok(if msg.attachments.iter().any(|a| a.source.is_some()) {
            Origin::Accepted
        } else {
            Origin::Incomplete
        });
    }
    Ok(origin)
}

type MessageKey = (Vec<u8>, Vec<u8>);

/// A poll usually overlaps the previous window. Compare only keyed tags
/// before encrypting. The upsert still arbitrates concurrent deliveries.
async fn save(
    tx: &mut Transaction<'_, Postgres>,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    items: &[ChatMessage],
    origin: Origin,
    recent: bool,
) -> Result<bool, sqlx::Error> {
    let account = key(&conn.provider_account_id);
    let mut pending = BTreeMap::<MessageKey, (&ChatMessage, Origin)>::new();
    for msg in items {
        let rank = classify(conn, msg, origin)?;
        if recent && (msg.deleted || rank == Origin::Incomplete) {
            continue;
        }
        let id = (key(&msg.external_thread_key), key(&msg.external_message_id));
        if pending.get(&id).is_some_and(|(old, old_rank)| {
            old.deleted || (!msg.deleted && (*old_rank as i16) > rank as i16)
        }) {
            continue;
        }
        pending.insert(id, (msg, rank));
    }
    if pending.is_empty() {
        return Ok(false);
    }
    let mut known = BTreeMap::new();
    if recent || origin == Origin::History {
        let (threads, mids): (Vec<_>, Vec<_>) = pending.keys().cloned().unzip();
        let rows = sqlx::query_as::<_, (Vec<u8>, Vec<u8>, i16, Option<String>)>(
            "SELECT thread_hash,message_hash,source_rank,content_tag
             FROM facai.chat_instagram_history
             JOIN unnest($4::bytea[], $5::bytea[]) AS requested(thread_hash,message_hash)
               USING (thread_hash,message_hash)
             WHERE workspace_id=$1 AND connection_id=$2 AND account_hash=$3",
        )
        .bind(conn.workspace_id)
        .bind(conn.connection_id)
        .bind(&account)
        .bind(threads)
        .bind(mids)
        .fetch_all(&mut **tx)
        .await?;
        for (thread, mid, rank, tag) in rows {
            known.insert((thread, mid), (rank, tag));
        }
    }
    let mut writes = Vec::new();
    for (id, (msg, rank)) in pending {
        let prior = known.get(&id);
        if prior.is_some_and(|(old_rank, tag)| {
            tag.is_none()
                || (!msg.deleted && (*old_rank > rank as i16 || (recent && *old_rank > 0)))
        }) {
            continue;
        }
        let (thread, mid) = id;
        let (sealed, tag) = if msg.deleted {
            (None, None)
        } else {
            let record = record_id(conn.connection_id, &account, &thread, &mid);
            let context = EncryptionContext {
                purpose: "instagram-message",
                workspace_id: &conn.workspace_id.to_string(),
                record_id: &record,
            };
            let mut stored = msg.clone();
            // Media links, quote eligibility and delivery evidence are resolved
            // separately against the current authorization when reading.
            stored.attachments.clear();
            stored.can_quote = false;
            stored.echo = false;
            let body = serde_json::to_string(&stored).map_err(|_| invalid())?;
            let tag = crypto.stable_id("instagram-body", &[&record, &body]);
            if prior.is_some_and(|(old_rank, old)| {
                *old_rank == rank as i16 && old.as_ref() == Some(&tag)
            }) {
                continue;
            }
            let sealed = crypto.encrypt(&body, &context).map_err(|_| invalid())?;
            (Some(sealed), Some(tag))
        };
        writes.push((
            thread,
            mid,
            sent_ms(&msg.sent_at).unwrap_or(0),
            sealed,
            tag,
            msg.deleted,
            rank as i16,
        ));
    }
    if writes.is_empty() {
        return Ok(false);
    }
    let mut query = sqlx::QueryBuilder::<Postgres>::new(
        "INSERT INTO facai.chat_instagram_history AS h
        (workspace_id,connection_id,account_hash,thread_hash,message_hash,sent_ms,
         sealed_message,content_tag,deleted,source_rank,was_backfilled) ",
    );
    query.push_values(
        writes,
        |mut values, (thread, mid, ms, sealed, tag, deleted, rank)| {
            values
                .push_bind(conn.workspace_id)
                .push_bind(conn.connection_id)
                .push_bind(&account)
                .push_bind(thread)
                .push_bind(mid)
                .push_bind(ms)
                .push_bind(sealed)
                .push_bind(tag)
                .push_bind(deleted)
                .push_bind(rank)
                .push_bind(recent);
        },
    );
    query.push(
        " ON CONFLICT (workspace_id,connection_id,account_hash,thread_hash,message_hash)
        DO UPDATE SET sealed_message=EXCLUDED.sealed_message, content_tag=EXCLUDED.content_tag,
           deleted=EXCLUDED.deleted, source_rank=EXCLUDED.source_rank,
           was_backfilled=h.was_backfilled OR EXCLUDED.was_backfilled,
           sent_ms=CASE WHEN EXCLUDED.sent_ms>0 THEN EXCLUDED.sent_ms ELSE h.sent_ms END
        WHERE NOT h.deleted AND (EXCLUDED.deleted OR EXCLUDED.source_rank>h.source_rank
          OR (EXCLUDED.source_rank=3 AND h.source_rank=3 AND h.content_tag<>EXCLUDED.content_tag))",
    );
    let changed = query
        .build()
        .persistent(items.len() == 1)
        .execute(&mut **tx)
        .await?
        .rows_affected()
        > 0;
    // Both signed unsends and confirmed history deletions write tombstones.
    // Keep receipt deduplication, but remove pending copies in this transaction.
    if changed && !recent {
        let withdrawn: Vec<_> = items
            .iter()
            .filter(|m| m.deleted)
            .map(|m| {
                super::changes::conversation_notice_id(
                    conn,
                    &m.external_thread_key,
                    &m.external_message_id,
                )
            })
            .collect();
        if !withdrawn.is_empty() {
            sqlx::query(
                "UPDATE facai.notification_events SET preview_snippet=NULL
                 WHERE event_key=ANY($1) AND kind='chat_message' AND source_account_id=$2",
            )
            .bind(&withdrawn)
            .bind(conn.connection_id.to_string())
            .execute(&mut **tx)
            .await?;
            crate::routines::withdraw_chat(tx, conn.workspace_id, conn.connection_id, &withdrawn)
                .await?;
        }
    }
    Ok(changed)
}

/// The caller owns the verified account lock and webhook receipt transaction.
/// False means an old message was replayed after an unsend. Suppress its
/// notification, media and reply window even across a new authorization.
pub async fn save_event(
    tx: &mut Transaction<'_, Postgres>,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    event: &NormalizedWebhookEvent,
) -> Result<bool, sqlx::Error> {
    let (Some(thread), Some(mid)) = (&event.external_thread_key, &event.external_message_id) else {
        return Ok(true);
    };
    let direction = match event.kind {
        Kind::MessageReceived => MessageDirection::Inbound,
        Kind::MessageDeliveryUpdated(MessageDeliveryStatus::Sent) => MessageDirection::Outbound,
        Kind::MessageDeleted => MessageDirection::System,
        _ => return Ok(true),
    };
    if event.provider != conn.provider
        || event.channel != Some(conn.channel)
        || event.provider_account_id.as_ref() != Some(&conn.provider_account_id)
    {
        return Err(invalid());
    }
    let timestamp = event
        .event_ms
        .and_then(DateTime::from_timestamp_millis)
        .unwrap_or_else(Utc::now);
    let msg = ChatMessage {
        connection_id: conn.connection_id,
        channel: conn.channel,
        provider: conn.provider,
        external_thread_key: thread.clone(),
        external_message_id: mid.clone(),
        message_id: None,
        visibility: MessageVisibility::Public,
        direction,
        sent_at: timestamp.to_rfc3339(),
        text: event.message_preview.clone().unwrap_or_default(),
        deleted: event.kind == Kind::MessageDeleted,
        delivery_status: MessageDeliveryStatus::Sent,
        interaction: event.interaction.clone(),
        attachments: Vec::new(),
        can_quote: false,
        echo: false,
    };
    let changed = save(
        tx,
        crypto,
        conn,
        std::slice::from_ref(&msg),
        Origin::Webhook,
        false,
    )
    .await?;
    if msg.deleted {
        return Ok(true);
    }
    if changed {
        // A delayed delivery can sit behind an already loaded cursor. Only
        // invalidate those pages when a newer row exists in the same thread.
        sqlx::query(
            "UPDATE facai.chat_instagram_history h SET was_backfilled=true
             WHERE workspace_id=$1 AND connection_id=$2 AND account_hash=$3 AND thread_hash=$4
               AND message_hash=$5 AND NOT was_backfilled AND EXISTS (
                 SELECT FROM facai.chat_instagram_history newer
                 WHERE newer.workspace_id=$1 AND newer.connection_id=$2 AND newer.account_hash=$3
                   AND newer.thread_hash=$4 AND NOT newer.deleted
                   AND (newer.sent_ms,newer.message_hash)>(h.sent_ms,h.message_hash))",
        )
        .bind(conn.workspace_id)
        .bind(conn.connection_id)
        .bind(key(&conn.provider_account_id))
        .bind(key(thread))
        .bind(key(mid))
        .execute(&mut **tx)
        .await?;
        return Ok(true);
    }
    sqlx::query_scalar("SELECT NOT deleted FROM facai.chat_instagram_history
        WHERE workspace_id=$1 AND connection_id=$2 AND account_hash=$3 AND thread_hash=$4 AND message_hash=$5")
        .bind(conn.workspace_id).bind(conn.connection_id).bind(key(&conn.provider_account_id))
        .bind(key(thread)).bind(key(mid)).fetch_one(&mut **tx).await
}

pub async fn save_sent(
    tx: &mut Transaction<'_, Postgres>,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    command: &SendMessageCommand,
    receipt: &SendMessageReceipt,
) -> Result<(), sqlx::Error> {
    let Some(mid) = &receipt.external_message_id else {
        return Ok(());
    };
    if command.external_thread_key != receipt.external_thread_key {
        return Err(invalid());
    }
    let msg = ChatMessage {
        connection_id: command.connection_id,
        channel: conn.channel,
        provider: conn.provider,
        external_thread_key: command.external_thread_key.clone(),
        external_message_id: mid.clone(),
        message_id: None,
        visibility: MessageVisibility::Public,
        direction: MessageDirection::Outbound,
        sent_at: Utc::now().to_rfc3339(),
        text: command.text.clone(),
        deleted: false,
        delivery_status: receipt.delivery_status,
        interaction: command.interaction.clone(),
        attachments: Vec::new(),
        can_quote: false,
        echo: false,
    };
    save(tx, crypto, conn, &[msg], Origin::Accepted, false).await?;
    Ok(())
}

pub async fn sync_history(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    thread: &str,
    items: &[ChatMessage],
) -> Result<(), sqlx::Error> {
    if items.iter().any(|m| m.external_thread_key != thread) {
        return Err(invalid());
    }
    sync(pool, crypto, conn, items, false).await?;
    Ok(())
}

/// Embedded conversations contain less metadata than a history page.
/// Only fill gaps; never give these messages reply or quote authority.
pub async fn sync_recent(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    items: &[ChatMessage],
) -> Result<bool, sqlx::Error> {
    sync(pool, crypto, conn, items, true).await
}

async fn sync(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    items: &[ChatMessage],
    recent: bool,
) -> Result<bool, sqlx::Error> {
    if items.len() > 200 || !applies(conn) {
        return Err(invalid());
    }
    let mut tx = pool.begin().await?;
    // Fence the entire response including polls in flight during reauthorization.
    sqlx::query("SELECT 1 FROM facai.chat_connections WHERE workspace_id=$1 AND connection_id=$2
        AND provider='meta' AND channel='instagram' AND provider_account_id=$3
        AND auth_generation=$4 AND configuration_revision=$5 AND enabled
        AND authorization_state='authorized' AND connection_state IN ('connected','pending_verification')
        FOR SHARE")
        .bind(conn.workspace_id).bind(conn.connection_id).bind(&conn.provider_account_id)
        .bind(conn.auth_generation).bind(conn.configuration_revision).fetch_one(&mut *tx).await?;
    let origin = if recent {
        Origin::Accepted
    } else {
        Origin::History
    };
    let changed = save(&mut tx, crypto, conn, items, origin, recent).await?;
    // The archive filters withdrawn rows before the normal history merge.
    if !recent && let Some(first) = items.first() {
        let deleted: Vec<_> = items
            .iter()
            .filter(|m| m.deleted)
            .map(|m| key(&m.external_message_id))
            .collect();
        if !deleted.is_empty() {
            super::changes::mark_deleted(&mut tx, conn, &first.external_thread_key, &deleted)
                .await?;
        }
    }
    if recent && changed {
        super::changes::bump(&mut tx, conn.workspace_id, conn.connection_id).await?;
    }
    tx.commit().await?;
    Ok(changed)
}

/// Backfill can insert behind a loaded cursor. Count it independently from
/// unsends so withdrawing a recovered message also invalidates earlier pages.
/// Read before the page so a concurrent change is picked up on the next head.
pub async fn history_epoch(
    pool: &PgPool,
    conn: &ChannelConnection,
    thread: &str,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT count(*) FILTER (WHERE deleted) + count(*) FILTER (WHERE was_backfilled)
        FROM facai.chat_instagram_history WHERE workspace_id=$1 AND connection_id=$2
        AND account_hash=$3 AND thread_hash=$4 AND (deleted OR was_backfilled)",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(key(&conn.provider_account_id))
    .bind(key(thread))
    .fetch_one(pool)
    .await
}

pub async fn history(
    pool: &PgPool,
    crypto: &CredentialCrypto,
    conn: &ChannelConnection,
    thread: &str,
    cursor: Option<&str>,
    limit: usize,
) -> Result<MessagePage, sqlx::Error> {
    if !applies(conn) || !(1..=100).contains(&limit) {
        return Err(invalid());
    }
    let (before, tie) = if let Some(cursor) = cursor {
        let (ms, hash) = cursor.split_once(':').ok_or_else(invalid)?;
        if hash.len() != 64 {
            return Err(invalid());
        }
        (
            ms.parse::<i64>().map_err(|_| invalid())?,
            hex::decode(hash).map_err(|_| invalid())?,
        )
    } else {
        (i64::MAX, Vec::new())
    };
    let account = key(&conn.provider_account_id);
    let thread_hash = key(thread);
    let mut rows = sqlx::query_as::<_, (i64, Vec<u8>, String)>(
        "SELECT sent_ms,message_hash,sealed_message FROM facai.chat_instagram_history
         WHERE workspace_id=$1 AND connection_id=$2 AND account_hash=$3 AND thread_hash=$4
           AND NOT deleted AND (sent_ms,message_hash)<($5,$6)
           AND EXISTS (SELECT FROM facai.chat_connections WHERE workspace_id=$1 AND connection_id=$2
               AND provider='meta' AND channel='instagram' AND provider_account_id=$8
               AND auth_generation=$9 AND configuration_revision=$10 AND enabled
               AND authorization_state='authorized' AND connection_state IN ('connected','pending_verification'))
         ORDER BY sent_ms DESC,message_hash DESC LIMIT $7",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(&account)
    .bind(&thread_hash)
    .bind(before)
    .bind(tie)
    .bind(limit as i64 + 1)
    .bind(&conn.provider_account_id)
    .bind(conn.auth_generation)
    .bind(conn.configuration_revision)
    .fetch_all(pool)
    .await?;
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next_cursor = rows
        .last()
        .filter(|_| has_more)
        .map(|(ms, hash, _)| format!("{ms}:{}", hex::encode(hash)));
    let mut items = Vec::with_capacity(rows.len());
    for (ms, hash, body) in rows.into_iter().rev() {
        let context = EncryptionContext {
            purpose: "instagram-message",
            workspace_id: &conn.workspace_id.to_string(),
            record_id: &record_id(conn.connection_id, &account, &thread_hash, &hash),
        };
        let plain = crypto.decrypt(&body, &context).map_err(|_| invalid())?;
        let mut msg: ChatMessage = serde_json::from_str(&plain).map_err(|_| invalid())?;
        if sent_ms(&msg.sent_at).is_none()
            && ms > 0
            && let Some(saved) = DateTime::from_timestamp_millis(ms)
        {
            msg.sent_at = saved.to_rfc3339();
        }
        if msg.external_thread_key != thread
            || key(&msg.external_message_id) != hash
            || msg.connection_id != conn.connection_id
        {
            return Err(invalid());
        }
        items.push(msg);
    }
    Ok(MessagePage {
        items,
        has_more,
        next_cursor,
        reply_window: None,
    })
}
