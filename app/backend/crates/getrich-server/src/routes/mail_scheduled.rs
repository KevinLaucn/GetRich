use super::{json_error, json_ok, mail};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use chrono::DateTime;
use getrich_core::contracts::{
    AccountQuery, MailSendKind, ScheduledMailItem, ScheduledMailList, ScheduledMailQuery,
    scheduled_send::{Change, ScheduledSendChange},
};
use getrich_db::jobs::{BackgroundJobQueue, scheduled::PAGE_SIZE};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use utoipa::ToSchema;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    subject: String,
    to: Vec<String>,
    kind: MailSendKind,
    file_count: u32,
}

#[derive(Serialize, ToSchema)]
pub struct ScheduledSendChanged {
    pub ok: bool,
}

fn unavailable() -> Response {
    json_error(StatusCode::SERVICE_UNAVAILABLE, "mail_send_queue_failed")
}

fn invalid() -> Response {
    json_error(StatusCode::BAD_REQUEST, "invalid_mail_input")
}

async fn authorized(
    state: &AppState,
    headers: &HeaderMap,
    uri: &Uri,
    method: &str,
    account: &str,
) -> Result<(BackgroundJobQueue, String, bool), Response> {
    let (runtime, cfg, session) =
        mail::guard_mail_request_with_session(state, headers, method, uri).await?;
    let owner = mail::mail_send_owner_scope(state, session.as_ref())?;
    if !getrich_core::validation::is_opaque_id(account) {
        return Err(invalid());
    }
    let not_found = || json_error(StatusCode::NOT_FOUND, "not_found");
    let sender = cfg
        .accounts
        .iter()
        .find(|s| {
            mail::account_opaque_id(state.crypto.as_ref(), &runtime, &cfg.app_id, &s.grant_id)
                == account
        })
        .ok_or_else(not_found)?;
    let (_, id, _, status, _, generation) = state
        .gmail_store
        .as_ref()
        .ok_or_else(unavailable)?
        .resolve_account_identity(&sender.grant_id)
        .await
        .map_err(|_| unavailable())?
        .filter(|identity| identity.1 == sender.account_id)
        .ok_or_else(not_found)?;
    let scope = crate::gmail_mail_ops::schedule_scope(
        state.crypto.as_ref().ok_or_else(unavailable)?,
        &owner,
        &cfg.app_id,
        cfg.region,
        &sender.grant_id,
        id,
        generation,
    );
    let queue = mail::mail_send_queue(runtime.archive.as_ref().ok_or_else(unavailable)?)?;
    Ok((queue, scope, cfg.enabled && status == "active"))
}

#[utoipa::path(get, path="/api/mail/scheduled", operation_id="mailScheduledList",
    params(ScheduledMailQuery),
    responses((status=200, description="Pending scheduled mail for this owner and mailbox", body=ScheduledMailList))
)]
pub async fn list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<ScheduledMailQuery>,
) -> Response {
    let (queue, scope, _) = match authorized(&state, &headers, &uri, "GET", &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let after = match q.cursor {
        None => None,
        Some(s) => {
            let Some((time, id)) =
                s.split_once(':')
                    .filter(|_| s.len() <= 100)
                    .and_then(|(t, id)| {
                        Some((
                            DateTime::from_timestamp_micros(t.parse().ok()?)?,
                            id.parse().ok()?,
                        ))
                    })
            else {
                return invalid();
            };
            Some((time, id))
        }
    };
    let Ok(rows) = queue.scheduled_sends("mail.send", &scope, after).await else {
        return unavailable();
    };
    let next_cursor = (rows.len() > PAGE_SIZE).then(|| {
        let last = &rows[PAGE_SIZE - 1];
        format!("{}:{}", last.next_run_at.timestamp_micros(), last.id)
    });
    let mut items = Vec::new();
    for row in rows.into_iter().take(PAGE_SIZE) {
        let Ok(summary) = serde_json::from_value::<Summary>(row.summary) else {
            return unavailable();
        };
        items.push(ScheduledMailItem {
            job_id: row.id.to_string(),
            request_key: row.dedupe_key,
            revision: row.revision,
            scheduled_at: row.next_run_at.to_rfc3339(),
            subject: summary.subject,
            to: summary.to,
            kind: summary.kind,
            file_count: summary.file_count,
        });
    }
    json_ok(StatusCode::OK, &ScheduledMailList { items, next_cursor })
}

#[utoipa::path(post, path="/api/mail/scheduled", operation_id="mailScheduledChange",
    params(AccountQuery), request_body=ScheduledSendChange,
    responses((status=200, description="Applied to the original pending job", body=ScheduledSendChanged))
)]
pub async fn change(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<AccountQuery>,
    body: Bytes,
) -> Response {
    let (queue, scope, writable) =
        match authorized(&state, &headers, &uri, "POST", &q.account).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let request = match mail::parse_mail_body::<ScheduledSendChange>(
        &headers,
        &body,
        4096,
        "invalid_mail_input",
    ) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Ok(now) = queue.database_time().await else {
        return unavailable();
    };
    let Some((id, revision, action)) = request.validated(now) else {
        return invalid();
    };
    if !writable && !matches!(action, Change::Cancel) {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    }
    match queue
        .change_scheduled_send("mail.send", &scope, id, revision, action)
        .await
    {
        Ok(true) => json_ok(StatusCode::OK, &ScheduledSendChanged { ok: true }),
        Ok(false) => json_error(StatusCode::CONFLICT, "mail_send_conflict"),
        Err(_) => unavailable(),
    }
}
