//! An optional second-level cache for provider-approved participant photos.
//! The adapter resolves the participant and validates the source before use.
use super::{
    AppState, Bytes, ChannelConnection, Error, MediaStore, Scope, pool, scope, sha256_hex,
    storage_error, store,
};
use getrich_core::chat::provider::ChatAvatarCache;
use getrich_integrations::contact_avatar::{AVATAR_MAX_BYTES, is_normalized_avatar};
use reqwest::Method;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::time::Duration;
use tokio::{sync::Semaphore, time::timeout};
use uuid::Uuid;

// A stalled cache must not monopolize attachment transfers or delay profiles
// until the normal storage request timeout.
static SLOTS: Semaphore = Semaphore::const_new(4);
const BUDGET: Duration = Duration::from_millis(1500);

struct Avatars<'a> {
    storage: &'a MediaStore,
    db: &'a PgPool,
    scope: Scope,
    channel: &'static str,
    configuration: Uuid,
    revision: Option<Uuid>,
}

impl MediaStore {
    pub fn avatar_cache<'a>(
        &'a self,
        db: &'a PgPool,
        connection: &ChannelConnection,
        revision: Option<Uuid>,
    ) -> impl ChatAvatarCache + 'a {
        Avatars {
            storage: self,
            db,
            scope: scope(connection),
            channel: connection.channel.as_str(),
            configuration: connection.configuration_revision,
            revision,
        }
    }
}

fn key(channel: &str, id: Uuid) -> String {
    format!("chat/{channel}/avatars/{}.webp", id.simple())
}

impl Avatars<'_> {
    fn subject(&self, peer: &str, path: &str) -> Vec<u8> {
        Sha256::digest(format!(
            "{}:{:?}:{}:{peer}{path}",
            self.configuration,
            self.revision,
            peer.len()
        ))
        .to_vec()
    }

    async fn read(&self, subject: Vec<u8>) -> Option<Vec<u8>> {
        let (ws, conn, generation) = self.scope;
        let (id, sha) = sqlx::query_as::<_, (Uuid, String)>(
            "SELECT a.id,a.content_sha FROM facai.chat_avatars a
             JOIN facai.chat_connections c USING(workspace_id,connection_id,auth_generation)
             WHERE a.workspace_id=$1 AND a.connection_id=$2 AND a.auth_generation=$3
               AND a.subject_hash=$4 AND c.configuration_revision=$5
               AND NOT a.retiring AND a.content_sha IS NOT NULL AND a.expires_at>now()",
        )
        .bind(ws)
        .bind(conn)
        .bind(generation)
        .bind(subject)
        .bind(self.configuration)
        .fetch_optional(self.db)
        .await
        .ok()??;
        match self.read_bytes(id, &sha).await {
            Ok(bytes) => return Some(bytes),
            // Free only the failed generation of the photo. Network and
            // storage failures leave the original pointer intact for retry.
            Err(Error::InvalidTarget) => {
                sqlx::query(
                    "UPDATE facai.chat_avatars SET retiring=true WHERE workspace_id=$1 AND id=$2",
                )
                .bind(ws)
                .bind(id)
                .execute(self.db)
                .await
                .ok()?;
            }
            Err(_) => {}
        }
        None
    }

    async fn read_bytes(&self, id: Uuid, sha: &str) -> Result<Vec<u8>, Error> {
        let mut response = self
            .storage
            .object(
                Method::GET,
                &key(self.channel, id),
                Bytes::new(),
                None,
                None,
            )
            .await?;
        if response
            .content_length()
            .is_some_and(|n| n > AVATAR_MAX_BYTES as u64)
        {
            return Err(Error::InvalidTarget);
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(super::unavailable)? {
            if data.len().saturating_add(chunk.len()) > AVATAR_MAX_BYTES {
                return Err(Error::InvalidTarget);
            }
            data.extend_from_slice(&chunk);
        }
        if sha256_hex(&data) == sha && is_normalized_avatar(&data) {
            Ok(data)
        } else {
            Err(Error::InvalidTarget)
        }
    }

    async fn write(&self, subject: Vec<u8>, bytes: &[u8]) -> Result<(), Error> {
        let (ws, conn, generation) = self.scope;
        let id = Uuid::new_v4();
        // The unique active-subject index also covers expired reservations.
        // Retire them now so a refresh does not have to wait for the sweeper.
        let mut tx = self.db.begin().await.map_err(storage_error)?;
        sqlx::query(
            "UPDATE facai.chat_avatars SET retiring=true WHERE workspace_id=$1 AND connection_id=$2
            AND auth_generation=$3 AND subject_hash=$4 AND NOT retiring AND expires_at<=now()",
        )
        .bind(ws)
        .bind(conn)
        .bind(generation)
        .bind(&subject)
        .execute(&mut *tx)
        .await
        .map_err(storage_error)?;
        // Stage a short-lived pointer before PUT. Concurrent misses share one
        // reservation, and a cancelled transfer remains visible to cleanup.
        let stage = sqlx::query(
            "INSERT INTO facai.chat_avatars(workspace_id,connection_id,auth_generation,id,subject_hash,expires_at,object_key)
             SELECT $1,$2,$3,$4,$5,now()+interval '2 minutes',$7 FROM facai.chat_connections
             WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND configuration_revision=$6
             ON CONFLICT DO NOTHING")
            .bind(ws).bind(conn).bind(generation).bind(id).bind(subject).bind(self.configuration).bind(key(self.channel,id))
            .execute(&mut *tx).await.map_err(storage_error)?;
        tx.commit().await.map_err(storage_error)?;
        if stage.rows_affected() == 0 {
            return Ok(());
        }
        self.storage
            .object(
                Method::PUT,
                &key(self.channel, id),
                Bytes::copy_from_slice(bytes),
                Some("image/webp"),
                None,
            )
            .await?;
        sqlx::query(
            "UPDATE facai.chat_avatars a SET content_sha=$3,expires_at=now()+interval '24 hours'
             FROM facai.chat_connections c
             WHERE a.workspace_id=$1 AND a.id=$2 AND NOT a.retiring AND a.expires_at>now()
               AND (a.workspace_id,a.connection_id,a.auth_generation)=(c.workspace_id,c.connection_id,c.auth_generation)
               AND c.configuration_revision=$4")
            .bind(ws).bind(id).bind(sha256_hex(bytes)).bind(self.configuration)
            .execute(self.db).await.map_err(storage_error)?;
        Ok(())
    }
}

#[async_trait::async_trait]
impl ChatAvatarCache for Avatars<'_> {
    async fn get(&self, peer: &str, photo_path: &str) -> Option<Vec<u8>> {
        let _slot = SLOTS.try_acquire().ok()?;
        timeout(BUDGET, self.read(self.subject(peer, photo_path)))
            .await
            .ok()?
    }

    async fn put(&self, peer: &str, photo_path: &str, webp: &[u8]) {
        let Ok(_slot) = SLOTS.try_acquire() else {
            return;
        };
        if is_normalized_avatar(webp)
            && !matches!(
                timeout(BUDGET, self.write(self.subject(peer, photo_path), webp)).await,
                Ok(Ok(()))
            )
        {
            tracing::warn!("Chat avatar cache write deferred");
        }
    }
}

pub(super) async fn cleanup(state: &AppState) -> Result<(), Error> {
    let db = pool(state)?;
    let storage = store(state)?;
    let rows = sqlx::query_as::<_, (Uuid, Uuid, String)>(
        "UPDATE facai.chat_avatars SET retiring=true WHERE (workspace_id,id) IN (
            SELECT a.workspace_id,a.id FROM facai.chat_avatars a
            JOIN facai.chat_connections c USING(workspace_id,connection_id)
            WHERE a.retiring OR a.expires_at<=now()
               OR (a.content_sha IS NOT NULL AND a.auth_generation<>c.auth_generation)
            ORDER BY a.expires_at LIMIT 50 FOR UPDATE OF a SKIP LOCKED)
         RETURNING workspace_id,id,object_key",
    )
    .fetch_all(db)
    .await
    .map_err(storage_error)?;
    for (ws, id, object_key) in rows {
        if storage
            .object(Method::DELETE, &object_key, Bytes::new(), None, None)
            .await
            .is_err()
        {
            tracing::warn!("Chat avatar delete deferred");
            continue;
        }
        sqlx::query("DELETE FROM facai.chat_avatars WHERE workspace_id=$1 AND id=$2 AND retiring")
            .bind(ws)
            .bind(id)
            .execute(db)
            .await
            .map_err(storage_error)?;
    }
    Ok(())
}
