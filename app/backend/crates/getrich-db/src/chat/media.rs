//! Private chat objects share one registry with native messages. The row
//! precedes every PUT, so even an interrupted upload is eligible for cleanup.
use super::WebsiteMessageRow;
use getrich_core::chat::{ChannelConnection, ChatAttachmentMeta};
use sqlx::{PgPool, Postgres, Row, Transaction, postgres::PgRow};
use std::collections::HashMap;
use uuid::Uuid;

pub struct Asset {
    pub meta: ChatAttachmentMeta,
    pub key: String,
    pub sha: Option<String>,
    pub sealed: Option<String>,
    pub remote: bool,
}
fn asset(r: &PgRow) -> Result<Asset, sqlx::Error> {
    let id: Uuid = r.try_get("id")?;
    Ok(Asset {
        key: r.try_get("object_key")?,
        sha: r.try_get("content_sha")?,
        sealed: r.try_get("sealed_source")?,
        remote: r
            .try_get::<Option<Vec<u8>>, _>("remote_mid_hash")?
            .is_some(),
        meta: ChatAttachmentMeta {
            id: id.to_string(),
            filename: r.try_get("filename")?,
            media_type: r.try_get("media_type")?,
            width: r.try_get::<Option<i32>, _>("width")?.map(|v| v as u32),
            height: r.try_get::<Option<i32>, _>("height")?.map(|v| v as u32),
            byte_size: r.try_get::<Option<i64>, _>("byte_size")?.map(|v| v as u64),
            url: None,
            thumbnail_url: None,
            source: None,
            external_only: false,
        },
    })
}

pub async fn stage(
    pool: &PgPool,
    c: &ChannelConnection,
    thread: Option<&str>,
    visitor: Option<&str>,
    key: &str,
    meta: &ChatAttachmentMeta,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO facai.chat_attachments(workspace_id,connection_id,auth_generation,id,thread_key,visitor_hash,object_key,filename,media_type,byte_size,width,height,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now()+interval '1 day')")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(Uuid::parse_str(&meta.id).map_err(|_|sqlx::Error::RowNotFound)?)
        .bind(thread).bind(visitor).bind(key).bind(&meta.filename).bind(&meta.media_type)
        .bind(meta.byte_size.map(|v|v as i64)).bind(meta.width.map(|v|v as i32)).bind(meta.height.map(|v|v as i32))
        .execute(pool).await?;
    Ok(())
}

pub async fn ready(
    pool: &PgPool,
    c: &ChannelConnection,
    id: Uuid,
    meta: &ChatAttachmentMeta,
    sha: &str,
) -> Result<(), sqlx::Error> {
    let result=sqlx::query("UPDATE facai.chat_attachments SET content_sha=$5,media_type=$6,byte_size=$7,width=$8,height=$9,filename=$10,sealed_source=NULL,
      expires_at=CASE WHEN remote_mid_hash IS NOT NULL THEN now()+interval '7 days' ELSE expires_at END
      WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND id=$4 AND NOT retiring AND expires_at>now()")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(id).bind(sha).bind(&meta.media_type)
        .bind(meta.byte_size.map(|v|v as i64)).bind(meta.width.map(|v|v as i32)).bind(meta.height.map(|v|v as i32)).bind(&meta.filename)
        .execute(pool).await?;
    if result.rows_affected() != 1 {
        return Err(sqlx::Error::RowNotFound);
    }
    Ok(())
}

/// This runs after the message insert under its existing conversation lock.
/// Replaying a send cannot append, remove or swap a previously bound file.
pub async fn bind_native(
    tx: &mut Transaction<'_, Postgres>,
    c: &ChannelConnection,
    msg: &WebsiteMessageRow,
    inserted: bool,
    visitor: Option<&str>,
    id: Option<Uuid>,
) -> Result<Vec<ChatAttachmentMeta>, sqlx::Error> {
    let thread = msg.conversation_id.to_string();
    let conflict = || sqlx::Error::Protocol("chat idempotency key payload conflict".into());
    if !inserted {
        let mut map = native(&mut **tx, c, &[msg.id]).await?;
        let files = map.remove(&msg.id).unwrap_or_default();
        if files.first().map(|m| m.id.clone()) != id.map(|v| v.to_string()) {
            // A reload may stage the same bytes under a new ID. Return the original
            // binding only if both the content and the uploader's scope match.
            let Some(id) = id else { return Err(conflict()) };
            let same:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM facai.chat_attachments a JOIN facai.chat_attachments b
                USING(workspace_id,connection_id,auth_generation,content_sha)
                WHERE a.workspace_id=$1 AND a.connection_id=$2 AND a.auth_generation=$3 AND a.message_id=$4 AND b.id=$5
                AND b.visitor_hash IS NOT DISTINCT FROM $6::text AND (b.thread_key=$7 OR (b.thread_key IS NULL AND $6 IS NOT NULL))
                AND b.message_id IS NULL AND b.remote_mid_hash IS NULL AND NOT b.retiring AND b.expires_at>now())")
                .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(msg.id).bind(id).bind(visitor).bind(&thread).fetch_one(&mut **tx).await?;
            if !same {
                return Err(conflict());
            }
        }
        return Ok(files);
    }
    let Some(id) = id else { return Ok(Vec::new()) };
    if msg.visibility != "visitor" || (msg.sender_kind == "visitor") != visitor.is_some() {
        return Err(conflict());
    }
    let row=sqlx::query("UPDATE facai.chat_attachments SET message_id=$5,thread_key=$6,expires_at=NULL
        WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND id=$4
        AND visitor_hash IS NOT DISTINCT FROM $7::text AND (thread_key=$6 OR (thread_key IS NULL AND $7 IS NOT NULL))
        AND message_id IS NULL AND remote_mid_hash IS NULL AND expires_at>now() AND NOT retiring AND content_sha IS NOT NULL RETURNING *")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(id).bind(msg.id).bind(&thread).bind(visitor)
        .fetch_optional(&mut **tx).await?.ok_or_else(conflict)?;
    Ok(vec![asset(&row)?.meta])
}

pub async fn native<'a>(
    db: impl sqlx::Executor<'a, Database = Postgres>,
    c: &ChannelConnection,
    messages: &[Uuid],
) -> Result<HashMap<Uuid, Vec<ChatAttachmentMeta>>, sqlx::Error> {
    let mut map: HashMap<Uuid, Vec<ChatAttachmentMeta>> = HashMap::new();
    if messages.is_empty() {
        return Ok(map);
    }
    for row in sqlx::query("SELECT a.* FROM facai.chat_attachments a JOIN facai.chat_messages m ON m.workspace_id=a.workspace_id AND m.id=a.message_id AND m.connection_id=a.connection_id
        WHERE a.workspace_id=$1 AND a.connection_id=$2 AND a.auth_generation=$3 AND a.message_id=ANY($4) AND m.visibility='visitor' AND NOT a.retiring")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(messages).fetch_all(db).await? {
        map.entry(row.try_get("message_id")?).or_default().push(asset(&row)?.meta);
    }
    Ok(map)
}

pub async fn for_send(
    pool: &PgPool,
    c: &ChannelConnection,
    thread: &str,
    id: Uuid,
    request: Uuid,
) -> Result<Asset, sqlx::Error> {
    let row=sqlx::query("SELECT * FROM facai.chat_attachments WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND id=$4 AND thread_key=$5
      AND visitor_hash IS NULL AND (remote_mid_hash IS NULL OR send_request=$6) AND content_sha IS NOT NULL AND NOT retiring
      AND (expires_at>now()+interval '1 minute' OR message_id IS NOT NULL)")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(id).bind(thread).bind(request).fetch_one(pool).await?;
    asset(&row)
}

pub async fn for_read(
    pool: &PgPool,
    c: &ChannelConnection,
    id: Uuid,
    visitor: Option<&str>,
) -> Result<Asset, sqlx::Error> {
    let row=sqlx::query("SELECT a.* FROM facai.chat_attachments a
      LEFT JOIN facai.chat_messages m ON m.workspace_id=a.workspace_id AND m.id=a.message_id AND m.connection_id=a.connection_id
      LEFT JOIN facai.chat_conversations t ON t.workspace_id=m.workspace_id AND t.connection_id=m.connection_id AND t.id=m.conversation_id
      WHERE a.workspace_id=$1 AND a.connection_id=$2 AND a.auth_generation=$3 AND a.id=$4 AND NOT a.retiring
      AND (a.expires_at IS NULL OR a.expires_at>now())
      AND (a.remote_mid_hash IS NULL OR NOT EXISTS (
        SELECT 1 FROM facai.chat_message_state s WHERE s.workspace_id=a.workspace_id AND s.connection_id=a.connection_id
        AND s.auth_generation=a.auth_generation AND s.thread_hash=sha256(convert_to(a.thread_key,'UTF8'))
        AND s.message_hash=a.remote_mid_hash AND s.deleted))
      AND ((m.visibility='visitor' AND m.sender_kind IN ('staff','visitor') AND ($5::text IS NULL OR t.visitor_token_hash=$5))
        OR ($5 IS NULL AND a.visitor_hash IS NULL AND a.message_id IS NULL))")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(id).bind(visitor).fetch_one(pool).await?;
    asset(&row)
}

pub async fn remote(
    pool: &PgPool,
    c: &ChannelConnection,
    thread: &str,
    mids: &[Vec<u8>],
) -> Result<HashMap<Vec<u8>, Vec<(i32, ChatAttachmentMeta)>>, sqlx::Error> {
    let mut map: HashMap<Vec<u8>, Vec<(i32, ChatAttachmentMeta)>> = HashMap::new();
    if mids.is_empty() {
        return Ok(map);
    }
    let rows=sqlx::query("SELECT * FROM facai.chat_attachments WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3
        AND thread_key=$4 AND remote_mid_hash=ANY($5::bytea[]) AND NOT retiring AND expires_at>now() ORDER BY part")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(thread).bind(mids).fetch_all(pool).await?;
    for row in rows {
        map.entry(row.try_get("remote_mid_hash")?)
            .or_default()
            .push((row.try_get("part")?, asset(&row)?.meta));
    }
    Ok(map)
}

pub struct RemotePart<'a> {
    pub cloud_event_at: Option<chrono::DateTime<chrono::Utc>>,
    pub thread: &'a str,
    pub mid: &'a [u8],
    pub part: i32,
    pub key: &'a str,
    pub id: Uuid,
    pub sealed: Option<&'a str>,
    pub meta: &'a ChatAttachmentMeta,
}
pub async fn remember<'a>(
    pool: impl sqlx::Executor<'a, Database = Postgres>,
    scope: (Uuid, Uuid, Uuid),
    p: RemotePart<'_>,
) -> Result<Asset, sqlx::Error> {
    let row=sqlx::query("INSERT INTO facai.chat_attachments AS a(workspace_id,connection_id,auth_generation,id,thread_key,remote_mid_hash,part,object_key,filename,media_type,sealed_source,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
            CASE WHEN $12::timestamptz IS NULL THEN now()+interval '1 hour'
                 ELSE least($12,now()) + interval '7 days' END)
        ON CONFLICT(workspace_id,connection_id,auth_generation,thread_key,remote_mid_hash,part) WHERE remote_mid_hash IS NOT NULL
        DO UPDATE SET sealed_source=CASE WHEN a.content_sha IS NULL THEN COALESCE(EXCLUDED.sealed_source,a.sealed_source) END,
        expires_at=CASE WHEN a.content_sha IS NULL THEN EXCLUDED.expires_at ELSE a.expires_at END
        WHERE NOT a.retiring RETURNING *")
        .bind(scope.0).bind(scope.1).bind(scope.2).bind(p.id).bind(p.thread).bind(p.mid).bind(p.part)
        .bind(p.key).bind(&p.meta.filename).bind(&p.meta.media_type).bind(p.sealed).bind(p.cloud_event_at)
        .fetch_one(pool).await?;
    asset(&row)
}
