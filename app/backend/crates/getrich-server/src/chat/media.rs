//! Only Chat Core can resolve media IDs to private storage. Provider URLs
//! are sealed with a connection-specific context, never returned to a client.
use super::{routing::resolve_connection_authority, service::ChatCoreService};
use crate::{
    r2_storage::{SharedR2Config, sha256_hex},
    state::AppState,
};
use bytes::Bytes;
use chrono::Utc;
use getrich_core::{
    chat::{
        ChannelConnection, ChatAttachmentMeta, ChatCoreError as Error, ChatMessage,
        ChatProviderKind as Provider, MediaUrl, SendAttachment, capabilities::CHAT_FILE_BYTES,
    },
    crypto::EncryptionContext,
};
use getrich_db::chat::media as db;
use getrich_integrations::chat_media::{allowed, inspect, kind, safe_name, trusted_url};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use uuid::Uuid;

pub struct MediaStore {
    storage: SharedR2Config,
    client: reqwest::Client,
    slots: Semaphore,
}
fn unavailable<T>(_: T) -> Error {
    Error::UpstreamUnavailable
}
fn storage_error(e: sqlx::Error) -> Error {
    if matches!(e, sqlx::Error::RowNotFound) {
        Error::InvalidTarget
    } else {
        unavailable(e)
    }
}

type Scope = (Uuid, Uuid, Uuid);
fn scope(c: &ChannelConnection) -> Scope {
    (c.workspace_id, c.connection_id, c.auth_generation)
}
fn object_key((workspace, connection, generation): Scope, id: Uuid, ext: &str) -> String {
    format!("chat/v1/{workspace}/{connection}/{generation}/{id}.{ext}")
}

impl MediaStore {
    pub fn new(storage: SharedR2Config) -> Self {
        Self {
            client: storage.build_http_client(),
            storage,
            slots: Semaphore::new(4),
        }
    }

    async fn object(
        &self,
        method: reqwest::Method,
        key: &str,
        data: Bytes,
        mime: Option<&str>,
    ) -> Result<reqwest::Response, Error> {
        if !key.starts_with("chat/v1/") {
            return Err(Error::InvalidTarget);
        }
        let headers = self.storage.sign_s3_v4_request(
            method.as_str(),
            Some(key),
            &[],
            &sha256_hex(&data),
            Utc::now(),
            &[],
        );
        let mut req = self
            .client
            .request(method.clone(), self.storage.object_url(key));
        for (name, value) in headers {
            req = req.header(name, value);
        }
        if let Some(mime) = mime {
            req = req.header("content-type", mime).body(data);
        }
        let res = req.send().await.map_err(unavailable)?;
        let status = res.status();
        if status.is_success()
            || (method == reqwest::Method::DELETE && status == reqwest::StatusCode::NOT_FOUND)
        {
            Ok(res)
        } else {
            Err(Error::UpstreamUnavailable)
        }
    }

    async fn put(
        &self,
        pool: &sqlx::PgPool,
        c: &ChannelConnection,
        key: &str,
        meta: &ChatAttachmentMeta,
        data: Bytes,
    ) -> Result<(), Error> {
        let id = Uuid::parse_str(&meta.id).map_err(unavailable)?;
        let sha = sha256_hex(&data);
        self.object(reqwest::Method::PUT, key, data, Some(&meta.media_type))
            .await?;
        db::ready(pool, c, id, meta, &sha)
            .await
            .map_err(storage_error)
    }

    pub fn acquire(&self) -> Result<tokio::sync::SemaphorePermit<'_>, Error> {
        self.slots.try_acquire().map_err(|_| Error::RateLimited)
    }
}

pub fn store(state: &AppState) -> Result<&MediaStore, Error> {
    state
        .integrations
        .as_ref()
        .and_then(|a| a.chat_media.as_ref())
        .ok_or(Error::CapabilityUnsupported("chat_media"))
}

fn pool(state: &AppState) -> Result<&sqlx::PgPool, Error> {
    Ok(state
        .integrations
        .as_ref()
        .ok_or(Error::UpstreamUnavailable)?
        .store
        .pool())
}

async fn metadata(
    c: &ChannelConnection,
    id: Uuid,
    name: &str,
    bytes: &Bytes,
    upload: bool,
) -> Result<(ChatAttachmentMeta, &'static str), Error> {
    let copy = bytes.clone();
    let info = tokio::task::spawn_blocking(move || inspect(&copy))
        .await
        .map_err(unavailable)?
        .ok_or(Error::CapabilityUnsupported("media_format"))?;
    if upload && !allowed(c.channel, &info, bytes.len()) {
        return Err(Error::CapabilityUnsupported("media_format"));
    }
    let name = safe_name(name);
    let (stem, ext) = name.rsplit_once('.').unwrap_or((&name, ""));
    let extension_matches = ext.eq_ignore_ascii_case(info.extension)
        || (info.extension == "jpg" && ext.eq_ignore_ascii_case("jpeg"))
        || (info.extension == "ogg" && ext.eq_ignore_ascii_case("opus"));
    if upload && !extension_matches {
        return Err(Error::CapabilityUnsupported("media_format"));
    }
    let stem = stem.trim_matches([' ', '.']);
    let filename = format!(
        "{}.{}",
        if stem.is_empty() { "附件" } else { stem },
        info.extension
    );
    Ok((
        ChatAttachmentMeta {
            id: id.to_string(),
            filename,
            media_type: info.mime.into(),
            byte_size: Some(bytes.len() as u64),
            width: info.width,
            height: info.height,
            url: None,
            thumbnail_url: None,
            source: None,
            external_only: false,
        },
        info.extension,
    ))
}

// Keep the same checked revision across body streaming, provider retrieval
// and the final read fence. A settings change cannot authorize an old request.
pub(crate) struct MediaAccess {
    connection: ChannelConnection,
    visitor: Option<String>,
    revision: Option<Uuid>,
    auth: getrich_core::chat::ProviderAuthContext,
}
impl MediaAccess {
    pub async fn staff(state: &AppState, id: Uuid, expected: (Uuid, Uuid)) -> Result<Self, Error> {
        let connection = ChatCoreService::new(state).get_connection(id).await?;
        let (auth, revision) = resolve_connection_authority(state, &connection).await?;
        ChatCoreService::validate_expected(&connection, revision, expected)?;
        Ok(Self {
            connection,
            auth,
            revision,
            visitor: None,
        })
    }
    pub async fn guest(
        state: &AppState,
        connection: ChannelConnection,
        hash: String,
    ) -> Result<Self, Error> {
        if connection.provider != Provider::NativeWebsite {
            return Err(Error::InvalidTarget);
        }
        let (auth, revision) = resolve_connection_authority(state, &connection).await?;
        Ok(Self {
            connection,
            auth,
            revision,
            visitor: Some(hash),
        })
    }
}

pub(crate) async fn upload(
    state: &AppState,
    access: &MediaAccess,
    thread: Option<&str>,
    filename: &str,
    data: Bytes,
) -> Result<ChatAttachmentMeta, Error> {
    let storage = store(state)?;
    let db = pool(state)?;
    let c = &access.connection;
    let visitor = access.visitor.as_deref();
    if !c.capabilities.text_reply
        || filename.is_empty()
        || filename.len() > 512
        || data.len() > CHAT_FILE_BYTES
    {
        return Err(Error::InvalidTarget);
    }
    if c.provider == Provider::NativeWebsite
        && let Some(thread) = thread
    {
        let id = Uuid::parse_str(thread).map_err(|_| Error::InvalidTarget)?;
        getrich_db::chat::ChatConversationStore::new(db.clone())
            .get_website_conversation_by_id(c.workspace_id, c.connection_id, id)
            .await
            .map_err(storage_error)?
            .ok_or(Error::InvalidTarget)?;
    }
    let id = Uuid::new_v4();
    let (meta, extension) = metadata(c, id, filename, &data, true).await?;
    let key = object_key(scope(c), id, extension);
    db::stage(db, c, thread, visitor, &key, &meta)
        .await
        .map_err(storage_error)?;
    storage.put(db, c, &key, &meta, data).await?;
    ChatCoreService::new(state)
        .read_fence(c, access.revision)
        .await?;
    Ok(meta)
}

pub async fn prepare(
    state: &AppState,
    c: &ChannelConnection,
    thread: &str,
    id: Uuid,
    request: Uuid,
    text: &str,
) -> Result<(SendAttachment, String), Error> {
    let storage = store(state)?;
    if !text.is_empty() && c.provider != Provider::NativeWebsite {
        return Err(Error::CapabilityUnsupported("media_combination"));
    }
    let asset = db::for_send(pool(state)?, c, thread, id, request)
        .await
        .map_err(storage_error)?;
    let kind = kind(&asset.meta.media_type);
    if c.channel == getrich_core::chat::ChatChannel::Instagram && kind == "file" {
        return Err(Error::CapabilityUnsupported("media_format"));
    }
    let source = (c.provider != Provider::NativeWebsite)
        .then(|| MediaUrl(storage.storage.presign_chat_get(&asset.key, Utc::now())));
    Ok((
        SendAttachment { id, kind, source },
        asset.sha.ok_or(Error::InvalidTarget)?,
    ))
}

/// Existing text fingerprints remain byte-compatible. Media fingerprints use
/// content, so a new upload on another device cannot bypass an unresolved send.
pub fn fingerprint(text: &str, sha: Option<&str>) -> Result<String, Error> {
    match sha {
        None => Ok(sha256_hex(text.as_bytes())),
        Some(d) if d.len() == 64 && d.bytes().all(|c| c.is_ascii_hexdigit()) => Ok(sha256_hex(
            format!("attachment\0{}\0{text}", d.to_ascii_lowercase()).as_bytes(),
        )),
        _ => Err(Error::Conflict("invalid_request")),
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Origin {
    url: Option<String>,
    thread: String,
    mid: String,
    index: usize,
}

/// A verified webhook may be the only source of an attachment URL. Save
/// only a sealed pointer alongside its winning receipt. No network I/O in tx.
pub async fn remember_inbound(
    state: &AppState,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    scope: Scope,
    event: &getrich_core::chat::NormalizedWebhookEvent,
) -> Result<(), Error> {
    let (Some(thread), Some(mid), Some(crypto)) = (
        event.external_thread_key.as_deref(),
        event.external_message_id.as_deref(),
        state.crypto.as_ref(),
    ) else {
        return Ok(());
    };
    if store(state).is_err() || thread.len() > 512 || thread.contains('\0') {
        return Ok(());
    }
    // Unlike a refreshable media URL, a Cloud media ID is only supplied by
    // the webhook. A late delivery must not start a fresh seven-day period.
    let cloud_event_at = if event.provider == Provider::Meta
        && event.channel == Some(getrich_core::chat::ChatChannel::Whatsapp)
    {
        event
            .event_ms
            .and_then(chrono::DateTime::from_timestamp_millis)
    } else {
        None
    };
    let context = EncryptionContext {
        purpose: "chat-media",
        workspace_id: &scope.0.to_string(),
        record_id: &format!("{}:{}", scope.1, scope.2),
    };
    let hash = Sha256::digest(mid.as_bytes());
    for (index, meta) in event.attachments.iter().take(10).enumerate() {
        let Some(url) = meta.source.as_ref() else {
            continue;
        };
        let id = Uuid::new_v4();
        let origin = Origin {
            url: Some(url.0.clone()),
            thread: thread.to_owned(),
            mid: mid.to_owned(),
            index,
        };
        let sealed = crypto
            .encrypt(
                &serde_json::to_string(&origin).map_err(unavailable)?,
                &context,
            )
            .map_err(unavailable)?;
        let key = object_key(scope, id, "media");
        db::remember(
            &mut **tx,
            scope,
            db::RemotePart {
                cloud_event_at,
                thread,
                mid: &hash,
                id,
                part: index as i32,
                meta,
                key: &key,
                sealed: Some(&sealed),
            },
        )
        .await
        .map_err(storage_error)?;
    }
    Ok(())
}

pub async fn history(
    state: &AppState,
    c: &ChannelConnection,
    thread: &str,
    items: &mut [ChatMessage],
) -> Result<(), Error> {
    let db = pool(state)?;
    if c.provider == Provider::NativeWebsite {
        let ids: Vec<_> = items.iter().filter_map(|m| m.message_id).collect();
        let mut files = db::native(db, c, &ids).await.map_err(storage_error)?;
        for msg in items {
            if let Some(id) = msg.message_id {
                msg.attachments = files.remove(&id).unwrap_or_default();
            }
        }
        return Ok(());
    }
    let Some(crypto) = state.crypto.as_ref().filter(|_| store(state).is_ok()) else {
        for msg in items {
            for file in &mut msg.attachments {
                file.source = None;
            }
        }
        return Ok(());
    };
    let workspace = c.workspace_id.to_string();
    let context_id = format!("{}:{}", c.connection_id, c.auth_generation);
    let context = EncryptionContext {
        purpose: "chat-media",
        workspace_id: &workspace,
        record_id: &context_id,
    };
    let mids: Vec<Vec<u8>> = items
        .iter()
        .filter(|m| {
            !m.deleted
                && matches!(
                    m.direction,
                    getrich_core::chat::MessageDirection::Inbound
                        | getrich_core::chat::MessageDirection::Outbound
                )
        })
        .map(|m| Sha256::digest(m.external_message_id.as_bytes()).to_vec())
        .collect();
    let mut ready = db::remote(db, c, thread, &mids)
        .await
        .map_err(storage_error)?;
    for msg in items {
        if msg.deleted {
            msg.attachments.clear();
            continue;
        }
        let mid = Sha256::digest(msg.external_message_id.as_bytes()).to_vec();
        let cached = ready.remove(&mid).unwrap_or_default();
        if msg.attachments.is_empty() {
            msg.attachments = cached.into_iter().map(|(_, m)| m).collect();
            continue;
        }
        for (index, meta) in msg.attachments.iter_mut().enumerate() {
            if meta.external_only {
                continue;
            }
            if let Some((_, stored)) = cached.iter().find(|(part, _)| *part == index as i32)
                && (stored.byte_size.is_some() || meta.source.is_none())
            {
                *meta = stored.clone();
                continue;
            }
            if meta.source.is_none()
                && !(c.provider == Provider::Zernio
                    && matches!(
                        c.channel,
                        getrich_core::chat::ChatChannel::Instagram
                            | getrich_core::chat::ChatChannel::Facebook
                    ))
            {
                continue;
            }
            let id = Uuid::new_v4();
            let origin = Origin {
                url: meta.source.take().map(|u| u.0),
                thread: thread.to_owned(),
                mid: msg.external_message_id.clone(),
                index,
            };
            let Some(sealed) = serde_json::to_string(&origin)
                .ok()
                .and_then(|plain| crypto.encrypt(&plain, &context).ok())
            else {
                tracing::warn!("Chat media source encryption unavailable");
                continue;
            };
            let key = object_key(scope(c), id, "media");
            let part = db::RemotePart {
                cloud_event_at: None,
                thread,
                mid: &mid,
                part: index as i32,
                key: &key,
                id,
                sealed: Some(&sealed),
                meta,
            };
            match db::remember(db, scope(c), part).await {
                Ok(stored) => *meta = stored.meta,
                Err(_) => tracing::warn!("Chat media reference could not be registered"),
            }
        }
    }
    Ok(())
}

async fn bounded(mut response: reqwest::Response) -> Result<Bytes, Error> {
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|v| v > CHAT_FILE_BYTES as u64)
    {
        return Err(Error::UpstreamUnavailable);
    }
    let mut data = bytes::BytesMut::new();
    while let Some(chunk) = response.chunk().await.map_err(unavailable)? {
        if data.len() + chunk.len() > CHAT_FILE_BYTES {
            return Err(Error::UpstreamUnavailable);
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data.freeze())
}

async fn pull(c: &ChannelConnection, raw: &str) -> Result<Bytes, Error> {
    let url = trusted_url(c.provider, raw).ok_or(Error::InvalidTarget)?;
    let (_, client) = getrich_integrations::outbound::resolve_pinned_https_client(
        &url.origin().ascii_serialization(),
        Duration::from_secs(12),
    )
    .await
    .map_err(unavailable)?;
    bounded(client.get(url).send().await.map_err(unavailable)?).await
}

async fn from_origin(
    state: &AppState,
    c: &ChannelConnection,
    secret: &str,
    access_token: &str,
) -> Result<Bytes, Error> {
    let ctx = EncryptionContext {
        purpose: "chat-media",
        workspace_id: &c.workspace_id.to_string(),
        record_id: &format!("{}:{}", c.connection_id, c.auth_generation),
    };
    let plain = state
        .crypto
        .as_ref()
        .ok_or(Error::InvalidTarget)?
        .decrypt(secret, &ctx)
        .map_err(unavailable)?;
    let origin: Origin = serde_json::from_str(&plain).map_err(unavailable)?;
    if super::whatsapp::is_cloud(c) {
        let id = origin
            .url
            .as_deref()
            .filter(|v| getrich_integrations::whatsapp::valid_id(v))
            .ok_or(Error::InvalidTarget)?;
        let bytes = getrich_integrations::whatsapp::download_media(
            &super::routing::meta_http_client()?,
            access_token,
            &c.provider_account_id,
            id,
        )
        .await?;
        return Ok(bytes.into());
    }
    if let Some(url) = origin.url
        && let Ok(data) = pull(c, &url).await
    {
        return Ok(data);
    }
    if c.provider == Provider::Zernio
        && matches!(
            c.channel,
            getrich_core::chat::ChatChannel::Facebook | getrich_core::chat::ChatChannel::Instagram
        )
    {
        let admin = state.integrations.as_ref().ok_or(Error::InvalidTarget)?;
        let client = getrich_integrations::zernio::ZernioClient::new(
            access_token,
            admin.zernio_origin_override.as_deref(),
        )
        .map_err(unavailable)?;
        if let Some(url) = client
            .refresh_media(
                &c.provider_account_id,
                &origin.thread,
                &origin.mid,
                origin.index,
            )
            .await
        {
            return pull(c, &url).await;
        }
    }
    Err(Error::UpstreamUnavailable)
}

pub(crate) async fn download(
    state: &AppState,
    access: &MediaAccess,
    id: Uuid,
) -> Result<(String, Bytes), Error> {
    let storage = store(state)?;
    let _permit = storage.acquire()?;
    let db = pool(state)?;
    let c = &access.connection;
    let visitor = access.visitor.as_deref();
    let mut file = db::for_read(db, c, id, visitor)
        .await
        .map_err(storage_error)?;
    let data = if let Some(sha) = file.sha {
        let bytes = bounded(
            storage
                .object(reqwest::Method::GET, &file.key, Bytes::new(), None)
                .await?,
        )
        .await?;
        if sha256_hex(&bytes) != sha {
            return Err(Error::UpstreamUnavailable);
        }
        bytes
    } else {
        let source = file.sealed.ok_or(Error::InvalidTarget)?;
        let bytes = match tokio::time::timeout(
            Duration::from_secs(18),
            from_origin(state, c, &source, &access.auth.access_token),
        )
        .await
        .map_err(unavailable)?
        {
            Ok(data) => data,
            Err(error) => {
                if super::whatsapp::is_cloud(c) {
                    super::meta_lifecycle::record_meta_request_error(
                        state,
                        c,
                        access.revision,
                        &error,
                    )
                    .await;
                }
                return Err(error);
            }
        };
        let (meta, _) = metadata(c, id, &file.meta.filename, &bytes, false).await?;
        storage.put(db, c, &file.key, &meta, bytes.clone()).await?;
        file.meta = meta;
        bytes
    };
    ChatCoreService::new(state)
        .read_fence(c, access.revision)
        .await?;
    if file.remote {
        db::for_read(db, c, id, visitor)
            .await
            .map_err(storage_error)?;
    }
    Ok((file.meta.media_type, data))
}

/// Retire before deleting. Interrupted operations leave an inaccessible row
/// for the next scan. Attached native objects have no TTL.
pub fn start_cleanup(state: &Arc<AppState>, mut stop: tokio::sync::watch::Receiver<bool>) {
    if store(state).is_err() {
        return;
    }
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(300));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _=stop.wait_for(|flag|*flag)=>break,
                _=tick.tick()=>{}
            }
            if cleanup(&state).await.is_err() {
                tracing::warn!("Chat attachment cleanup deferred");
            }
        }
    });
}

pub async fn cleanup(state: &AppState) -> Result<(), Error> {
    let db = pool(state)?;
    let storage = store(state)?;
    let rows=sqlx::query_as::<_,(Uuid,Uuid,String)>("UPDATE facai.chat_attachments a SET retiring=true,sealed_source=NULL WHERE (workspace_id,id) IN (
        SELECT f.workspace_id,f.id FROM facai.chat_attachments f JOIN facai.chat_connections c USING(workspace_id,connection_id)
        WHERE f.expires_at IS NOT NULL AND (f.expires_at<=now() OR f.auth_generation<>c.auth_generation)
        ORDER BY f.expires_at LIMIT 50 FOR UPDATE OF f SKIP LOCKED) AND a.expires_at IS NOT NULL
        RETURNING workspace_id,id,object_key").fetch_all(db).await.map_err(storage_error)?;
    for (ws, id, key) in rows {
        if storage
            .object(reqwest::Method::DELETE, &key, Bytes::new(), None)
            .await
            .is_err()
        {
            tracing::warn!("Chat attachment delete deferred");
            continue;
        }
        sqlx::query("DELETE FROM facai.chat_attachments WHERE workspace_id=$1 AND id=$2 AND retiring AND message_id IS NULL")
            .bind(ws).bind(id).execute(db).await.map_err(storage_error)?;
    }
    Ok(())
}
