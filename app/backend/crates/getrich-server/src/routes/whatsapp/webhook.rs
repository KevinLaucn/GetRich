use super::*;
use axum::{Router, extract::DefaultBodyLimit, response::IntoResponse, routing::get};
use getrich_integrations::meta::webhook::{verify_meta_challenge, verify_meta_signature};

pub(crate) fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route(WEBHOOK, get(challenge).post(receive))
        // Meta documents up to 3 MB for a WhatsApp webhook batch.
        .layer(DefaultBodyLimit::max(3 * 1024 * 1024))
}

#[derive(Deserialize)]
struct Challenge {
    #[serde(rename = "hub.mode")]
    mode: Option<String>,
    #[serde(rename = "hub.verify_token")]
    token: Option<String>,
    #[serde(rename = "hub.challenge")]
    challenge: Option<String>,
}
async fn challenge(
    State(state): State<Arc<AppState>>,
    Query(q): Query<Challenge>,
) -> Result<Response, Response> {
    let admin = state.integrations.as_ref().ok_or_else(unavailable)?;
    let (_, cfg) = read(admin).await?;
    let code = verify_meta_challenge(
        q.mode.as_deref(),
        q.token.as_deref(),
        q.challenge.as_deref(),
        &cfg.verify_token,
    )
    .ok_or_else(|| StatusCode::FORBIDDEN.into_response())?;
    Ok(code.to_owned().into_response())
}

async fn receive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    raw: Bytes,
) -> Result<StatusCode, StatusCode> {
    let admin = state
        .integrations
        .as_ref()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let (revision, cfg) = read(admin)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let revision = revision.ok_or(StatusCode::UNAUTHORIZED)?;
    let mut signatures = headers.get_all("x-hub-signature-256").iter();
    if !cfg.enabled
        || !cfg.verified
        || cfg.app_secret.is_empty()
        || !verify_meta_signature(
            &cfg.app_secret,
            signatures.next().and_then(|v| v.to_str().ok()),
            &raw,
        )
        || signatures.next().is_some()
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let events = whatsapp::parse_events(&raw, &cfg.waba_id, &cfg.phone_id)
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    if !events.is_empty() {
        let conn = binding(admin, &cfg)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
        crate::chat::inbound::process_normalized_events(
            &state,
            TAG,
            cfg.webhook_generation,
            Some(revision),
            true,
            &[conn],
            events,
        )
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    }
    Ok(StatusCode::OK)
}
