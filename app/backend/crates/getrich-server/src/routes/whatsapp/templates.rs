use super::*;
use getrich_core::chat::MessageDeliveryStatus;
use getrich_integrations::whatsapp::{Template, render_template, template_create};

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WhatsAppTemplatePageRequest {
    expected_revision: Uuid,
    after: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WhatsAppTemplate {
    id: String,
    name: String,
    language: String,
    category: String,
    status: String,
    reason: Option<String>,
    body: String,
    parameters: Option<usize>,
}
impl From<Template> for WhatsAppTemplate {
    fn from(t: Template) -> Self {
        Self {
            id: t.id,
            name: t.name,
            language: t.language,
            category: t.category,
            status: t.status,
            reason: t.reason,
            body: t.body,
            parameters: t.parameters,
        }
    }
}
#[derive(Serialize, ToSchema)]
pub struct WhatsAppTemplatePage {
    items: Vec<WhatsAppTemplate>,
    after: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WhatsAppTemplateCreate {
    expected_revision: Uuid,
    name: String,
    language: String,
    category: String,
    body: String,
    examples: Vec<String>,
}
#[derive(Serialize, ToSchema)]
pub struct WhatsAppTemplateCreated {
    id: String,
    status: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WhatsAppTemplateSend {
    expected_revision: Uuid,
    request_id: Uuid,
    id: String,
    name: String,
    language: String,
    body: String,
    values: Vec<String>,
    confirmed: bool,
    after: Option<String>,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WhatsAppTemplateReceipt {
    delivery_status: MessageDeliveryStatus,
}

pub(super) async fn active(
    admin: &IntegrationAdministration,
    expected: Uuid,
) -> Result<(Settings, ChannelConnection), Response> {
    let (revision, cfg) = read(admin).await?;
    if revision != Some(expected) {
        return Err(changed());
    }
    if !cfg.enabled || !cfg.verified {
        return Err(json_error(StatusCode::CONFLICT, "integration_disabled"));
    }
    let conn = binding(admin, &cfg)
        .await?
        .ok_or_else(|| problem(Error::Unauthorized))?;
    Ok((cfg, conn))
}

pub(super) async fn graph_result<T>(
    state: &AppState,
    conn: &ChannelConnection,
    rev: Uuid,
    result: Result<T, Error>,
) -> Result<T, Response> {
    if let Err(error @ (Error::Unauthorized | Error::Conflict("whatsapp_phone_missing"))) = &result
    {
        crate::chat::meta_lifecycle::record_meta_request_error(state, conn, Some(rev), error).await;
    }
    result.map_err(problem)
}

#[utoipa::path(post,path="/api/account/integrations/meta/whatsapp/templates/list",operation_id="listWhatsappTemplates",request_body=WhatsAppTemplatePageRequest,tag="integrations",responses((status=200,body=WhatsAppTemplatePage)))]
pub async fn list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Response, Response> {
    let (admin, _) = require_admin(&state, &headers, "POST", &uri).await?;
    let req: WhatsAppTemplatePageRequest =
        parse_json_body(&headers, &body, 8192).map_err(|_| invalid())?;
    let (cfg, conn) = active(admin, req.expected_revision).await?;
    let http = meta_http_client().map_err(|_| unavailable())?;
    let result = Cloud::new(&http, &cfg.access_token)
        .templates(&cfg.waba_id, req.after.as_deref())
        .await;
    let (items, after) = graph_result(&state, &conn, req.expected_revision, result).await?;
    active(admin, req.expected_revision).await?;
    Ok(json_ok(
        StatusCode::OK,
        &WhatsAppTemplatePage {
            items: items.into_iter().map(Into::into).collect(),
            after,
        },
    ))
}

#[utoipa::path(post,path="/api/account/integrations/meta/whatsapp/templates",operation_id="createWhatsappTemplate",request_body=WhatsAppTemplateCreate,tag="integrations",responses((status=200,body=WhatsAppTemplateCreated)))]
pub async fn create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Response, Response> {
    let (admin, _) = require_admin(&state, &headers, "POST", &uri).await?;
    let req: WhatsAppTemplateCreate =
        parse_json_body(&headers, &body, 16384).map_err(|_| invalid())?;
    let payload = template_create(
        &req.name,
        &req.language,
        &req.category,
        &req.body,
        &req.examples,
    )
    .map_err(|_| invalid())?;
    let _guard = admin.meta_write.lock().await;
    let (cfg, conn) = active(admin, req.expected_revision).await?;
    let http = meta_http_client().map_err(|_| unavailable())?;
    let result = Cloud::new(&http, &cfg.access_token)
        .create_template(&cfg.waba_id, &payload)
        .await;
    let (id, status) = graph_result(&state, &conn, req.expected_revision, result).await?;
    Ok(json_ok(
        StatusCode::OK,
        &WhatsAppTemplateCreated { id, status },
    ))
}

#[utoipa::path(post,path="/api/account/integrations/meta/whatsapp/templates/send",operation_id="sendWhatsappTemplate",request_body=WhatsAppTemplateSend,tag="integrations",responses((status=200,body=WhatsAppTemplateReceipt)))]
pub async fn send(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Response, Response> {
    let (admin, _) = require_admin(&state, &headers, "POST", &uri).await?;
    let req: WhatsAppTemplateSend =
        parse_json_body(&headers, &body, 16384).map_err(|_| invalid())?;
    if !req.confirmed || req.request_id.is_nil() {
        return Err(invalid());
    }
    let (conn, cfg, payload, preview) = prepare(&state, admin, &req).await?;
    let receipt = crate::chat::whatsapp::send_template(
        &state,
        &conn,
        &cfg.test_recipient,
        req.request_id,
        &preview,
        &payload,
        req.expected_revision,
    )
    .await
    .map_err(problem)?;
    Ok(json_ok(
        StatusCode::OK,
        &WhatsAppTemplateReceipt {
            delivery_status: receipt.delivery_status,
        },
    ))
}

async fn prepare(
    state: &AppState,
    admin: &IntegrationAdministration,
    req: &WhatsAppTemplateSend,
) -> Result<(ChannelConnection, Settings, serde_json::Value, String), Response> {
    if req.request_id.is_nil()
        || !whatsapp::valid_id(&req.id)
        || req.name.is_empty()
        || req.name.len() > 512
    {
        return Err(invalid());
    }
    let (cfg, conn) = active(admin, req.expected_revision).await?;
    if !whatsapp::valid_id(&cfg.test_recipient) || !whatsapp::valid_recipient(&cfg.test_recipient) {
        return Err(invalid());
    }
    let http = meta_http_client().map_err(|_| unavailable())?;
    // Never trust a cached approval or accept an arbitrary template payload from the client.
    let result = Cloud::new(&http, &cfg.access_token)
        .find_template_at(&cfg.waba_id, &req.name, &req.id, req.after.as_deref())
        .await;
    let template = graph_result(state, &conn, req.expected_revision, result).await?;
    let unavailable_template = || json_error(StatusCode::CONFLICT, "whatsapp_template_changed");
    let selected = template
        .as_ref()
        .filter(|t| t.language == req.language && t.body == req.body)
        .ok_or_else(unavailable_template)?;
    let (payload, preview) =
        render_template(selected, &req.values).map_err(|error| match error {
            Error::InvalidTarget => {
                json_error(StatusCode::BAD_REQUEST, "whatsapp_template_parameters")
            }
            Error::Conflict("whatsapp_template_changed") => unavailable_template(),
            other => problem(other),
        })?;
    Ok((conn, cfg, payload, preview))
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WhatsAppReconcileRequest {
    message: WhatsAppTemplateSend,
    resolution: Option<String>,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WhatsAppReconcileResult {
    unresolved_request_id: Option<Uuid>,
    request_status: Option<String>,
}

#[utoipa::path(post,path="/api/account/integrations/meta/whatsapp/templates/reconcile",operation_id="reconcileWhatsappTemplate",request_body=WhatsAppReconcileRequest,tag="integrations",responses((status=200,body=WhatsAppReconcileResult)))]
pub async fn reconcile(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Response, Response> {
    let (admin, _) = require_admin(&state, &headers, "POST", &uri).await?;
    let req: WhatsAppReconcileRequest =
        parse_json_body(&headers, &body, 16384).map_err(|_| invalid())?;
    let msg = req.message;
    // Reconciliation is local. A later pause, edit or removal of the upstream
    // template must not prevent reviewing an earlier submit of the same payload.
    if msg.request_id.is_nil() || !whatsapp::valid_id(&msg.id) {
        return Err(invalid());
    }
    let payload = whatsapp::template_identity(&msg.name, &msg.language, &msg.values)
        .map_err(|_| invalid())?;
    let (cfg, conn) = active(admin, msg.expected_revision).await?;
    if let Some(resolution) = req.resolution {
        if !msg.confirmed
            || !matches!(
                resolution.as_str(),
                "user_confirmed_sent" | "user_confirmed_not_sent"
            )
        {
            return Err(invalid());
        }
        crate::chat::whatsapp::resolve_template(
            &state,
            &conn,
            &cfg.test_recipient,
            &payload,
            msg.expected_revision,
            msg.request_id,
            &resolution,
        )
        .await
        .map_err(problem)?;
    }
    let (unresolved_request_id, request_status) = crate::chat::whatsapp::template_status(
        &state,
        &conn,
        &cfg.test_recipient,
        &payload,
        msg.expected_revision,
        msg.request_id,
    )
    .await
    .map_err(problem)?;
    Ok(json_ok(
        StatusCode::OK,
        &WhatsAppReconcileResult {
            unresolved_request_id,
            request_status,
        },
    ))
}
