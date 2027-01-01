//! Cloud API has no historical conversation list. Keep the signed transcript
//! under a stable connection, while media and reply authority stay generation-scoped.
use super::changes;
use chrono::{DateTime, Utc};
use getrich_core::chat::{ChannelConnection, NormalizedWebhookEvent};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

struct Entry<'a> {
    peer: &'a str,
    name: Option<&'a str>,
    mid: &'a str,
    body: &'a str,
    sent: Option<DateTime<Utc>>,
    request_id: Option<Uuid>,
    delivery: &'static str,
}

async fn append(
    tx: &mut Transaction<'_, Postgres>,
    c: &ChannelConnection,
    entry: Entry<'_>,
) -> Result<bool, sqlx::Error> {
    let thread: Uuid = sqlx::query_scalar(
        "WITH binding AS (
            SELECT workspace_id,connection_id,display_name FROM facai.chat_connections
            WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3
                AND configuration_revision=$4 AND provider_account_id=$5 AND native_account_ref=$5
                AND enabled AND authorization_state='authorized'
                AND connection_state IN ('connected','pending_verification')
                AND provider='meta' AND channel='whatsapp' AND provider_integration_ref='meta-whatsapp'
            FOR SHARE
         ), channel AS (
            INSERT INTO facai.chat_channels(workspace_id,provider,external_id,name)
            SELECT workspace_id,'meta-whatsapp',connection_id::text,display_name FROM binding
            ON CONFLICT(workspace_id,provider,external_id) DO UPDATE SET name=EXCLUDED.name
            RETURNING id
         )
         INSERT INTO facai.chat_conversations AS t(workspace_id,channel_id,connection_id,external_id,visitor_name)
         SELECT $1,id,$2,$6,$7 FROM channel
         ON CONFLICT(workspace_id,channel_id,external_id)
         DO UPDATE SET connection_id=EXCLUDED.connection_id
         WHERE t.connection_id=EXCLUDED.connection_id RETURNING id",
    )
    .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(c.configuration_revision)
    .bind(&c.provider_account_id).bind(entry.peer).bind(entry.name)
    .fetch_one(&mut **tx).await?;
    let inbound = entry.request_id.is_none();
    let inserted = sqlx::query(
        "INSERT INTO facai.chat_messages(workspace_id,connection_id,conversation_id,external_id,
            sender_kind,visibility,body_text,sent_at,delivery_status,client_idempotency_key)
         VALUES ($1,$2,$3,$4,$5,'visitor',$6,coalesce($7,clock_timestamp()),$8,$9)
         ON CONFLICT(workspace_id,conversation_id,external_id) DO NOTHING",
    )
    .bind(c.workspace_id)
    .bind(c.connection_id)
    .bind(thread)
    .bind(entry.mid)
    .bind(if inbound { "visitor" } else { "staff" })
    .bind(entry.body)
    .bind(entry.sent)
    .bind(entry.delivery)
    .bind(entry.request_id.map(|id| id.to_string()))
    .execute(&mut **tx)
    .await?;
    if inserted.rows_affected() == 0 {
        return Ok(false);
    }
    // The thread is locked by the upsert. A late webhook must not replace a
    // more recent preview, even if the two events have the same timestamp.
    sqlx::query(
        "UPDATE facai.chat_conversations
         SET last_message_preview=left(coalesce(nullif(latest.body_text,''),'[附件]'),240),
             visitor_name=CASE WHEN visitor_name IS NULL OR last_message_at<=$6
                THEN coalesce($5,visitor_name) ELSE visitor_name END,
             last_message_at=latest.sent_at,unread_count=unread_count+$4,updated_at=clock_timestamp()
         FROM (SELECT body_text,sent_at FROM facai.chat_messages
               WHERE workspace_id=$1 AND connection_id=$2 AND conversation_id=$3 AND visibility='visitor'
               ORDER BY sent_at DESC,id DESC LIMIT 1) latest
         WHERE workspace_id=$1 AND connection_id=$2 AND id=$3",
    ).bind(c.workspace_id).bind(c.connection_id).bind(thread).bind(i32::from(inbound))
    .bind(entry.name).bind(entry.sent)
    .execute(&mut **tx).await?;
    Ok(true)
}

/// Called within the signed receipt transaction. Cross-generation replays of
/// a stored message must not reopen the reply window, notify or count twice.
pub async fn record_inbound(
    tx: &mut Transaction<'_, Postgres>,
    c: &ChannelConnection,
    event: &NormalizedWebhookEvent,
) -> Result<bool, sqlx::Error> {
    let (Some(peer), Some(mid), Some(sent)) = (
        event.external_thread_key.as_deref(),
        event.external_message_id.as_deref(),
        event.event_ms.and_then(DateTime::from_timestamp_millis),
    ) else {
        return Ok(false);
    };
    if event.provider_account_id.as_deref() != Some(&c.provider_account_id)
        || event.kind != getrich_core::chat::NormalizedWebhookEventKind::MessageReceived
        || mid.is_empty()
        || peer.is_empty()
    {
        return Ok(false);
    }
    append(
        tx,
        c,
        Entry {
            peer,
            mid,
            name: event.sender_name.as_deref(),
            body: event.message_preview.as_deref().unwrap_or_default(),
            sent: Some(sent),
            request_id: None,
            delivery: "sent",
        },
    )
    .await
}

pub(super) async fn record_accepted(
    tx: &mut Transaction<'_, Postgres>,
    c: &ChannelConnection,
    peer: &str,
    mid: &str,
    request_id: Uuid,
    body: &str,
    pending: bool,
) -> Result<(), sqlx::Error> {
    if !append(
        tx,
        c,
        Entry {
            peer,
            mid,
            name: None,
            body,
            sent: None,
            request_id: Some(request_id),
            delivery: if pending { "pending" } else { "accepted" },
        },
    )
    .await?
    {
        return Err(sqlx::Error::Protocol(
            "duplicate cloud message receipt".into(),
        ));
    }
    // The accepted message is now present in this generation's own public
    // transcript. Keep its quote evidence separate from later status events.
    sqlx::query(
        "INSERT INTO facai.chat_message_state AS m
          (workspace_id,connection_id,auth_generation,thread_hash,message_hash,observed)
         VALUES($1,$2,$3,$4,$5,true)
         ON CONFLICT(workspace_id,connection_id,auth_generation,thread_hash,message_hash)
         DO UPDATE SET observed=true WHERE NOT m.deleted",
    )
    .bind(c.workspace_id)
    .bind(c.connection_id)
    .bind(c.auth_generation)
    .bind(changes::key(peer))
    .bind(changes::key(mid))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Mirror the strongest evidence to the local transcript across token renewal.
/// Both receipt and accepted-send paths hold the changes row lock here, so a
/// status delivered before the Graph POST returns is also reconciled.
pub async fn project_status(
    tx: &mut Transaction<'_, Postgres>,
    c: &ChannelConnection,
    peer: &str,
    mid: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE facai.chat_messages AS m
         SET delivery_status=(ARRAY['sent','failed','delivered','read'])[s.delivery-3]
         FROM facai.chat_message_state s,facai.chat_conversations t
         WHERE s.workspace_id=$1 AND s.connection_id=$2 AND s.auth_generation=$3
           AND s.thread_hash=$4 AND s.message_hash=$5 AND s.delivery BETWEEN 4 AND 7
           AND t.workspace_id=$1 AND t.connection_id=$2 AND t.external_id=$6
           AND m.workspace_id=$1 AND m.connection_id=$2 AND m.conversation_id=t.id
           AND m.external_id=$7 AND m.sender_kind='staff' AND m.visibility='visitor'
           AND s.delivery>CASE m.delivery_status WHEN 'read' THEN 7 WHEN 'delivered' THEN 6
               WHEN 'failed' THEN 5 WHEN 'sent' THEN 4 ELSE 3 END",
    )
    .bind(c.workspace_id)
    .bind(c.connection_id)
    .bind(c.auth_generation)
    .bind(changes::key(peer))
    .bind(changes::key(mid))
    .bind(peer)
    .bind(mid)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub async fn thread_id(
    pool: &PgPool,
    c: &ChannelConnection,
    peer: &str,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar("SELECT id FROM facai.chat_conversations WHERE workspace_id=$1 AND connection_id=$2 AND external_id=$3")
        .bind(c.workspace_id).bind(c.connection_id).bind(peer).fetch_optional(pool).await
}

/// A long sequence of outbound messages can hide the latest inbound beyond
/// the first page. Scope the receipt directly to that conversation instead.
pub async fn latest_inbound(
    pool: &PgPool,
    c: &ChannelConnection,
    peer: &str,
) -> Result<Option<(String, DateTime<Utc>, bool)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT m.external_id, t.updated_at, t.unread_count>0 FROM facai.chat_conversations t
         JOIN facai.chat_messages m ON m.workspace_id=t.workspace_id
              AND m.connection_id=t.connection_id AND m.conversation_id=t.id
         WHERE t.workspace_id=$1 AND t.connection_id=$2 AND t.external_id=$3
             AND m.sender_kind='visitor' AND m.visibility='visitor' AND m.external_id IS NOT NULL
         ORDER BY m.sent_at DESC,m.id DESC LIMIT 1",
    )
    .bind(c.workspace_id)
    .bind(c.connection_id)
    .bind(peer)
    .fetch_optional(pool)
    .await
}

/// The provider confirmation only covers the head the operator actually saw.
/// Lock before rechecking both head and thread version. A late arrival
/// during the HTTP call can increase unread without changing the latest mid.
pub async fn acknowledge(
    pool: &PgPool,
    c: &ChannelConnection,
    peer: &str,
    mid: &str,
    observed_at: DateTime<Utc>,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let thread:Uuid=sqlx::query_scalar(
        "SELECT t.id FROM facai.chat_conversations t JOIN facai.chat_connections b USING(workspace_id,connection_id)
         WHERE t.workspace_id=$1 AND t.connection_id=$2 AND t.external_id=$3 AND b.auth_generation=$4
         AND b.configuration_revision=$5 AND b.enabled AND b.authorization_state='authorized'
         AND b.connection_state='connected' AND b.provider_integration_ref='meta-whatsapp'
         FOR SHARE OF b FOR UPDATE OF t"
    ).bind(c.workspace_id).bind(c.connection_id).bind(peer).bind(c.auth_generation).bind(c.configuration_revision)
    .fetch_one(&mut *tx).await?;
    let changed=sqlx::query(
        "UPDATE facai.chat_conversations SET unread_count=0 WHERE workspace_id=$1 AND connection_id=$2 AND id=$3 AND updated_at=$5
         AND $4=(SELECT external_id FROM facai.chat_messages
             WHERE workspace_id=$1 AND connection_id=$2 AND conversation_id=$3 AND sender_kind='visitor'
             AND visibility='visitor' ORDER BY sent_at DESC,id DESC LIMIT 1)"
    ).bind(c.workspace_id).bind(c.connection_id).bind(thread).bind(mid).bind(observed_at)
    .execute(&mut *tx).await?;
    if changed.rows_affected() != 1 {
        return Ok(false);
    }
    changes::bump(&mut tx, c.workspace_id, c.connection_id).await?;
    tx.commit().await?;
    Ok(true)
}
