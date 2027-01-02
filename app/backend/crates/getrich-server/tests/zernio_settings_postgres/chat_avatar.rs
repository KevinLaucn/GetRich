use getrich_core::chat::provider::ChatAvatarCache;
use getrich_db::chat::ChatConnectionStore;
use getrich_integrations::contact_avatar::AVATAR_MAX_BYTES;
use getrich_server::{chat::media, state::AppState};
use sqlx::PgPool;
use std::collections::HashMap;
use tokio::sync::Mutex;
use uuid::Uuid;

pub(super) async fn verify(
    state: &AppState,
    pool: &PgPool,
    stored: &Mutex<HashMap<String, bytes::Bytes>>,
) {
    let storage = media::store(state).unwrap();
    let (ws, conn) = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT workspace_id,connection_id FROM facai.chat_connections
         WHERE channel='instagram' AND provider='meta' AND provider_account_id='300'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let connection = ChatConnectionStore::new(pool.clone())
        .get_by_id(ws, conn)
        .await
        .unwrap()
        .unwrap();
    let revision = Some(Uuid::new_v4());
    let cache = storage.avatar_cache(pool, &connection, revision);
    let mut photo = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(96, 96)
        .write_to(&mut photo, image::ImageFormat::WebP)
        .unwrap();
    let bytes = photo.into_inner();
    let (peer, path) = ("400", "/example.webp");
    cache.put(peer, path, b"not a webp").await;
    assert!(cache.get(peer, path).await.is_none());
    tokio::join!(cache.put(peer, path, &bytes), cache.put(peer, path, &bytes));
    let restored = storage.avatar_cache(pool, &connection, revision);
    assert_eq!(restored.get(peer, path).await, Some(bytes.clone()));
    assert!(restored.get("401", path).await.is_none());
    assert!(restored.get(peer, "/changed.webp").await.is_none());
    assert!(
        storage
            .avatar_cache(pool, &connection, None)
            .get(peer, path)
            .await
            .is_none()
    );
    let mut other = connection.clone();
    other.auth_generation = Uuid::new_v4();
    assert!(
        storage
            .avatar_cache(pool, &other, revision)
            .get(peer, path)
            .await
            .is_none()
    );
    let changed = sqlx::query(
        "UPDATE facai.chat_avatars SET content_sha=repeat('0',64) WHERE workspace_id=$1 AND connection_id=$2")
        .bind(ws).bind(conn).execute(pool).await.unwrap();
    assert_eq!(changed.rows_affected(), 1);
    assert!(cache.get(peer, path).await.is_none());
    cache.put(peer, path, &bytes).await;
    assert_eq!(cache.get(peer, path).await, Some(bytes.clone()));
    let active_key = || async {
        sqlx::query_scalar::<_, String>(
            "SELECT object_key FROM facai.chat_avatars WHERE workspace_id=$1 AND connection_id=$2 AND NOT retiring")
            .bind(ws).bind(conn).fetch_one(pool).await.unwrap()
    };
    // A missing or oversized object must not suppress cache fills for 24 hours.
    for object in [
        None,
        Some(bytes::Bytes::from(vec![0; AVATAR_MAX_BYTES + 1])),
    ] {
        let key = active_key().await;
        assert!(key.starts_with("chat/instagram/avatars/"));
        assert!(stored.lock().await.remove(&key).is_some());
        if let Some(data) = object {
            stored.lock().await.insert(key.clone(), data);
        }
        assert!(cache.get(peer, path).await.is_none());
        cache.put(peer, path, &bytes).await;
        assert_ne!(active_key().await, key);
        assert_eq!(cache.get(peer, path).await, Some(bytes.clone()));
    }
    // Expiry must allow a fresh writer immediately, before the next sweeper.
    let expired = active_key().await;
    sqlx::query("UPDATE facai.chat_avatars SET expires_at=now() WHERE object_key=$1")
        .bind(&expired)
        .execute(pool)
        .await
        .unwrap();
    assert!(cache.get(peer, path).await.is_none());
    cache.put(peer, path, &bytes).await;
    assert_ne!(active_key().await, expired);
    media::cleanup(state).await.unwrap();
    assert!(!stored.lock().await.contains_key(&expired));
    assert_eq!(cache.get(peer, path).await, Some(bytes.clone()));
    // Rotate credentials between staging an upload and the PUT completing.
    // Cleanup must retain the pointer for the eventual object.
    let upload = Uuid::new_v4();
    let upload_key = format!("chat/instagram/media/{}.png", upload.simple());
    sqlx::query(
        "INSERT INTO facai.chat_attachments(workspace_id,connection_id,auth_generation,id,thread_key,
            object_key,filename,media_type,expires_at)
         VALUES ($1,$2,$3,$4,'400',$5,'file.png','image/png',now()+interval '1 day')",
    )
    .bind(ws)
    .bind(conn)
    .bind(connection.auth_generation)
    .bind(upload)
    .bind(&upload_key)
    .execute(pool)
    .await
    .unwrap();
    // Simulate a real generation change in the fixture registry. Neither an
    // old handle nor the new connection may read the former photo.
    sqlx::query("UPDATE facai.chat_connections SET auth_generation=$3 WHERE workspace_id=$1 AND connection_id=$2")
        .bind(ws).bind(conn).bind(other.auth_generation).execute(pool).await.unwrap();
    assert!(cache.get(peer, path).await.is_none());
    let new_cache = storage.avatar_cache(pool, &other, revision);
    assert!(new_cache.get(peer, path).await.is_none());
    new_cache.put(peer, path, &bytes).await;
    media::cleanup(state).await.unwrap();
    assert_eq!(new_cache.get(peer, path).await, Some(bytes));
    stored.lock().await.insert(
        upload_key.clone(),
        bytes::Bytes::from_static(b"delayed PUT"),
    );
    assert_eq!(
        sqlx::query(
            "UPDATE facai.chat_attachments SET expires_at=now() WHERE workspace_id=$1 AND id=$2"
        )
        .bind(ws)
        .bind(upload)
        .execute(pool)
        .await
        .unwrap()
        .rows_affected(),
        1
    );
    media::cleanup(state).await.unwrap();
    assert!(!stored.lock().await.contains_key(&upload_key));
    assert!(
        !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM facai.chat_avatars
        WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3)"
        )
        .bind(ws)
        .bind(conn)
        .bind(connection.auth_generation)
        .fetch_one(pool)
        .await
        .unwrap()
    );
    sqlx::query("UPDATE facai.chat_connections SET auth_generation=$3 WHERE workspace_id=$1 AND connection_id=$2")
        .bind(ws).bind(conn).bind(connection.auth_generation).execute(pool).await.unwrap();
    sqlx::query(
        "UPDATE facai.chat_avatars SET expires_at=now() WHERE workspace_id=$1 AND connection_id=$2",
    )
    .bind(ws)
    .bind(conn)
    .execute(pool)
    .await
    .unwrap();
    media::cleanup(state).await.unwrap();
    assert!(!sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM facai.chat_avatars WHERE workspace_id=$1 AND connection_id=$2)")
        .bind(ws).bind(conn).fetch_one(pool).await.unwrap());
}
