pub mod account;
pub mod agent;
pub mod chat;
mod chat_media;
pub mod codex;
pub mod commerce_integrations;
pub mod crm;
pub mod gmail;
pub mod google_translate;
mod integration_oauth;
pub mod integration_settings;
pub mod labels;
pub mod mail;
pub mod mail_conversations;
pub(crate) mod mail_drafts;
mod mail_scheduled;
mod mail_translation;
pub mod meta_auth;
mod meta_webhook;
mod routines;
pub mod shipping_integrations;
mod social_inbox;
mod social_webhook;
pub mod static_spa;
pub mod tasks;
pub(crate) mod threads;
mod vaultwarden;
pub mod webdav;
pub mod website_chat;
mod wechat_bot;
mod whatsapp;

use axum::extract::DefaultBodyLimit;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use getrich_core::contracts::ApiErrorResponse;
use std::sync::Arc;
use utoipa::OpenApi;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::openapi::GetRichApiDoc;
use crate::state::AppState;

pub fn json_ok<T: serde::Serialize>(status: StatusCode, payload: &T) -> Response {
    let mut res = (status, Json(payload)).into_response();
    apply_api_headers(res.headers_mut());
    res
}

pub fn json_error(status: StatusCode, error: &str) -> Response {
    let mut res = (status, Json(ApiErrorResponse::new(error))).into_response();
    apply_api_headers(res.headers_mut());
    res
}

pub fn json_error_retry_after(status: StatusCode, error: &str, retry_after: u64) -> Response {
    let mut res = (
        status,
        Json(ApiErrorResponse::with_retry_after(error, retry_after)),
    )
        .into_response();
    apply_api_headers(res.headers_mut());
    if let Ok(val) = HeaderValue::from_str(&retry_after.to_string()) {
        res.headers_mut().insert(header::RETRY_AFTER, val);
    }
    res
}

pub fn apply_api_headers(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
}

pub fn is_json_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
        .unwrap_or(false)
}

/// Documentation-only schema: the HTTP body is raw bytes, not a JSON array.
pub(crate) struct RawUploadBody;

impl utoipa::PartialSchema for RawUploadBody {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        use utoipa::openapi::{KnownFormat, ObjectBuilder, SchemaFormat, Type};
        ObjectBuilder::new()
            .schema_type(Type::String)
            .format(Some(SchemaFormat::KnownFormat(KnownFormat::Binary)))
            .into()
    }
}

impl utoipa::ToSchema for RawUploadBody {}

pub fn build_openapi_router(
    account_enabled: bool,
    mail_enabled: bool,
) -> OpenApiRouter<Arc<AppState>> {
    let mut router = OpenApiRouter::with_openapi(GetRichApiDoc::openapi())
        .routes(routes!(account::get_system_capabilities))
        // Keep the existing authenticated download's unavailable-account
        // response (503) even when account APIs are otherwise disabled.
        .routes(routes!(crm::crm_download_file))
        .routes(routes!(
            chat_media::guest_upload,
            chat_media::guest_download
        ))
        .merge(
            OpenApiRouter::new()
                .routes(routes!(website_chat::post_website_session))
                .layer(DefaultBodyLimit::max(website_chat::SESSION_BODY_LIMIT)),
        )
        .merge(
            OpenApiRouter::new()
                .routes(routes!(
                    website_chat::get_website_messages,
                    website_chat::post_website_message
                ))
                .layer(DefaultBodyLimit::max(website_chat::MESSAGE_BODY_LIMIT)),
        )
        .merge(
            OpenApiRouter::new()
                .routes(routes!(website_chat::post_website_mark_read))
                .routes(routes!(website_chat::post_website_heartbeat))
                .layer(DefaultBodyLimit::max(website_chat::HEARTBEAT_BODY_LIMIT)),
        );

    if account_enabled {
        router = router
            .routes(routes!(account::get_session))
            .routes(routes!(account::post_desktop_session_refresh))
            .routes(routes!(account::post_login))
            .routes(routes!(account::post_logout))
            .routes(routes!(
                mail_translation::get_preferences,
                mail_translation::put_preferences
            ))
            .routes(routes!(mail_translation::post_text))
            .routes(routes!(
                mail_translation::get_message,
                mail_translation::post_message
            ))
            .routes(routes!(
                account::get_preferences,
                account::patch_preferences
            ))
            .routes(routes!(integration_settings::get_zernio_status))
            .routes(routes!(wechat_bot::status))
            .routes(routes!(wechat_bot::bind))
            .routes(routes!(wechat_bot::poll))
            .routes(routes!(wechat_bot::cancel))
            .routes(routes!(wechat_bot::manage))
            .routes(routes!(integration_settings::get_lifecycle_list))
            .routes(routes!(vaultwarden::get_config, vaultwarden::put_config))
            .routes(routes!(vaultwarden::test_config))
            .routes(routes!(vaultwarden::unlock_config))
            .routes(routes!(vaultwarden::update_pin))
            .routes(routes!(integration_settings::patch_integration_enabled))
            .routes(routes!(
                gmail::get_gmail_integration,
                gmail::put_gmail_integration
            ))
            .routes(routes!(gmail::test_gmail_integration))
            .routes(routes!(gmail::authorize_gmail))
            .routes(routes!(
                integration_settings::get_zernio,
                integration_settings::put_zernio
            ))
            .routes(routes!(integration_settings::test_zernio))
            .routes(routes!(integration_settings::reveal_credential))
            .routes(routes!(
                google_translate::get_google_translate,
                google_translate::put_google_translate
            ))
            .routes(routes!(google_translate::test_google_translate))
            .routes(routes!(google_translate::translate_texts))
            .routes(routes!(
                commerce_integrations::get_amazon_sp_api,
                commerce_integrations::put_amazon_sp_api
            ))
            .routes(routes!(commerce_integrations::test_amazon_sp_api))
            .routes(routes!(
                commerce_integrations::get_amazon_ads,
                commerce_integrations::put_amazon_ads
            ))
            .routes(routes!(commerce_integrations::start_amazon_ads_oauth))
            .routes(routes!(commerce_integrations::verify_amazon_ads))
            .routes(routes!(commerce_integrations::disconnect_amazon_ads))
            .routes(routes!(
                commerce_integrations::get_etsy,
                commerce_integrations::put_etsy
            ))
            .routes(routes!(commerce_integrations::start_etsy_oauth))
            .routes(routes!(commerce_integrations::verify_etsy))
            .routes(routes!(commerce_integrations::disconnect_etsy))
            .routes(routes!(
                commerce_integrations::get_medusa,
                commerce_integrations::put_medusa
            ))
            .routes(routes!(commerce_integrations::test_medusa))
            .routes(routes!(
                shipping_integrations::get_fedex,
                shipping_integrations::put_fedex
            ))
            .routes(routes!(shipping_integrations::test_fedex))
            .routes(routes!(
                shipping_integrations::get_ups,
                shipping_integrations::put_ups
            ))
            .routes(routes!(shipping_integrations::test_ups))
            .routes(routes!(
                shipping_integrations::get_yuntu,
                shipping_integrations::put_yuntu
            ))
            .routes(routes!(shipping_integrations::test_yuntu))
            .routes(routes!(shipping_integrations::quote_shipping_rates))
            .routes(routes!(
                shipping_integrations::get_tools_settings,
                shipping_integrations::update_tools_settings
            ))
            .routes(routes!(shipping_integrations::quote_shipping_tool_rates));
        router = register_chat_routes(router)
            .routes(routes!(
                account::get_frankfurter,
                account::patch_frankfurter
            ))
            .routes(routes!(account::post_frankfurter_test))
            .routes(routes!(crm::crm_search_records))
            .routes(routes!(crm::crm_get_snapshot))
            .routes(routes!(crm::crm_import_snapshot))
            .routes(routes!(crm::crm_create_record))
            .routes(routes!(crm::crm_bulk_patch))
            .routes(routes!(
                crm::crm_get_detail,
                crm::crm_patch_record,
                crm::crm_delete_record
            ))
            .routes(routes!(crm::crm_list_contact_mail))
            .routes(routes!(crm::crm_list_address_mail))
            .routes(routes!(crm::crm_mail_participants))
            .routes(routes!(crm::crm_list_files))
            .routes(routes!(crm::crm_create_classification))
            .routes(routes!(
                crm::crm_update_classification,
                crm::crm_delete_classification
            ))
            .routes(routes!(crm::crm_reorder_classifications))
            .routes(routes!(crm::crm_save_sources))
            .routes(routes!(labels::list_labels, labels::create_label))
            .routes(routes!(labels::update_label, labels::delete_label))
            .routes(routes!(labels::reorder_labels))
            .routes(routes!(
                labels::list_label_assignments,
                labels::set_label_assignments
            ))
            .routes(routes!(crm::crm_lookup_identity))
            .routes(routes!(crm::crm_resolve_identities))
            .routes(routes!(crm::crm_link_identities))
            .routes(routes!(crm::crm_add_identity))
            .routes(routes!(crm::crm_remove_identity))
            .routes(routes!(crm::crm_set_primary_identity))
            .routes(routes!(crm::crm_list_tasks, crm::crm_create_task))
            .routes(routes!(crm::crm_patch_task, crm::crm_delete_task))
            .routes(routes!(crm::crm_delete_file))
            .merge(
                OpenApiRouter::new()
                    .routes(routes!(crm::crm_upload_file))
                    .layer(DefaultBodyLimit::max(crm::CRM_UPLOAD_BODY_LIMIT)),
            )
            .routes(routes!(
                account::get_push_status,
                account::post_push_subscribe,
                account::delete_push
            ))
            .routes(routes!(account::post_push_test))
            .routes(routes!(account::post_push_ack))
            .routes(routes!(account::post_notification_wait))
            .routes(routes!(account::post_notification_claim))
            .routes(routes!(account::get_push_foreground))
            .routes(routes!(tasks::list_tasks, tasks::create_task))
            .merge(
                OpenApiRouter::new()
                    .routes(routes!(routines::list, routines::save))
                    .routes(routes!(routines::history))
                    .routes(routes!(routines::preview))
                    .routes(routes!(routines::toggle))
                    .routes(routes!(routines::run))
                    .routes(routes!(routines::retry))
                    .routes(routes!(routines::rotate_key))
                    .layer(DefaultBodyLimit::max(256 * 1024)),
            )
            .routes(routes!(tasks::get_tasks_summary))
            .routes(routes!(tasks::batch_lookup_task_links))
            .routes(routes!(tasks::get_task, tasks::update_task))
            .routes(routes!(tasks::update_task_status))
            .routes(routes!(tasks::add_task_note))
            .routes(routes!(tasks::list_task_activities))
            .routes(routes!(tasks::add_task_link))
            .routes(routes!(tasks::remove_task_link))
            .routes(routes!(
                tasks::upsert_task_reminder,
                tasks::delete_task_reminder
            ))
            .routes(routes!(codex::get_status))
            .routes(routes!(codex::post_login))
            .routes(routes!(codex::post_login_cancel))
            .routes(routes!(codex::post_logout))
            .routes(routes!(codex::post_test))
            .routes(routes!(codex::get_models))
            .routes(routes!(codex::get_usage))
            .routes(routes!(agent::list_providers))
            .routes(routes!(agent::list_models))
            .routes(routes!(agent::get_preferences, agent::patch_preferences))
            .routes(routes!(agent::list_sessions, agent::create_session))
            .routes(routes!(agent::get_session, agent::delete_session))
            .routes(routes!(agent::list_messages))
            .routes(routes!(agent::start_run_stream))
            .routes(routes!(agent::cancel_run))
            .routes(routes!(agent::get_usage))
            .routes(routes!(
                webdav::get_webdav_settings,
                webdav::update_webdav_settings
            ))
            .routes(routes!(webdav::list_webdav_files))
            .merge(
                OpenApiRouter::new()
                    .routes(routes!(webdav::upload_webdav_file))
                    .layer(DefaultBodyLimit::max(webdav::WEBDAV_UPLOAD_BODY_LIMIT)),
            )
            .routes(routes!(webdav::download_webdav_file))
            .routes(routes!(webdav::create_webdav_folder))
            .routes(routes!(webdav::rename_webdav_entry))
            .routes(routes!(webdav::move_webdav_entry))
            .routes(routes!(webdav::delete_webdav_entries))
            .routes(routes!(
                webdav::list_webdav_credentials,
                webdav::create_webdav_credential
            ))
            .routes(routes!(webdav::reset_webdav_credential_password))
            .routes(routes!(webdav::reveal_webdav_credential_password))
            .routes(routes!(webdav::revoke_webdav_credential))
            .routes(routes!(webdav::list_webdav_activity));
    }

    if mail_enabled {
        router = router
            .routes(routes!(mail::get_accounts))
            .routes(routes!(mail::get_contact_picture))
            .routes(routes!(mail::get_inbox))
            .routes(routes!(mail::get_tracking))
            .routes(routes!(mail::get_desktop_sync))
            .routes(routes!(mail::get_thread))
            .routes(routes!(mail::get_thread_route))
            .routes(routes!(mail_drafts::list_drafts))
            .routes(routes!(mail_drafts::read_draft))
            .routes(routes!(mail_drafts::read_draft_version))
            .routes(routes!(mail_drafts::save_draft))
            .routes(routes!(mail_drafts::discard_draft))
            .routes(routes!(mail::get_message))
            .routes(routes!(mail::get_inline_image))
            .routes(routes!(mail::get_raw_message))
            .routes(routes!(mail::get_attachment))
            .routes(routes!(mail::get_unread_count))
            .routes(routes!(mail::get_total_count))
            .routes(routes!(mail::get_sidebar_counts))
            .routes(routes!(mail::get_notification_preview))
            .routes(routes!(mail::get_sync_status))
            .routes(routes!(mail::get_sync_status_batch))
            .routes(routes!(mail::post_sync_retry))
            .routes(routes!(mail::post_resync))
            .routes(routes!(mail::get_connection_check))
            .routes(routes!(mail::get_connection_details))
            .routes(routes!(mail::get_connection_test))
            .routes(routes!(mail::get_webhook_status))
            .routes(routes!(mail::get_health_summary))
            .routes(routes!(mail::get_aliases))
            .routes(routes!(mail::post_unread))
            .routes(routes!(mail::post_star))
            .routes(routes!(mail::post_archive))
            .routes(routes!(mail::post_spam))
            .routes(routes!(mail::post_trash))
            .routes(routes!(mail::get_mutation_status))
            .merge(
                OpenApiRouter::new()
                    .routes(routes!(mail::post_stage_draft_attachment))
                    .layer(DefaultBodyLimit::max(
                        getrich_core::contracts::MAIL_SEND_MAX_RAW_BYTES + 64 * 1024,
                    )),
            )
            .routes(routes!(mail::post_stage_draft_attachment_from_message))
            .routes(routes!(mail::get_list_draft_attachments))
            .routes(routes!(mail::delete_stage_draft_attachment))
            .merge(
                OpenApiRouter::new()
                    .routes(routes!(mail::post_send))
                    .layer(DefaultBodyLimit::max(mail::MAX_MAIL_SEND_BYTES)),
            )
            .routes(routes!(mail::get_send_status))
            .routes(routes!(mail::get_send_history))
            .routes(routes!(mail_scheduled::list, mail_scheduled::change))
            .routes(routes!(mail::post_send_cancel))
            .routes(routes!(mail::post_send_release))
            .routes(routes!(mail::post_sender_name))
            .routes(routes!(mail::post_signature))
            .routes(routes!(mail::post_sender_defaults))
            .routes(routes!(mail::post_disconnect))
            .routes(routes!(mail_conversations::get_conversation_meta))
            .routes(routes!(mail_conversations::search_conversations_for_merge))
            .routes(routes!(mail_conversations::post_merge_conversations))
            .routes(routes!(mail_conversations::post_unlink_thread))
            .routes(routes!(mail_conversations::post_split_conversation))
            .routes(routes!(mail_conversations::patch_conversation_subject));
    }

    router
}

// Keep chat route registration in a separate stack frame in debug builds.
fn register_chat_routes(router: OpenApiRouter<Arc<AppState>>) -> OpenApiRouter<Arc<AppState>> {
    router
        .routes(routes!(
            social_inbox::get_configuration,
            social_inbox::put_configuration
        ))
        .routes(routes!(social_inbox::patch_channel_configuration))
        .routes(routes!(social_inbox::get_inbox))
        .routes(routes!(social_inbox::post_inbox_page))
        .routes(routes!(social_inbox::post_messages))
        .routes(routes!(social_inbox::post_reply))
        .routes(routes!(social_inbox::get_webhook_status))
        .routes(routes!(chat::get_connections))
        .routes(routes!(chat::put_native_website))
        .routes(routes!(chat::post_native_website_mark_read))
        .routes(routes!(chat::post_connection_mark_read))
        .routes(routes!(chat::post_connection_changes))
        .routes(routes!(chat::get_connection_capabilities))
        .routes(routes!(chat::post_connection_conversations))
        .routes(routes!(chat::post_connection_star))
        .routes(routes!(chat::post_connection_messages))
        .routes(routes!(chat::post_connection_participant))
        .routes(routes!(chat::post_connection_send))
        .routes(routes!(chat_media::upload))
        .routes(routes!(chat_media::download))
        .routes(routes!(chat::post_connection_send_intent))
        .routes(routes!(chat::post_connection_resolve_send_intent))
        .routes(routes!(
            meta_auth::get_meta_facebook_config,
            meta_auth::put_meta_facebook_config
        ))
        .routes(routes!(meta_auth::start_meta_facebook_oauth))
        .routes(routes!(
            meta_auth::get_facebook_webhook,
            meta_auth::configure_facebook_webhook
        ))
        .routes(routes!(
            meta_auth::get_meta_instagram_config,
            meta_auth::put_meta_instagram_config
        ))
        .routes(routes!(meta_auth::start_meta_instagram_oauth))
        .routes(routes!(threads::configuration, threads::configure))
        .routes(routes!(threads::start))
        .routes(routes!(threads::refresh))
        .routes(routes!(whatsapp::configuration, whatsapp::configure))
        .routes(routes!(whatsapp::verify))
        .routes(routes!(whatsapp::templates::list))
        .routes(routes!(whatsapp::templates::create))
        .routes(routes!(whatsapp::templates::send))
        .routes(routes!(whatsapp::templates::reconcile))
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let account_enabled = state.sessions.as_ref().is_some_and(|s| s.is_configured());
    let mail_enabled =
        state.config.is_mail_enabled() || state.mail.is_some() || state.gmail_store.is_some();
    let (router, _openapi) = build_openapi_router(account_enabled, mail_enabled).split_for_parts();

    router
        .route(
            commerce_integrations::AMAZON_ADS_CALLBACK_PATH,
            axum::routing::get(commerce_integrations::amazon_ads_oauth_callback),
        )
        .route(
            commerce_integrations::ETSY_CALLBACK_PATH,
            axum::routing::get(commerce_integrations::etsy_oauth_callback),
        )
        .route(
            gmail::GMAIL_CALLBACK_PATH,
            axum::routing::get(gmail::gmail_oauth_callback),
        )
        .route(
            meta_auth::META_FB_CALLBACK_PATH,
            axum::routing::get(meta_auth::meta_facebook_oauth_callback),
        )
        .route(
            meta_auth::META_IG_CALLBACK_PATH,
            axum::routing::get(meta_auth::meta_instagram_oauth_callback),
        )
        .route(threads::CALLBACK, axum::routing::get(threads::callback))
        .merge(
            Router::new()
                .route(
                    "/dav",
                    axum::routing::any(crate::webdav_dav::handle_dav_request),
                )
                .route(
                    "/dav/",
                    axum::routing::any(crate::webdav_dav::handle_dav_request),
                )
                .route(
                    "/dav/{*path}",
                    axum::routing::any(crate::webdav_dav::handle_dav_request),
                )
                .layer(DefaultBodyLimit::max(webdav::WEBDAV_UPLOAD_BODY_LIMIT)),
        )
        .merge(social_webhook::router())
        .merge(meta_webhook::router())
        .merge(routines::webhooks())
        .merge(whatsapp::router())
        // Fallback: API 404 or SPA/Static
        .fallback(static_spa::handle_request)
        .with_state(state)
}
