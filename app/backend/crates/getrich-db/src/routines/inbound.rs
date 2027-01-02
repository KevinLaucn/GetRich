//! Only provider ingestion can supply the immutable navigation target.
//! Manual samples, webhook bodies and script results are never trusted links.
use super::*;
use crate::{
    notifications::{NewNotificationEvent, UnifiedNotificationStore},
    pool::DbError,
};
use getrich_core::task_contracts::{CreateTaskLinkInput, TaskLinkEntityType};
use serde_json::{Value, json};

fn owner(event: &NewNotificationEvent) -> Option<&str> {
    event
        .recipient_subject
        .strip_prefix(&event.workspace_scope)?
        .strip_prefix(':')
        .filter(|email| !email.is_empty())
}

fn input(event: &NewNotificationEvent, received: DateTime<Utc>) -> Value {
    json!({"name":event.sender_label.as_deref().unwrap_or_default(),
        "text":event.preview_snippet.as_deref().unwrap_or_default(),
        "sourceAccountId":event.source_account_id,"date":received.date_naive().to_string()})
}

pub async fn stage_mail(
    tx: &mut Tx<'_>,
    event: &NewNotificationEvent,
    workspace: Uuid,
    account: Uuid,
    message: Uuid,
    thread: Uuid,
    received_at: DateTime<Utc>,
) -> std::result::Result<(), DbError> {
    let Some(email) = owner(event).filter(|_| event.kind == "mail_new") else {
        return Ok(());
    };
    let mut data = input(event, received_at);
    data["subject"] = json!(event.title_label.as_deref().unwrap_or_default());
    data["senderEmail"] = json!(
        event.target_payload["senderEmail"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(320)
            .collect::<String>()
    );
    sqlx::query("SELECT facai.stage_routine_mail($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(workspace)
        .bind(email)
        .bind(&event.event_key)
        .bind(received_at)
        .bind(data)
        .bind(account)
        .bind(message)
        .bind(thread)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub async fn stage_chat(
    tx: &mut Tx<'_>,
    workspace: Option<Uuid>,
    email: &str,
    event_key: &str,
    received_at: DateTime<Utc>,
    mut data: Value,
    target: &Value,
) -> std::result::Result<(), sqlx::Error> {
    data["date"] = json!(received_at.date_naive().to_string());
    data["channel"] = target["channel"].clone();
    data["conversationId"] = target["conversationId"].clone();
    // Older Zernio accounts may not yet have a connection projection.
    sqlx::query(
        "SELECT facai.stage_routine_message(
        coalesce($1,(SELECT id FROM facai.workspaces WHERE slug='studio')),$2,'chat',$3,$4,$5,$6)",
    )
    .bind(workspace)
    .bind(email)
    .bind(event_key)
    .bind(received_at)
    .bind(data)
    .bind(target)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The inbox consumer deletes its row in the admission transaction. If it
/// wins the lock, the next statement sees and stops the newly created run.
pub(crate) async fn withdraw_chat(
    tx: &mut Tx<'_>,
    workspace: Uuid,
    connection: Uuid,
    keys: &[String],
) -> std::result::Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM facai.routine_inbox i USING facai.routines r
         WHERE i.rule_id=r.id AND r.workspace_id=$1 AND i.source='chat'
           AND i.target->>'connectionId'=$2 AND i.event_key=ANY($3)",
    )
    .bind(workspace)
    .bind(connection.to_string())
    .bind(keys)
    .execute(&mut **tx)
    .await?;
    let runs = sqlx::query_scalar::<_, Uuid>(
        "UPDATE facai.routine_runs SET status='failed',finished_at=coalesce(finished_at,now()),
             context='{}',source_target='{}'
         WHERE workspace_id=$1 AND source='chat' AND source_target->>'connectionId'=$2
           AND event_key=ANY($3) AND status<>'succeeded' RETURNING id",
    )
    .bind(workspace)
    .bind(connection.to_string())
    .bind(keys)
    .fetch_all(&mut **tx)
    .await?;
    if !runs.is_empty() {
        // A worker can no longer claim this step or publish an in-flight result.
        sqlx::query(
            "UPDATE facai.routine_step_runs SET status='failed',
             summary=CASE WHEN dispatch_state='ready' THEN '来源消息已撤回，已停止执行'
                          ELSE '来源消息已撤回，外部操作可能已执行，请核实结果' END
             WHERE run_id=ANY($1) AND status<>'succeeded'",
        )
        .bind(runs)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

fn uuid(target: &Value, key: &str) -> Option<Uuid> {
    target[key].as_str()?.parse().ok()
}

pub(super) fn source_link(source: &str, target: &Value) -> Option<CreateTaskLinkInput> {
    let (entity_type, entity, account, label) = match source {
        "mail" => (
            TaskLinkEntityType::MailThread,
            "threadId",
            "sourceAccountId",
            "来源邮件",
        ),
        "chat" => (
            TaskLinkEntityType::ChatConversation,
            "conversationId",
            "accountId",
            "来源会话",
        ),
        _ => return None,
    };
    Some(CreateTaskLinkInput {
        entity_type,
        entity_ref: target[entity]
            .as_str()
            .filter(|s| !s.trim().is_empty())?
            .into(),
        source_account_ref: Some(
            target["connectionId"]
                .as_str()
                .or_else(|| target["zernioFence"]["connectionId"].as_str())
                .or_else(|| target[account].as_str())?
                .into(),
        ),
        label: Some(label.into()),
        subtitle: None,
    })
}

impl TaskStore {
    pub(super) async fn source_current(
        &self,
        ws: Uuid,
        source: &str,
        target: &Value,
    ) -> Result<bool> {
        match source {
            "mail" => {
                let generation: Option<i32> =
                    sqlx::query_scalar("SELECT facai.routine_mail_generation($1,$2,$3)")
                        .bind(ws)
                        .bind(uuid(target, "accountId"))
                        .bind(uuid(target, "messageId"))
                        .fetch_one(self.pool())
                        .await?;
                Ok(generation.is_some_and(|g| target["authGeneration"] == g))
            }
            "chat" => {
                let checks = UnifiedNotificationStore::new(self.pool().clone());
                if let Some(fence) = target.get("zernioFence") {
                    let Some(revision) = uuid(fence, "revision") else {
                        return Ok(false);
                    };
                    let projection =
                        match (uuid(fence, "connectionId"), uuid(fence, "authGeneration")) {
                            (Some(id), Some(generation)) => Some((id, generation)),
                            (None, None) if fence.get("connectionId").is_none() => None,
                            _ => return Ok(false),
                        };
                    Ok(checks
                        .zernio_notification_current(
                            revision,
                            target["accountId"].as_str().unwrap_or_default(),
                            target["channel"].as_str().unwrap_or_default(),
                            projection,
                        )
                        .await?)
                } else if let (Some(id), Some(generation)) =
                    (uuid(target, "connectionId"), uuid(target, "authGeneration"))
                {
                    Ok(checks.chat_generation_current(id, generation).await?)
                } else {
                    Ok(false)
                }
            }
            "webhook" | "manual" | "schedule" => Ok(true),
            _ => Ok(false),
        }
    }

    pub async fn dispatch_routine_inbox(&self, allowed: impl Fn(&str) -> bool) -> Result<()> {
        let mut tx = self.pool().begin().await?;
        let rows = sqlx::query(
            "SELECT i.id AS inbox_id,r.id,r.workspace_id,r.account_subject,v.revision,v.definition,
            i.event_key,i.source,i.input,i.target FROM facai.routine_inbox i
            JOIN facai.routines r ON r.id=i.rule_id
            JOIN facai.routine_versions v ON v.rule_id=i.rule_id AND v.revision=i.revision
            ORDER BY i.created_at,i.id LIMIT 32 FOR UPDATE OF i SKIP LOCKED",
        )
        .fetch_all(&mut *tx)
        .await?;
        for row in rows {
            if allowed(row.try_get("account_subject")?) {
                self.admit(
                    &mut tx,
                    &row,
                    row.try_get("source")?,
                    row.try_get("event_key")?,
                    row.try_get("input")?,
                    Some(row.try_get("target")?),
                )
                .await?;
            }
            sqlx::query("DELETE FROM facai.routine_inbox WHERE id=$1")
                .bind(row.try_get::<Uuid, _>("inbox_id")?)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
