//! Persist a private bot transcript in the existing chat tables. A poller
//! commits incoming rows with its cursor and command jobs, never ahead of them.
use chrono::{DateTime, Utc};
use getrich_core::chat::{ChannelConnection, SendMessageCommand};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

async fn check_connection(
    tx: &mut Transaction<'_, Postgres>,
    conn: &ChannelConnection,
) -> Result<(), sqlx::Error> {
    sqlx::query_scalar::<_, Uuid>(
        "SELECT connection_id FROM facai.chat_connections
         WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3
           AND configuration_revision=$4 AND provider_account_id=$5
           AND provider='wechat_ilink' AND channel='wechat' AND provider_integration_ref='wechat-bot'
           AND enabled AND authorization_state='authorized' AND connection_state='connected'
         FOR SHARE",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(conn.auth_generation)
    .bind(conn.configuration_revision)
    .bind(&conn.provider_account_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(())
}

/// Receives the verified sender of a private message. The provider's message ID
/// is scoped by conversation across reauthorization, independently of the cursor.
pub async fn record_inbound(
    tx: &mut Transaction<'_, Postgres>,
    conn: &ChannelConnection,
    peer: &str,
    message_id: &str,
    body: &str,
    sent_at: DateTime<Utc>,
) -> Result<Option<(Uuid, Uuid)>, sqlx::Error> {
    check_connection(tx, conn).await?;
    let thread: Uuid = sqlx::query_scalar(
        "WITH channel AS (
            INSERT INTO facai.chat_channels (workspace_id,provider,external_id,name)
            VALUES ($1,'wechat_ilink',$2::uuid::text,$3)
            ON CONFLICT (workspace_id,provider,external_id)
            DO UPDATE SET name=EXCLUDED.name RETURNING id
         )
         INSERT INTO facai.chat_conversations (workspace_id,channel_id,connection_id,external_id)
         SELECT $1,id,$2,$4 FROM channel
         ON CONFLICT (workspace_id,channel_id,external_id)
         DO UPDATE SET connection_id=EXCLUDED.connection_id
         WHERE facai.chat_conversations.connection_id=EXCLUDED.connection_id
         RETURNING id",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(&conn.display_name)
    .bind(peer)
    .fetch_one(&mut **tx)
    .await?;
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO facai.chat_messages (
            workspace_id,connection_id,conversation_id,external_id,
            sender_kind,visibility,body_text,sent_at,delivery_status
         ) VALUES ($1,$2,$3,$4,'visitor','visitor',$5,$6,'sent')
         ON CONFLICT (workspace_id,conversation_id,external_id) DO NOTHING
         RETURNING id",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(thread)
    .bind(format!("in:{message_id}"))
    .bind(body)
    .bind(sent_at)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(id) = inserted else {
        return Ok(None);
    };
    refresh_preview(tx, conn, thread).await?;
    super::changes::bump(tx, conn.workspace_id, conn.connection_id).await?;
    Ok(Some((thread, id)))
}

/// Only a provider response containing a concrete message ID reaches this
/// path. Unconfirmed submissions remain in the shared durable intent ledger.
pub async fn record_accepted(
    pool: &PgPool,
    conn: &ChannelConnection,
    thread: Uuid,
    peer: &str,
    command: &SendMessageCommand,
    external_id: &str,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    check_connection(&mut tx, conn).await?;
    sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM facai.chat_conversations
         WHERE workspace_id=$1 AND connection_id=$2 AND id=$3 AND external_id=$4
         FOR UPDATE",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(thread)
    .bind(peer)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO facai.chat_messages (
            workspace_id,connection_id,conversation_id,external_id,sender_kind,visibility,
            body_text,sent_at,delivery_status,client_idempotency_key
         ) VALUES ($1,$2,$3,$4,'staff','visitor',$5,clock_timestamp(),'accepted',$6)",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(thread)
    .bind(external_id)
    .bind(&command.text)
    .bind(&command.idempotency_key)
    .execute(&mut *tx)
    .await?;
    refresh_preview(&mut tx, conn, thread).await?;
    tx.commit().await
}

// Both paths already hold the thread lock. Match history's exact ordering so a
// late update or two messages with equal timestamps cannot regress the preview.
async fn refresh_preview(
    tx: &mut Transaction<'_, Postgres>,
    conn: &ChannelConnection,
    thread: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE facai.chat_conversations
         SET last_message_preview=left(latest.body_text,240), last_message_at=latest.sent_at,
             updated_at=clock_timestamp()
         FROM (
            SELECT body_text,sent_at FROM facai.chat_messages
            WHERE workspace_id=$1 AND connection_id=$2 AND conversation_id=$3 AND visibility='visitor'
            ORDER BY sent_at DESC,id DESC LIMIT 1
         ) latest
         WHERE workspace_id=$1 AND connection_id=$2 AND id=$3",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(thread)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
