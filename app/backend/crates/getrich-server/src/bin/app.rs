use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::account::AccountMailPreferencesStore;
use getrich_db::frankfurter::FrankfurterStore;
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::nylas_bindings::PostgresNylasStore;
use getrich_db::pool::{DbRole, open_role_pool, open_url_pool};
use getrich_db::push::MailPushStore;
use getrich_integrations::frankfurter::build_no_redirect_client;
use getrich_integrations::nylas::{NylasClient, NylasSettings};
use getrich_integrations::web_push::load_web_push_vapid;
use getrich_server::auth::{AccountSessionStore, load_dev_account_verifier};
use getrich_server::config::{AppConfig, MailServices, env, listener_port};
use getrich_server::routes::build_router;
use getrich_server::state::{AppState, MailForegroundHub, NylasRuntime, PushRuntime};
use getrich_server::{mail_worker, public_mail};
use rand::RngCore;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, RwLock, watch};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    if std::env::args().any(|arg| arg == "--generate-deployment-secrets") {
        let mut key = [0u8; 32];
        rand::rng().fill_bytes(&mut key);
        println!("GETRICH_MASTER_KEY={}", URL_SAFE_NO_PAD.encode(key));
        for name in [
            "POSTGRES_PASSWORD",
            "GETRICH_MAIL_DB_PASSWORD",
            "GETRICH_WEBHOOK_DB_PASSWORD",
            "GETRICH_SYNC_DB_PASSWORD",
            "GETRICH_PIXEL_DB_PASSWORD",
        ] {
            rand::rng().fill_bytes(&mut key);
            println!("{name}={}", hex::encode(key));
        }
        return;
    }
    if std::env::args().any(|arg| arg == "--healthcheck") {
        let port = listener_port(
            env("FACAI_RUNTIME").ok().as_deref() == Some("docker"),
            env("FACAI_MAIL_PROVIDER").ok().as_deref() == Some("nylas"),
        )
        .unwrap_or_else(|error| {
            eprintln!("{error}");
            std::process::exit(1);
        });
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let ok =
            std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(2)).is_ok();
        std::process::exit(if ok { 0 } else { 1 });
    }

    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let config = match AppConfig::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };

    let mail_services = MailServices::from_env(&config).unwrap_or_else(|error| {
        eprintln!("{error}");
        std::process::exit(1);
    });

    let crypto = if config.is_docker()
        || env("FACAI_MASTER_KEY_FILE").is_ok()
        || env("FACAI_MASTER_KEY").is_ok()
    {
        match CredentialCrypto::from_env_or_file(
            env("FACAI_MASTER_KEY").ok().as_deref(),
            env("FACAI_MASTER_KEY_FILE").ok().as_deref(),
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
    } else {
        None
    };

    let need_db = (config.production_admin
        && (config.is_nylas_enabled() || config.frankfurter_defaults.is_some()))
        || (config.dev_mode && config.is_docker())
        || env("FACAI_TEST_DB_URL").is_ok();

    let pool = if need_db {
        if let Ok(url) = env("FACAI_TEST_DB_URL")
            && !url.trim().is_empty()
        {
            match open_url_pool(url.trim(), 5).await {
                Ok(p) => Some(p),
                Err(e) => {
                    eprintln!("Failed to open test database: {e}");
                    std::process::exit(1);
                }
            }
        } else {
            match open_role_pool(DbRole::App).await {
                Ok(p) => Some(p),
                Err(e) => {
                    eprintln!("Failed to open workspace database: {e}");
                    std::process::exit(1);
                }
            }
        }
    } else {
        None
    };

    let sessions = if config.production_admin {
        Some(Arc::new(AccountSessionStore::new(
            config.admin_verifier.clone(),
            config.admin_email.clone(),
            true,
            config.session_cookie_port(),
        )))
    } else if config.dev_mode && config.is_docker() {
        let verifier = load_dev_account_verifier().await;
        Some(Arc::new(AccountSessionStore::new(
            verifier,
            config.admin_email.clone(),
            false,
            config.session_cookie_port(),
        )))
    } else {
        None
    };

    let prefs_store = pool.clone().map(AccountMailPreferencesStore::new);
    let frankfurter_store = if !config.production_admin || config.frankfurter_defaults.is_some() {
        pool.clone().map(FrankfurterStore::new)
    } else {
        None
    };

    let push = if config.web_push_enabled
        && config.is_nylas_enabled()
        && config.local_mail_sync
        && let Some(ref p) = pool
    {
        match load_web_push_vapid(&config.web_push_vapid_file).await {
            Ok(vapid) => Some(Arc::new(PushRuntime {
                store: MailPushStore::new(p.clone()),
                vapid,
                foreground: Arc::new(MailForegroundHub::new()),
            })),
            Err(_) => {
                eprintln!("Web Push is disabled: check private VAPID configuration.");
                None
            }
        }
    } else {
        None
    };

    let nylas = if config.is_nylas_enabled() {
        let mut handle_secret = [0u8; 32];
        rand::rng().fill_bytes(&mut handle_secret);

        let (pg_store, managed_settings, archive) = if config.is_docker() {
            let settings = match NylasSettings::from_env() {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
            };
            let p = pool.clone().expect("docker nylas requires database");
            let pg = PostgresNylasStore::new(
                p.clone(),
                &settings.application_id,
                settings.region_str(),
                &settings.api_key,
                true,
            );
            let arch = MailArchiveStore::new(p);
            (Some(pg), Some(settings), Some(arch))
        } else {
            (None, None, None)
        };

        Some(Arc::new(NylasRuntime {
            client: NylasClient::new(),
            managed: config.is_docker(),
            write_enabled: config.write_enabled,
            tracking_available: mail_services.tracking
                || (config.mail_pixel_origin.is_some()
                    && std::env::var("GETRICH_MAIL_PIXEL_ORIGIN").is_err()
                    && std::env::var("FACAI_MAIL_PIXEL_ORIGIN").is_ok()),
            webhook_destination_id: config.webhook_destination_id.clone(),
            pg_store,
            managed_settings,
            archive,
            local_json_path: config.app_data_dir.join("nylas-config.json"),
            draft: Mutex::new(None),
            authorization: Mutex::new(None),
            op_lock: Mutex::new(()),
            handles: RwLock::new(HashMap::new()),
            handle_secret,
            picture_cache: Mutex::new(HashMap::new()),
        }))
    } else {
        None
    };

    let state = Arc::new(AppState {
        zernio_enabled: config.dev_mode && config.is_docker(),
        config: config.clone(),
        crypto,
        sessions,
        prefs_store,
        frankfurter_store,
        frankfurter_mem: Mutex::new(HashMap::new()),
        http_client: build_no_redirect_client(),
        nylas,
        push,
    });

    let foreground = state.push.as_ref().map(|push| Arc::clone(&push.foreground));
    let (stop, stop_rx) = watch::channel(false);

    let mut app = build_router(Arc::clone(&state));
    if mail_services.webhook {
        let router = public_mail::webhook::router_from_env(config.allowed_hosts.clone())
            .await
            .unwrap_or_else(|error| {
                eprintln!("{error}");
                std::process::exit(1);
            });
        app = app.merge(router);
    }
    if mail_services.tracking {
        let router = public_mail::pixel::router_from_env(
            config
                .mail_pixel_origin
                .as_deref()
                .expect("validated pixel origin"),
            &config.allowed_hosts,
        )
        .await
        .unwrap_or_else(|error| {
            eprintln!("{error}");
            std::process::exit(1);
        });
        app = app.merge(router);
    }
    let worker = if mail_services.sync {
        let settings = state
            .nylas
            .as_ref()
            .and_then(|nylas| nylas.managed_settings.clone())
            .expect("integrated mail worker requires managed settings");
        let pool = open_role_pool(DbRole::MailSyncWorker)
            .await
            .unwrap_or_else(|_| {
                eprintln!("Failed to open the isolated mail synchronization database role.");
                std::process::exit(1);
            });
        let destination = config.webhook_destination_id.clone();
        let mut stop_rx = stop_rx;
        Some(tokio::spawn(async move {
            let mut backoff = Duration::from_secs(1);
            while !*stop_rx.borrow() {
                let duration = std::time::Instant::now();
                if mail_worker::run(
                    pool.clone(),
                    settings.clone(),
                    destination.clone(),
                    stop_rx.clone(),
                )
                .await
                .is_err()
                {
                    // Existing job leases survive a crashed worker; HTTP stays online.
                    tracing::error!("Mail worker exited unexpectedly; retrying after backoff.");
                }
                if *stop_rx.borrow() {
                    break;
                }
                if duration.elapsed() >= Duration::from_secs(60) {
                    backoff = Duration::from_secs(1);
                }
                tokio::select! {
                    _ = stop_rx.changed() => {}
                    _ = tokio::time::sleep(backoff) => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }))
    } else {
        None
    };
    let dispatcher = getrich_server::mail_notifications::start(&state);
    let bind_ip = if config.is_docker() {
        [0, 0, 0, 0]
    } else {
        [127, 0, 0, 1]
    };
    let addr = SocketAddr::from((bind_ip, config.port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind listener");
    println!("搞钱办：http://{addr}/");

    let notify_stop = stop.clone();
    let server = axum::serve(listener, app).with_graceful_shutdown(async move {
        mail_worker::shutdown_signal().await;
        let _ = notify_stop.send(true);
        if let Some(hub) = foreground {
            hub.close().await;
        }
    });
    let result = server.await;
    let _ = stop.send(true);
    if let Some(dispatcher) = dispatcher {
        dispatcher.abort();
    }
    if let Some(worker) = worker {
        let _ = worker.await;
    }
    result.expect("serve app");
}
