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
    lease: Option<Uuid>,
) -> Result<(), sqlx::Error> {
    let result=sqlx::query("WITH binding AS (SELECT media_scope FROM facai.chat_connections
        WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 FOR SHARE)
      UPDATE facai.chat_attachments SET content_sha=$5,media_type=$6,byte_size=$7,width=$8,height=$9,filename=$10,sealed_source=NULL,
      archive_scope=CASE WHEN remote_mid_hash IS NOT NULL THEN binding.media_scope END,
      fetch_lease=NULL,expires_at=CASE WHEN remote_mid_hash IS NOT NULL THEN 'infinity' ELSE expires_at END
      FROM binding
      WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND id=$4 AND NOT retiring AND expires_at>now()
        AND fetch_lease IS NOT DISTINCT FROM $11 AND object_key<>'' AND content_sha IS NULL")
        .bind(c.workspace_id).bind(c.connection_id).bind(c.auth_generation).bind(id).bind(sha).bind(&meta.media_type)
        .bind(meta.byte_size.map(|v|v as i64)).bind(meta.width.map(|v|v as i32)).bind(meta.height.map(|v|v as i32)).bind(&meta.filename)
        .bind(lease).execute(pool).await?;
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
      JOIN facai.chat_connections c USING(workspace_id,connection_id)
      LEFT JOIN facai.chat_messages m ON m.workspace_id=a.workspace_id AND m.id=a.message_id AND m.connection_id=a.connection_id
      LEFT JOIN facai.chat_conversations t ON t.workspace_id=m.workspace_id AND t.connection_id=m.connection_id AND t.id=m.conversation_id
      WHERE a.workspace_id=$1 AND a.connection_id=$2 AND c.auth_generation=$3 AND a.id=$4 AND NOT a.retiring
      AND (a.archive_scope=c.media_scope OR (a.archive_scope IS NULL AND a.auth_generation=$3))
      AND (a.expires_at IS NULL OR a.expires_at>now())
      AND (a.remote_mid_hash IS NULL OR NOT EXISTS (
        SELECT 1 FROM facai.chat_message_state s WHERE s.workspace_id=a.workspace_id AND s.connection_id=a.connection_id
        AND (s.auth_generation=$3 OR s.deleted_media_scope=c.media_scope) AND s.thread_hash=sha256(convert_to(a.thread_key,'UTF8'))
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
    let rows=sqlx::query("SELECT a.* FROM facai.chat_attachments a JOIN facai.chat_connections c USING(workspace_id,connection_id)
        WHERE a.workspace_id=$1 AND a.connection_id=$2 AND c.auth_generation=$3
        AND (a.archive_scope=c.media_scope OR (a.archive_scope IS NULL AND a.auth_generation=$3))
        AND a.thread_key=$4 AND a.remote_mid_hash=ANY($5::bytea[]) AND NOT a.retiring AND a.expires_at>now()
        AND NOT EXISTS (SELECT 1 FROM facai.chat_message_state s WHERE s.workspace_id=$1 AND s.connection_id=$2
          AND (s.auth_generation=$3 OR s.deleted_media_scope=c.media_scope)
          AND s.thread_hash=sha256(convert_to($4,'UTF8')) AND s.message_hash=a.remote_mid_hash AND s.deleted)
        ORDER BY a.part")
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
        SELECT $1,$2,$3,$4,$5,$6,$7,'',$8,$9,$10,
            CASE WHEN $11::timestamptz IS NULL THEN now()+interval '1 hour'
                 ELSE least($11,now()) + interval '7 days' END
          FROM facai.chat_connections c
          WHERE c.workspace_id=$1 AND c.connection_id=$2 AND c.auth_generation=$3
          AND NOT EXISTS (SELECT 1 FROM facai.chat_attachments f
            WHERE f.workspace_id=$1 AND f.connection_id=$2 AND f.archive_scope=c.media_scope AND f.auth_generation<>$3
              AND f.thread_key=$5 AND f.remote_mid_hash=$6 AND f.part=$7 AND NOT f.retiring)
          AND NOT EXISTS (SELECT 1 FROM facai.chat_message_state s
            WHERE s.workspace_id=$1 AND s.connection_id=$2 AND (s.auth_generation=$3 OR s.deleted_media_scope=c.media_scope)
              AND s.thread_hash=sha256(convert_to($5,'UTF8')) AND s.message_hash=$6 AND s.deleted)
          AND NOT EXISTS (SELECT 1 FROM facai.chat_instagram_history h
            WHERE c.provider='meta' AND c.channel='instagram'
              AND h.workspace_id=$1 AND h.connection_id=$2 AND h.account_hash=sha256(convert_to(c.provider_account_id,'UTF8'))
              AND h.thread_hash=sha256(convert_to($5,'UTF8')) AND h.message_hash=$6 AND h.deleted)
          FOR SHARE OF c
        ON CONFLICT(workspace_id,connection_id,auth_generation,thread_key,remote_mid_hash,part)
          WHERE remote_mid_hash IS NOT NULL
        DO UPDATE SET sealed_source=CASE WHEN a.content_sha IS NULL THEN COALESCE(EXCLUDED.sealed_source,a.sealed_source) END,
        expires_at=CASE WHEN a.content_sha IS NULL THEN EXCLUDED.expires_at ELSE a.expires_at END,
        next_fetch_at=CASE WHEN a.fetch_lease IS NULL AND a.expires_at<=now() THEN now() ELSE a.next_fetch_at END
        WHERE NOT a.retiring RETURNING *")
        .bind(scope.0).bind(scope.1).bind(scope.2).bind(p.id).bind(p.thread).bind(p.mid).bind(p.part)
        .bind(&p.meta.filename).bind(&p.meta.media_type).bind(p.sealed).bind(p.cloud_event_at)
        .fetch_one(pool).await?;
    asset(&row)
}

/// Foreground reads may bypass retry backoff but never a live writer.
/// An interrupted PUT can safely be repeated against the same private key.
pub struct Fetch {
    pub workspace_id: Uuid,
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub id: Uuid,
    pub lease: Uuid,
}

pub async fn claim(
    pool: &PgPool,
    requested: Option<(&ChannelConnection, Uuid)>,
) -> Result<Option<Fetch>, sqlx::Error> {
    let row=sqlx::query("WITH candidate AS (
        SELECT a.workspace_id,a.id FROM facai.chat_attachments a
        JOIN facai.chat_connections c USING(workspace_id,connection_id,auth_generation)
        WHERE a.sealed_source IS NOT NULL AND a.content_sha IS NULL AND NOT a.retiring
          AND (a.object_key='' OR a.object_key LIKE 'chat/'||c.channel||'/%')
          AND a.remote_mid_hash IS NOT NULL AND a.expires_at>now()
          AND c.enabled AND c.authorization_state='authorized'
          AND (c.connection_state='connected' OR
            (c.provider='meta' AND c.channel='instagram' AND c.connection_state='pending_verification'))
          AND (a.next_fetch_at<=now() OR ($1::uuid IS NOT NULL AND a.fetch_lease IS NULL))
          AND ($1 IS NULL OR (a.workspace_id=$1 AND a.connection_id=$2 AND a.auth_generation=$3 AND a.id=$4))
        ORDER BY a.next_fetch_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED)
      UPDATE facai.chat_attachments a SET fetch_lease=gen_random_uuid(),next_fetch_at=now()+interval '2 minutes'
      FROM candidate f WHERE a.workspace_id=f.workspace_id AND a.id=f.id
      RETURNING a.workspace_id,a.connection_id,a.auth_generation,a.id,a.fetch_lease AS lease")
        .bind(requested.map(|(c,_)|c.workspace_id)).bind(requested.map(|(c,_)|c.connection_id))
        .bind(requested.map(|(c,_)|c.auth_generation)).bind(requested.map(|(_,id)|id))
        .fetch_optional(pool).await?;
    row.map(|r| {
        Ok(Fetch {
            workspace_id: r.try_get("workspace_id")?,
            connection_id: r.try_get("connection_id")?,
            auth_generation: r.try_get("auth_generation")?,
            id: r.try_get("id")?,
            lease: r.try_get("lease")?,
        })
    })
    .transpose()
}

/// Only the inspected bytes determine the final folder and extension. Save
/// the key before PUT so a crash never hides an object from cleanup.
pub async fn reserve_key(pool: &PgPool, item: &Fetch, key: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE facai.chat_attachments SET object_key=$6
        WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND id=$4
        AND fetch_lease=$5 AND next_fetch_at>now()+interval '35 seconds'
        AND NOT retiring AND expires_at>now() AND content_sha IS NULL
        AND (object_key='' OR object_key=$6) RETURNING id",
    )
    .bind(item.workspace_id)
    .bind(item.connection_id)
    .bind(item.auth_generation)
    .bind(item.id)
    .bind(item.lease)
    .bind(key)
    .fetch_one(pool)
    .await?;
    Ok(())
}

pub async fn retry(pool: &PgPool, item: &Fetch) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE facai.chat_attachments SET fetch_lease=NULL,
        next_fetch_at=now()+CASE fetch_failures WHEN 0 THEN interval '20 seconds'
          WHEN 1 THEN interval '2 minutes' WHEN 2 THEN interval '10 minutes'
          ELSE interval '20 minutes' END,
        fetch_failures=least(fetch_failures+1,4)
        WHERE workspace_id=$1 AND id=$2 AND fetch_lease=$3",
    )
    .bind(item.workspace_id)
    .bind(item.id)
    .bind(item.lease)
    .execute(pool)
    .await?;
    Ok(())
}
