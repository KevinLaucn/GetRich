use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use axum::Router;
use axum::body::{Body, Bytes, to_bytes};
use axum::extract::{Path as AxumPath, Query, State as AxumState};
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, Utc};
use getrich_core::webdav_contracts::WebDavPermission;
use getrich_db::webdav::{
    AuthenticatedDavCredential, NewWebDavActivity, WebDavAuthOutcome, WebDavDbError,
};
use getrich_server::auth::AccountSessionStore;
use getrich_server::config::{AppConfig, MailProviderMode, RuntimeMode};
use getrich_server::r2_storage::{SharedR2Config, sha256_hex};
use getrich_server::routes::build_router;
use getrich_server::state::AppState;
use getrich_server::webdav_dav::{WebDavAuthPort, WebDavRuntime};
use getrich_server::webdav_storage::{
    MAX_WEBDAV_FILE_BYTES, PutConditions, R2WebDavBackend, WebDavObjectBackend, WebDavStorageError,
    build_webdav_r2_key,
};
use tokio::sync::Mutex;
use tower::ServiceExt;
use uuid::Uuid;

#[derive(Clone)]
struct MockR2Object {
    bytes: Vec<u8>,
    content_type: String,
    etag: String,
    last_modified: DateTime<Utc>,
}

#[derive(Default)]
struct MockR2State {
    objects: BTreeMap<String, MockR2Object>,
    fail_copy_for_key_substring: Option<String>,
    fail_delete_for_key: Option<String>,
    signed_requests: usize,
    fail_next_read_for_key: Option<(String, StatusCode)>,
    fail_next_list_for_prefix: Option<String>,
}

fn percent_decode_str(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(val) = u8::from_str_radix(hex_str, 16)
        {
            out.push(val);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

async fn mock_head_bucket(
    AxumPath(bucket): AxumPath<String>,
    AxumState(state): AxumState<Arc<Mutex<MockR2State>>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    assert_eq!(bucket, "getrich-storage");
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        auth.starts_with("AWS4-HMAC-SHA256 Credential=test-r2-key/"),
        "expected SigV4 auth header, got {auth}"
    );
    state.lock().await.signed_requests += 1;
    StatusCode::OK
}

async fn mock_list_objects_v2(
    AxumPath(bucket): AxumPath<String>,
    Query(params): Query<HashMap<String, String>>,
    AxumState(state): AxumState<Arc<Mutex<MockR2State>>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    assert_eq!(bucket, "getrich-storage");
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=test-r2-key/"));

    let prefix = params.get("prefix").map(String::as_str).unwrap_or("");
    let delimiter = params.get("delimiter").map(String::as_str);
    let max_keys: usize = params
        .get("max-keys")
        .and_then(|v| v.parse().ok())
        .unwrap_or(500);

    let mut guard = state.lock().await;
    guard.signed_requests += 1;
    if guard.fail_next_list_for_prefix.as_deref() == Some(prefix) {
        guard.fail_next_list_for_prefix = None;
        return (
            StatusCode::NOT_FOUND,
            [("content-type", "application/xml")],
            "<Error><Code>NoSuchBucket</Code></Error>".to_string(),
        );
    }

    let mut contents = Vec::new();
    let mut common_prefixes = BTreeSet::new();

    for (key, obj) in &guard.objects {
        if !key.starts_with(prefix) {
            continue;
        }
        let rest = &key[prefix.len()..];
        if let Some(delim) = delimiter
            && let Some(pos) = rest.find(delim)
        {
            common_prefixes.insert(format!("{prefix}{}", &rest[..=pos]));
            continue;
        }
        contents.push((key.clone(), obj.clone()));
    }

    let truncated = contents.len() > max_keys;
    if truncated {
        contents.truncate(max_keys);
    }

    let mut xml = String::from(
        r#"<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">"#,
    );
    xml.push_str("<Name>getrich-storage</Name>");
    xml.push_str(&format!("<Prefix>{}</Prefix>", xml_escape(prefix)));
    xml.push_str(&format!(
        "<IsTruncated>{}</IsTruncated>",
        if truncated { "true" } else { "false" }
    ));
    for (key, obj) in contents {
        let lm = obj.last_modified.format("%Y-%m-%dT%H:%M:%S%.3fZ");
        xml.push_str("<Contents>");
        xml.push_str(&format!("<Key>{}</Key>", xml_escape(&key)));
        xml.push_str(&format!("<LastModified>{lm}</LastModified>"));
        xml.push_str(&format!(
            "<ETag>&quot;{}&quot;</ETag>",
            xml_escape(&obj.etag)
        ));
        xml.push_str(&format!("<Size>{}</Size>", obj.bytes.len()));
        xml.push_str("</Contents>");
    }
    for cp in common_prefixes {
        xml.push_str("<CommonPrefixes>");
        xml.push_str(&format!("<Prefix>{}</Prefix>", xml_escape(&cp)));
        xml.push_str("</CommonPrefixes>");
    }
    xml.push_str("</ListBucketResult>");
    (StatusCode::OK, [("content-type", "application/xml")], xml)
}

async fn mock_get_or_head_object(
    AxumPath((bucket, key)): AxumPath<(String, String)>,
    AxumState(state): AxumState<Arc<Mutex<MockR2State>>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    assert_eq!(bucket, "getrich-storage");
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=test-r2-key/"));

    let decoded_key = percent_decode_str(&key);
    let mut guard = state.lock().await;
    guard.signed_requests += 1;
    if let Some((_, status)) = guard
        .fail_next_read_for_key
        .take_if(|(key, _)| *key == decoded_key)
    {
        return status.into_response();
    }
    let Some(obj) = guard.objects.get(&decoded_key).cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let lm = obj
        .last_modified
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string();
    (
        StatusCode::OK,
        [
            ("etag", format!("\"{}\"", obj.etag)),
            ("content-type", obj.content_type),
            ("content-length", obj.bytes.len().to_string()),
            ("last-modified", lm),
        ],
        obj.bytes,
    )
        .into_response()
}

async fn mock_put_or_copy_object(
    AxumPath((bucket, key)): AxumPath<(String, String)>,
    AxumState(state): AxumState<Arc<Mutex<MockR2State>>>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    assert_eq!(bucket, "getrich-storage");
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=test-r2-key/"));

    let decoded_key = percent_decode_str(&key);
    let mut guard = state.lock().await;
    guard.signed_requests += 1;

    if let Some(copy_source) = headers
        .get("x-amz-copy-source")
        .and_then(|v| v.to_str().ok())
    {
        if let Some(ref needle) = guard.fail_copy_for_key_substring
            && (copy_source.contains(needle) || decoded_key.contains(needle))
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "<Error><Code>InternalError</Code></Error>",
            )
                .into_response();
        }
        let decoded_source = percent_decode_str(copy_source);
        let src_key = decoded_source
            .strip_prefix(&format!("/{bucket}/"))
            .unwrap_or(&decoded_source)
            .to_string();
        let Some(mut src_obj) = guard.objects.get(&src_key).cloned() else {
            return StatusCode::NOT_FOUND.into_response();
        };
        src_obj.last_modified = Utc::now();
        let etag = src_obj.etag.clone();
        guard.objects.insert(decoded_key, src_obj);
        let xml = format!(r#"<CopyObjectResult><ETag>"{etag}"</ETag></CopyObjectResult>"#);
        return (StatusCode::OK, [("content-type", "application/xml")], xml).into_response();
    }

    if headers.get("if-none-match").and_then(|v| v.to_str().ok()) == Some("*")
        && guard.objects.contains_key(&decoded_key)
    {
        return StatusCode::PRECONDITION_FAILED.into_response();
    }

    let etag = sha256_hex(&body)[..16].to_string();
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    guard.objects.insert(
        decoded_key,
        MockR2Object {
            bytes: body.to_vec(),
            content_type,
            etag: etag.clone(),
            last_modified: Utc::now(),
        },
    );
    (StatusCode::OK, [("etag", format!("\"{etag}\""))]).into_response()
}

async fn mock_delete_object(
    AxumPath((bucket, key)): AxumPath<(String, String)>,
    AxumState(state): AxumState<Arc<Mutex<MockR2State>>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    assert_eq!(bucket, "getrich-storage");
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=test-r2-key/"));

    let decoded_key = percent_decode_str(&key);
    let mut guard = state.lock().await;
    guard.signed_requests += 1;
    if guard.fail_delete_for_key.as_deref() == Some(decoded_key.as_str()) {
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    guard.objects.remove(&decoded_key);
    StatusCode::NO_CONTENT
}

async fn spawn_mock_r2() -> (String, Arc<Mutex<MockR2State>>, tokio::task::JoinHandle<()>) {
    let r2_state = Arc::new(Mutex::new(MockR2State::default()));
    let app = Router::new()
        .route(
            "/{bucket}",
            get(mock_list_objects_v2).head(mock_head_bucket),
        )
        .route(
            "/{bucket}/{*key}",
            get(mock_get_or_head_object)
                .put(mock_put_or_copy_object)
                .delete(mock_delete_object),
        )
        .with_state(Arc::clone(&r2_state));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (endpoint, r2_state, handle)
}

#[derive(Clone)]
struct MockCredentialEntry {
    cred: AuthenticatedDavCredential,
    password: String,
    revoked: bool,
}

#[derive(Clone)]
struct RecordedActivity {
    app_name: String,
    method: String,
    path: String,
    status_code: u16,
    error_summary: Option<String>,
}

struct MockAuthInner {
    enabled: bool,
    workspace_id: Uuid,
    credentials: Vec<MockCredentialEntry>,
    activities: Vec<RecordedActivity>,
    last_used_touches: usize,
}

#[derive(Clone)]
struct MockAuthPort {
    inner: Arc<Mutex<MockAuthInner>>,
}

#[async_trait]
impl WebDavAuthPort for MockAuthPort {
    async fn authenticate_basic(
        &self,
        username: &str,
        password: &str,
    ) -> Result<WebDavAuthOutcome, WebDavDbError> {
        let guard = self.inner.lock().await;
        if !guard.enabled {
            return Ok(WebDavAuthOutcome::ServiceDisabled {
                workspace_id: guard.workspace_id,
            });
        }
        for entry in &guard.credentials {
            if entry.cred.username == username {
                if !entry.revoked && entry.password == password {
                    return Ok(WebDavAuthOutcome::Authenticated(entry.cred.clone()));
                }
                return Ok(WebDavAuthOutcome::InvalidCredentials {
                    workspace_id: Some(guard.workspace_id),
                });
            }
        }
        Ok(WebDavAuthOutcome::InvalidCredentials {
            workspace_id: Some(guard.workspace_id),
        })
    }

    async fn touch_credential_last_used(&self, _credential_id: Uuid) {
        self.inner.lock().await.last_used_touches += 1;
    }

    async fn record_activity(&self, entry: NewWebDavActivity<'_>) {
        self.inner.lock().await.activities.push(RecordedActivity {
            app_name: entry.app_name.to_string(),
            method: entry.method.to_string(),
            path: entry.request_path.to_string(),
            status_code: entry.status_code,
            error_summary: entry.error_summary.map(str::to_string),
        });
    }
}

fn temp_dist_with_spa_marker() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("getrich-webdav-dist-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><html><body>GETRICH-SPA-FALLBACK</body></html>",
    )
    .unwrap();
    dir
}

fn build_test_app(
    dist_dir: PathBuf,
    auth_port: Arc<dyn WebDavAuthPort>,
    r2_endpoint: String,
) -> (Router, Arc<dyn WebDavObjectBackend>) {
    let config = AppConfig {
        runtime: RuntimeMode::Host,
        mail_provider: MailProviderMode::None,
        dev_mode: false,
        port: 4180,
        public_port: 4180,
        public_origin: "http://127.0.0.1:4180".to_string(),
        allowed_hosts: vec!["127.0.0.1:4180".to_string(), "localhost:4180".to_string()],
        admin_email: Some("admin@getrich.example".to_string()),
        admin_verifier: Some("000102030405060708090a0b0c0d0e0f:".to_string() + &"0".repeat(64)),
        production_admin: false,
        local_mail_sync: false,
        frankfurter_defaults: None,
        web_push_enabled: false,
        web_push_vapid_file: String::new(),
        mail_pixel_origin: None,
        app_data_dir: std::env::temp_dir().join(format!("getrich-webdav-app-{}", Uuid::new_v4())),
        dist_dir,
    };
    let sessions = Arc::new(AccountSessionStore::new(
        config.admin_verifier.clone(),
        config.admin_email.clone(),
        false,
        config.public_port,
    ));
    let (codex, codex_enabled, agent_runtime) =
        getrich_server::state::build_agent_subsystems(&config.app_data_dir, true);

    let backend: Arc<dyn WebDavObjectBackend> = Arc::new(R2WebDavBackend::new(SharedR2Config {
        bucket: "getrich-storage".to_string(),
        endpoint: r2_endpoint,
        region: "auto".to_string(),
        access_key_id: "test-r2-key".to_string(),
        secret_access_key: "test-r2-secret".to_string(),
        request_timeout: Duration::from_secs(5),
    }));
    let webdav = Arc::new(WebDavRuntime::with_auth_port(
        auth_port,
        Arc::clone(&backend),
    ));

    let state = Arc::new(AppState {
        config,
        crypto: None,
        sessions: Some(sessions),
        prefs_store: None,
        mail_translation: None,
        crm_store: None,
        frankfurter_store: None,
        frankfurter_mem: Mutex::new(HashMap::new()),
        http_client: getrich_integrations::http_client_builder().build().unwrap(),
        gmail_client: getrich_integrations::gmail::GmailClient::new(),
        gmail_store: None,
        gmail_token_manager: getrich_server::gmail_auth::GmailTokenManager::new(),
        mail: None,
        push: None,
        notifications: None,
        tasks: None,
        integrations: None,
        codex,
        codex_enabled,
        agent_runtime,
        agent_store: None,
        infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
        webdav,
    });
    (build_router(state), backend)
}

fn basic_auth_header(username: &str, password: &str) -> String {
    format!(
        "Basic {}",
        STANDARD.encode(format!("{username}:{password}").as_bytes())
    )
}

#[tokio::test]
async fn copy_and_move_do_not_overwrite_when_destination_lookup_fails() {
    let workspace_id = Uuid::from_u128(43);
    let (endpoint, r2_state, server_handle) = spawn_mock_r2().await;
    let backend = R2WebDavBackend::new(SharedR2Config {
        bucket: "getrich-storage".to_string(),
        endpoint,
        region: "auto".to_string(),
        access_key_id: "test-r2-key".to_string(),
        secret_access_key: "test-r2-secret".to_string(),
        request_timeout: Duration::from_secs(5),
    });
    let roots = ["/"];
    for (path, contents) in [
        ("/source", Bytes::from_static(b"source data")),
        ("/target", Bytes::from_static(b"old target")),
    ] {
        backend
            .put_file(
                workspace_id,
                path,
                None,
                contents,
                PutConditions::default(),
                &roots,
            )
            .await
            .unwrap();
    }

    let source_key = build_webdav_r2_key(workspace_id, "/source", false).unwrap();
    let target_key = build_webdav_r2_key(workspace_id, "/target", false).unwrap();

    for move_entry in [false, true] {
        for overwrite in [false, true] {
            r2_state.lock().await.fail_next_read_for_key =
                Some((target_key.clone(), StatusCode::INTERNAL_SERVER_ERROR));
            let result = if move_entry {
                backend
                    .move_entry(workspace_id, "/source", "/target", overwrite, &roots)
                    .await
            } else {
                backend
                    .copy_entry(workspace_id, "/source", "/target", overwrite, &roots)
                    .await
            };
            assert!(matches!(result, Err(WebDavStorageError::Unavailable(_))));
            let guard = r2_state.lock().await;
            assert!(guard.fail_next_read_for_key.is_none());
            assert_eq!(guard.objects[&source_key].bytes.as_slice(), b"source data");
            assert_eq!(guard.objects[&target_key].bytes.as_slice(), b"old target");
        }
    }

    // A bucket LIST 404 for a directory is not an authoritative missing prefix.
    backend
        .create_directory(workspace_id, "/target-dir", &roots)
        .await
        .unwrap();
    backend
        .put_file(
            workspace_id,
            "/target-dir/child",
            None,
            Bytes::from_static(b"directory data"),
            PutConditions::default(),
            &roots,
        )
        .await
        .unwrap();
    let dir_prefix = build_webdav_r2_key(workspace_id, "/target-dir", true).unwrap();
    let dir_file_key = build_webdav_r2_key(workspace_id, "/target-dir", false).unwrap();
    let child_key = build_webdav_r2_key(workspace_id, "/target-dir/child", false).unwrap();
    for move_entry in [false, true] {
        for overwrite in [false, true] {
            r2_state.lock().await.fail_next_list_for_prefix = Some(dir_prefix.clone());
            let result = if move_entry {
                backend
                    .move_entry(workspace_id, "/source", "/target-dir", overwrite, &roots)
                    .await
            } else {
                backend
                    .copy_entry(workspace_id, "/source", "/target-dir", overwrite, &roots)
                    .await
            };
            assert!(matches!(result, Err(WebDavStorageError::Unavailable(_))));
            let guard = r2_state.lock().await;
            assert!(guard.fail_next_list_for_prefix.is_none());
            assert!(guard.objects.contains_key(&dir_prefix));
            assert!(!guard.objects.contains_key(&dir_file_key));
            assert_eq!(
                guard.objects[&child_key].bytes.as_slice(),
                b"directory data"
            );
            assert_eq!(guard.objects[&source_key].bytes.as_slice(), b"source data");
        }
    }
    assert!(matches!(
        backend
            .copy_entry(workspace_id, "/source", "/target-dir", false, &roots)
            .await,
        Err(WebDavStorageError::PreconditionFailed)
    ));
    assert!(matches!(
        backend
            .move_entry(workspace_id, "/source", "/target-dir", false, &roots)
            .await,
        Err(WebDavStorageError::PreconditionFailed)
    ));

    assert!(matches!(
        backend
            .copy_entry(workspace_id, "/source", "/target", false, &roots)
            .await,
        Err(WebDavStorageError::PreconditionFailed)
    ));
    assert!(matches!(
        backend
            .move_entry(workspace_id, "/source", "/target", false, &roots)
            .await,
        Err(WebDavStorageError::PreconditionFailed)
    ));
    backend
        .copy_entry(workspace_id, "/source", "/new-copy", false, &roots)
        .await
        .unwrap();
    backend
        .move_entry(workspace_id, "/source", "/new-move", false, &roots)
        .await
        .unwrap();
    for path in ["/new-copy", "/new-move"] {
        let (_, contents) = backend.get_file(workspace_id, path).await.unwrap();
        assert_eq!(contents.as_ref(), b"source data");
    }
    assert!(!r2_state.lock().await.objects.contains_key(&source_key));
    server_handle.abort();
}

#[tokio::test]
async fn webdav_router_preserves_copy_move_targets_after_failed_lookup() {
    let workspace_id = Uuid::from_u128(44);
    let (endpoint, state, server_handle) = spawn_mock_r2().await;
    let auth = Arc::new(MockAuthPort {
        inner: Arc::new(Mutex::new(MockAuthInner {
            enabled: true,
            workspace_id,
            credentials: vec![MockCredentialEntry {
                cred: AuthenticatedDavCredential {
                    id: Uuid::new_v4(),
                    workspace_id,
                    app_name: "Sync".into(),
                    username: "sync".into(),
                    root_path: "/".into(),
                    permission: WebDavPermission::Readwrite,
                    generation: 1,
                },
                password: "test".into(),
                revoked: false,
            }],
            activities: Vec::new(),
            last_used_touches: 0,
        })),
    });
    let dist = temp_dist_with_spa_marker();
    let (router, backend) = build_test_app(dist.clone(), auth, endpoint);
    backend
        .create_directory(workspace_id, "/dir", &["/"])
        .await
        .unwrap();
    let files = [
        ("/source", "source data"),
        ("/target", "old target"),
        ("/dir/child", "child data"),
    ];
    for (path, content) in files {
        backend
            .put_file(
                workspace_id,
                path,
                None,
                Bytes::from_static(content.as_bytes()),
                PutConditions::default(),
                &["/"],
            )
            .await
            .unwrap();
    }
    let request = |method: &str, destination: &str, overwrite: Option<&str>| {
        let mut req = Request::builder()
            .method(method)
            .uri("/dav/source")
            .header(header::HOST, "127.0.0.1:4180")
            .header(header::AUTHORIZATION, basic_auth_header("sync", "test"))
            .header("destination", format!("/dav{destination}"));
        if let Some(flag) = overwrite {
            req = req.header("overwrite", flag);
        }
        router.clone().oneshot(req.body(Body::empty()).unwrap())
    };

    // Fail only the first DAV metadata lookup. A second lookup would succeed.
    let key = |path, directory| build_webdav_r2_key(workspace_id, path, directory).unwrap();
    for method in ["COPY", "MOVE"] {
        for dst in ["/target", "/dir"] {
            for overwrite in [Some("F"), Some("T"), None] {
                if dst == "/dir" {
                    state.lock().await.fail_next_list_for_prefix = Some(key(dst, true));
                } else {
                    state.lock().await.fail_next_read_for_key =
                        Some((key(dst, false), StatusCode::INTERNAL_SERVER_ERROR));
                }
                let status = request(method, dst, overwrite).await.unwrap().status();
                assert!(
                    status.is_server_error(),
                    "{method} {dst} {overwrite:?} returned {status}"
                );
                let r2 = state.lock().await;
                assert!(
                    r2.fail_next_list_for_prefix.is_none() && r2.fail_next_read_for_key.is_none()
                );
                assert_eq!(r2.objects.len(), files.len() + 1);
                assert!(r2.objects.contains_key(&key("/dir", true)));
                for (path, content) in files {
                    assert_eq!(
                        r2.objects[&key(path, false)].bytes.as_slice(),
                        content.as_bytes()
                    );
                }
            }
            assert_eq!(
                request(method, dst, Some("F")).await.unwrap().status(),
                StatusCode::PRECONDITION_FAILED
            );
        }
        // The target can appear between the DAV check and the R2 backend check.
        // Overwrite: F must reach the second check even after a genuine miss.
        state.lock().await.fail_next_read_for_key =
            Some((key("/target", false), StatusCode::NOT_FOUND));
        assert!(
            request(method, "/target", Some("F"))
                .await
                .unwrap()
                .status()
                .is_client_error()
        );
        assert_eq!(
            request(method, "/target", Some("invalid"))
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        let r2 = state.lock().await;
        assert!(r2.fail_next_read_for_key.is_none());
        assert_eq!(
            r2.objects[&key("/target", false)].bytes.as_slice(),
            b"old target"
        );
        assert_eq!(
            r2.objects[&key("/source", false)].bytes.as_slice(),
            b"source data"
        );
    }
    // Replacing a parent must not delete the source inside it. Likewise,
    // replacing a child cannot start by deleting part of the source tree.
    for method in ["COPY", "MOVE"] {
        for (src, dst) in [("/dir/child", "/dir"), ("/dir", "/dir/child")] {
            let res = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(format!("/dav{src}"))
                        .header(header::HOST, "127.0.0.1:4180")
                        .header(header::AUTHORIZATION, basic_auth_header("sync", "test"))
                        .header("destination", format!("/dav{dst}"))
                        .header("overwrite", "T")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let r2 = state.lock().await;
            assert!(
                r2.objects.contains_key(&key("/dir/child", false)),
                "{method} {src} to {dst} lost the source data"
            );
            assert_eq!(
                r2.objects[&key("/dir/child", false)].bytes.as_slice(),
                b"child data"
            );
            assert_eq!(res.status(), StatusCode::FORBIDDEN);
        }
    }
    assert_eq!(
        request("COPY", "/copy", Some("F")).await.unwrap().status(),
        StatusCode::CREATED
    );
    assert_eq!(
        request("MOVE", "/target", Some("T"))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    let r2 = state.lock().await;
    assert!(!r2.objects.contains_key(&key("/source", false)));
    for path in ["/copy", "/target"] {
        assert_eq!(
            r2.objects[&key(path, false)].bytes.as_slice(),
            b"source data"
        );
    }
    server_handle.abort();
    let _ = std::fs::remove_dir_all(dist);
}

#[tokio::test]
async fn webdav_protocol_roundtrip_and_r2_prefix_isolation() {
    let workspace_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
    let (r2_endpoint, r2_state, server_handle) = spawn_mock_r2().await;

    // Seed non-WebDAV prefixes inside the same R2 bucket to verify zero interference.
    {
        let mut guard = r2_state.lock().await;
        guard.objects.insert(
            "mail/existing.eml".to_string(),
            MockR2Object {
                bytes: b"From: a@b.com\r\n\r\nmail".to_vec(),
                content_type: "message/rfc822".to_string(),
                etag: "mail1".to_string(),
                last_modified: Utc::now(),
            },
        );
        guard.objects.insert(
            "temp/transient.bin".to_string(),
            MockR2Object {
                bytes: b"tmp".to_vec(),
                content_type: "application/octet-stream".to_string(),
                etag: "temp1".to_string(),
                last_modified: Utc::now(),
            },
        );
        guard.objects.insert(
            "chat/attachment.png".to_string(),
            MockR2Object {
                bytes: b"png".to_vec(),
                content_type: "image/png".to_string(),
                etag: "chat1".to_string(),
                last_modified: Utc::now(),
            },
        );
    }

    let root_cred_id = Uuid::new_v4();
    let tm_cred_id = Uuid::new_v4();
    let auth_inner = Arc::new(Mutex::new(MockAuthInner {
        enabled: true,
        workspace_id,
        credentials: vec![
            MockCredentialEntry {
                cred: AuthenticatedDavCredential {
                    id: root_cred_id,
                    workspace_id,
                    app_name: "RootSync".to_string(),
                    username: "root-sync".to_string(),
                    root_path: "/".to_string(),
                    permission: WebDavPermission::Readwrite,
                    generation: 1,
                },
                password: "secret-root-password".to_string(),
                revoked: false,
            },
            MockCredentialEntry {
                cred: AuthenticatedDavCredential {
                    id: tm_cred_id,
                    workspace_id,
                    app_name: "Tampermonkey".to_string(),
                    username: "tampermonkey".to_string(),
                    root_path: "/Tampermonkey".to_string(),
                    permission: WebDavPermission::Readwrite,
                    generation: 1,
                },
                password: "secret-tm-password".to_string(),
                revoked: false,
            },
        ],
        activities: Vec::new(),
        last_used_touches: 0,
    }));
    let auth_port: Arc<dyn WebDavAuthPort> = Arc::new(MockAuthPort {
        inner: Arc::clone(&auth_inner),
    });

    let dist_dir = temp_dist_with_spa_marker();
    let (router, backend) = build_test_app(dist_dir.clone(), auth_port, r2_endpoint);
    let root_auth = basic_auth_header("root-sync", "secret-root-password");
    let tm_auth = basic_auth_header("tampermonkey", "secret-tm-password");

    // 1. OPTIONS must declare only supported WebDAV capabilities (no Class 2 lock or PATCH).
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/dav/")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &root_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers().get("dav").unwrap(), "1, 3");
    let allow = res
        .headers()
        .get(header::ALLOW)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(allow.contains("PROPFIND"), "allow={allow}");
    assert!(!allow.contains("LOCK"), "allow={allow}");
    assert!(!allow.contains("PATCH"), "allow={allow}");
    assert!(!allow.contains("PROPPATCH"), "allow={allow}");

    // OPTIONS on a non-existent path advertises creation methods (MKCOL, PUT).
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/dav/Tampermonkey")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &root_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let create_allow = res
        .headers()
        .get(header::ALLOW)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(
        create_allow.contains("MKCOL"),
        "create_allow={create_allow}"
    );
    assert!(create_allow.contains("PUT"), "create_allow={create_allow}");
    assert!(
        !create_allow.contains("LOCK"),
        "create_allow={create_allow}"
    );

    // 2. Unimplemented LOCK/UNLOCK/PROPPATCH must return 405, never fake 200.
    for unsupported in ["LOCK", "UNLOCK", "PROPPATCH"] {
        let method = Method::from_bytes(unsupported.as_bytes()).unwrap();
        let res = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri("/dav/Tampermonkey/")
                    .header(header::HOST, "127.0.0.1:4180")
                    .header(header::AUTHORIZATION, &tm_auth)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::METHOD_NOT_ALLOWED,
            "{unsupported} must return 405"
        );
    }

    // 3. MKCOL creates Tampermonkey & Clash folders stored strictly under webdav/{workspace_id}/.
    for dir_uri in ["/dav/Tampermonkey", "/dav/Clash"] {
        let res = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::from_bytes(b"MKCOL").unwrap())
                    .uri(dir_uri)
                    .header(header::HOST, "127.0.0.1:4180")
                    .header(header::AUTHORIZATION, &root_auth)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::CREATED, "MKCOL {dir_uri}");
    }

    // 4. Tampermonkey PUT scripts.json, overwrite PUT, 0-byte file, and Clash UTF-8 file.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/dav/Tampermonkey/scripts.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::from(r#"{"scripts":["getrich-helper"]}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);

    let updated_json = r#"{"scripts":["getrich-helper-v2"],"ts":1735363680}"#;
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/dav/Tampermonkey/scripts.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::from(updated_json))
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(
        matches!(res.status(), StatusCode::NO_CONTENT | StatusCode::CREATED),
        "overwrite PUT returned {}",
        res.status()
    );

    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/dav/Tampermonkey/empty.txt")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);

    // Clash Verge Rev config backup with UTF-8/space filename.
    let clash_uri = "/dav/Clash/%E9%85%8D%E7%BD%AE%20backup.yaml";
    let clash_yaml = b"mixed-port: 7890\nmode: rule\n";
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(clash_uri)
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &root_auth)
                .body(Body::from(clash_yaml.as_slice()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);

    // Verify stored R2 object keys are scoped under webdav/{workspace_id}/ only.
    {
        let guard = r2_state.lock().await;
        assert!(
            guard
                .objects
                .contains_key(&format!("webdav/{workspace_id}/Tampermonkey/scripts.json"))
        );
        assert!(
            guard
                .objects
                .contains_key(&format!("webdav/{workspace_id}/Clash/配置 backup.yaml"))
        );
    }

    // Verify workspace usage excludes mail/, temp/, chat/.
    let used_bytes = backend
        .workspace_used_bytes(workspace_id, true)
        .await
        .unwrap();
    assert_eq!(
        used_bytes,
        (updated_json.len() + clash_yaml.len()) as u64,
        "quota usage must only count webdav/{{workspace_id}}/"
    );

    // 5. GET & HEAD return exact content, ETag, and sandboxed anti-XSS headers.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/dav/Tampermonkey/xss.html")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::from("<script>alert(1)</script>"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);

    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/xss.html")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        res.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
        "sandbox; default-src 'none'"
    );
    assert_eq!(
        res.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );

    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::HEAD)
                .uri("/dav/Tampermonkey/scripts.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        res.headers().get(header::CONTENT_LENGTH).unwrap(),
        &updated_json.len().to_string()
    );
    assert!(res.headers().contains_key(header::ETAG));

    // 6. PROPFIND Depth: 1 lists files properly; Depth: infinity is rejected.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::from_bytes(b"PROPFIND").unwrap())
                .uri("/dav/Tampermonkey/")
                .header(header::HOST, "127.0.0.1:4180")
                .header("depth", "1")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::MULTI_STATUS);
    let xml = String::from_utf8(
        to_bytes(res.into_body(), 1024 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(xml.contains("scripts.json"));
    assert!(xml.contains("empty.txt"));

    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::from_bytes(b"PROPFIND").unwrap())
                .uri("/dav/")
                .header(header::HOST, "127.0.0.1:4180")
                .header("depth", "infinity")
                .header(header::AUTHORIZATION, &root_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // 7. MOVE (rename) & COPY within authorized scope.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::from_bytes(b"MOVE").unwrap())
                .uri("/dav/Tampermonkey/scripts.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header(
                    "destination",
                    "http://127.0.0.1:4180/dav/Tampermonkey/scripts-renamed.json",
                )
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(matches!(
        res.status(),
        StatusCode::CREATED | StatusCode::NO_CONTENT
    ));

    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/scripts.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::from_bytes(b"COPY").unwrap())
                .uri("/dav/Tampermonkey/scripts-renamed.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header("destination", "/dav/Tampermonkey/scripts-copy.json")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);

    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/scripts-copy.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let copied_body = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(copied_body.as_ref(), updated_json.as_bytes());

    // 8. Simulated R2 CopyObject failure during MOVE must NOT delete the source object!
    r2_state.lock().await.fail_copy_for_key_substring = Some("scripts-copy.json".to_string());
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::from_bytes(b"MOVE").unwrap())
                .uri("/dav/Tampermonkey/scripts-copy.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header("destination", "/dav/Tampermonkey/scripts-lost.json")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(
        res.status().is_server_error(),
        "failed copy during MOVE must return error, got {}",
        res.status()
    );
    r2_state.lock().await.fail_copy_for_key_substring = None;

    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/scripts-copy.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        res.status(),
        StatusCode::OK,
        "source object must remain intact after CopyObject failure"
    );

    // 9. DELETE removes target file while non-webdav prefixes remain intact.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::DELETE)
                .uri("/dav/Tampermonkey/scripts-copy.json")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &tm_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(matches!(
        res.status(),
        StatusCode::NO_CONTENT | StatusCode::OK
    ));
    {
        let guard = r2_state.lock().await;
        assert!(guard.objects.contains_key("mail/existing.eml"));
        assert!(guard.objects.contains_key("temp/transient.bin"));
        assert!(guard.objects.contains_key("chat/attachment.png"));
    }

    // Cleanup
    server_handle.abort();
    let _ = std::fs::remove_dir_all(&dist_dir);
}

#[tokio::test]
async fn directory_move_keeps_source_when_replacing_old_file_fails() {
    let workspace_id = Uuid::from_u128(42);
    let (endpoint, r2_state, server_handle) = spawn_mock_r2().await;
    let backend = R2WebDavBackend::new(SharedR2Config {
        bucket: "getrich-storage".to_string(),
        endpoint,
        region: "auto".to_string(),
        access_key_id: "test-r2-key".to_string(),
        secret_access_key: "test-r2-secret".to_string(),
        request_timeout: Duration::from_secs(5),
    });
    let roots = ["/"];
    backend
        .create_directory(workspace_id, "/source", &roots)
        .await
        .unwrap();
    backend
        .put_file(
            workspace_id,
            "/source/item.txt",
            None,
            Bytes::from_static(b"source data"),
            PutConditions::default(),
            &roots,
        )
        .await
        .unwrap();
    backend
        .put_file(
            workspace_id,
            "/target",
            None,
            Bytes::from_static(b"old target"),
            PutConditions::default(),
            &roots,
        )
        .await
        .unwrap();
    assert!(matches!(
        backend
            .move_entry(workspace_id, "/source", "/target", false, &roots)
            .await,
        Err(WebDavStorageError::PreconditionFailed)
    ));

    let target_key = build_webdav_r2_key(workspace_id, "/target", false).unwrap();
    let source_marker = build_webdav_r2_key(workspace_id, "/source", true).unwrap();
    let source_key = build_webdav_r2_key(workspace_id, "/source/item.txt", false).unwrap();
    r2_state.lock().await.fail_delete_for_key = Some(target_key.clone());
    assert!(matches!(
        backend
            .move_entry(workspace_id, "/source", "/target", true, &roots)
            .await,
        Err(WebDavStorageError::Unavailable(_))
    ));
    {
        let mut guard = r2_state.lock().await;
        assert!(guard.objects.contains_key(&source_marker));
        assert_eq!(guard.objects[&source_key].bytes.as_slice(), b"source data");
        assert_eq!(guard.objects[&target_key].bytes.as_slice(), b"old target");
        guard.fail_delete_for_key = None;
    }

    // A retry succeeds without losing the source on the first failed attempt.
    backend
        .move_entry(workspace_id, "/source", "/target", true, &roots)
        .await
        .unwrap();
    assert!(
        backend
            .stat_entry(workspace_id, "/target", &roots)
            .await
            .unwrap()
            .is_dir
    );
    let (_, contents) = backend
        .get_file(workspace_id, "/target/item.txt")
        .await
        .unwrap();
    assert_eq!(contents.as_ref(), b"source data");
    {
        let guard = r2_state.lock().await;
        assert!(!guard.objects.contains_key(&source_marker));
        assert!(!guard.objects.contains_key(&source_key));
        assert!(!guard.objects.contains_key(&target_key));
    }
    server_handle.abort();
}

#[tokio::test]
async fn webdav_security_toggle_readonly_traversal_and_spa_boundaries() {
    let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111);
    let (r2_endpoint, r2_state, server_handle) = spawn_mock_r2().await;

    // Seed protected objects in R2 across two directories.
    {
        let mut guard = r2_state.lock().await;
        guard.objects.insert(
            format!("webdav/{workspace_id}/Tampermonkey/helper.js"),
            MockR2Object {
                bytes: b"// tampermonkey script".to_vec(),
                content_type: "application/javascript".to_string(),
                etag: "tm1".to_string(),
                last_modified: Utc::now(),
            },
        );
        guard.objects.insert(
            format!("webdav/{workspace_id}/KeePass/vault.kdbx"),
            MockR2Object {
                bytes: b"kdbx-binary".to_vec(),
                content_type: "application/octet-stream".to_string(),
                etag: "kp1".to_string(),
                last_modified: Utc::now(),
            },
        );
    }

    let auth_inner = Arc::new(Mutex::new(MockAuthInner {
        enabled: true,
        workspace_id,
        credentials: vec![
            MockCredentialEntry {
                cred: AuthenticatedDavCredential {
                    id: Uuid::new_v4(),
                    workspace_id,
                    app_name: "TampermonkeyRO".to_string(),
                    username: "tm-ro".to_string(),
                    root_path: "/Tampermonkey".to_string(),
                    permission: WebDavPermission::Readonly,
                    generation: 1,
                },
                password: "ro-password-123".to_string(),
                revoked: false,
            },
            MockCredentialEntry {
                cred: AuthenticatedDavCredential {
                    id: Uuid::new_v4(),
                    workspace_id,
                    app_name: "TampermonkeyRW".to_string(),
                    username: "tm-rw".to_string(),
                    root_path: "/Tampermonkey".to_string(),
                    permission: WebDavPermission::Readwrite,
                    generation: 1,
                },
                password: "rw-password-123".to_string(),
                revoked: false,
            },
        ],
        activities: Vec::new(),
        last_used_touches: 0,
    }));
    let auth_port: Arc<dyn WebDavAuthPort> = Arc::new(MockAuthPort {
        inner: Arc::clone(&auth_inner),
    });

    let dist_dir = temp_dist_with_spa_marker();
    let (router, _) = build_test_app(dist_dir.clone(), auth_port, r2_endpoint);
    let ro_auth = basic_auth_header("tm-ro", "ro-password-123");
    let rw_auth = basic_auth_header("tm-rw", "rw-password-123");

    // 1. Anonymous request denied & never returns SPA index.html.
    for uri in ["/dav", "/dav/", "/dav/Tampermonkey/helper.js"] {
        let res = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(uri)
                    .header(header::HOST, "127.0.0.1:4180")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "{uri} must require Basic auth"
        );
        assert!(res.headers().contains_key(header::WWW_AUTHENTICATE));
        let body =
            String::from_utf8_lossy(&to_bytes(res.into_body(), 65536).await.unwrap()).into_owned();
        assert!(!body.contains("GETRICH-SPA-FALLBACK"));
    }

    // Wrong password denied.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/helper.js")
                .header(header::HOST, "127.0.0.1:4180")
                .header(
                    header::AUTHORIZATION,
                    basic_auth_header("tm-rw", "wrong-pass"),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // 2. Path traversal and double-encoded attacks denied BEFORE or AFTER auth.
    for bad_uri in [
        "/dav/../mail/existing.eml",
        "/dav/%2e%2e/mail/existing.eml",
        "/dav/%252e%252e/mail/existing.eml",
        "/dav/Tampermonkey/%5c..%5cKeePass/vault.kdbx",
    ] {
        let res = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(bad_uri)
                    .header(header::HOST, "127.0.0.1:4180")
                    .header(header::AUTHORIZATION, &rw_auth)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "must reject {bad_uri}");
    }

    // 3. Scope isolation: credential scoped to /Tampermonkey cannot read /KeePass or MOVE/COPY into /KeePass.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/KeePass/vault.kdbx")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &rw_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    for method in ["MOVE", "COPY"] {
        let res = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::from_bytes(method.as_bytes()).unwrap())
                    .uri("/dav/Tampermonkey/helper.js")
                    .header(header::HOST, "127.0.0.1:4180")
                    .header("destination", "/dav/KeePass/escaped.js")
                    .header(header::AUTHORIZATION, &rw_auth)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "cross-scope {method} must be denied"
        );
    }

    // External Destination host must be blocked.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::from_bytes(b"COPY").unwrap())
                .uri("/dav/Tampermonkey/helper.js")
                .header(header::HOST, "127.0.0.1:4180")
                .header(
                    "destination",
                    "https://evil.example/dav/Tampermonkey/helper2.js",
                )
                .header(header::AUTHORIZATION, &rw_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // 4. Read-only credential can GET, but PUT / MKCOL / DELETE / MOVE / COPY all return 403.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/helper.js")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &ro_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    for (method, uri, dest) in [
        ("PUT", "/dav/Tampermonkey/write.txt", None),
        ("MKCOL", "/dav/Tampermonkey/newdir", None),
        ("DELETE", "/dav/Tampermonkey/helper.js", None),
        (
            "MOVE",
            "/dav/Tampermonkey/helper.js",
            Some("/dav/Tampermonkey/h2.js"),
        ),
        (
            "COPY",
            "/dav/Tampermonkey/helper.js",
            Some("/dav/Tampermonkey/h2.js"),
        ),
    ] {
        let mut builder = Request::builder()
            .method(Method::from_bytes(method.as_bytes()).unwrap())
            .uri(uri)
            .header(header::HOST, "127.0.0.1:4180")
            .header(header::AUTHORIZATION, &ro_auth);
        if let Some(d) = dest {
            builder = builder.header("destination", d);
        }
        let res = router
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "readonly credential must forbid {method}"
        );
    }

    // 5. Oversized Content-Length (> 64 MiB) rejected upfront with 413.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/dav/Tampermonkey/huge.bin")
                .header(header::HOST, "127.0.0.1:4180")
                .header(
                    header::CONTENT_LENGTH,
                    (MAX_WEBDAV_FILE_BYTES + 1).to_string(),
                )
                .header(header::AUTHORIZATION, &rw_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // 6. Disabling WebDAV toggle rejects DAV access while preserving R2 data; re-enabling restores access.
    auth_inner.lock().await.enabled = false;
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/helper.js")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &rw_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert!(
        r2_state
            .lock()
            .await
            .objects
            .contains_key(&format!("webdav/{workspace_id}/Tampermonkey/helper.js"))
    );

    auth_inner.lock().await.enabled = true;
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/helper.js")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &rw_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 7. Revoked credential fails immediately with 401.
    auth_inner.lock().await.credentials[1].revoked = true;
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/dav/Tampermonkey/helper.js")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::AUTHORIZATION, &rw_auth)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // 8. Activity log records contain zero passwords or R2 secret values.
    {
        let guard = auth_inner.lock().await;
        assert!(!guard.activities.is_empty());
        for entry in &guard.activities {
            let joined = format!(
                "{} {} {} {} {:?}",
                entry.app_name, entry.method, entry.path, entry.status_code, entry.error_summary
            );
            assert!(!joined.contains("rw-password-123"));
            assert!(!joined.contains("ro-password-123"));
            assert!(!joined.contains("test-r2-secret"));
            assert!(!joined.contains("Basic "));
        }
    }

    server_handle.abort();
    let _ = std::fs::remove_dir_all(&dist_dir);
}
