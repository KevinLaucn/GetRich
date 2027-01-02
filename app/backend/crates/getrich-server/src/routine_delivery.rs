//! Delivery is deliberately limited to a new, plain-text email or a reply to
//! the provider-owned conversation that triggered this run.
use crate::{
    chat::service::{ChatCoreService, ReplyTarget},
    gmail_mail_ops::{
        GmailSendEnqueueContext, enqueue_gmail_send, load_gmail_settings,
        resolve_gmail_account_by_opaque_id,
    },
    notifications::mail_send_owner_scope,
    routes::{
        chat::{valid_reply_text, valid_thread_key},
        mail_drafts::text_to_provider,
    },
    state::AppState,
};
use getrich_core::{
    chat::{ChannelConnection, ChatCoreError, ChatProviderKind},
    contracts::{MailSendKind, MailSendRecipient, MailSendRequest},
    routines::{ActionError, ActionRequest, RoutineAction},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

fn rejected(message: &str) -> ActionError {
    ActionError::Rejected(message.into())
}

pub(crate) async fn deliver(
    state: &AppState,
    request: &ActionRequest,
) -> Result<Value, ActionError> {
    if !state.sessions.as_ref().is_some_and(|sessions| {
        sessions.allows_account(&request.account) && sessions.is_super_admin(&request.account)
    }) {
        return Err(rejected("仅管理员可执行发送操作"));
    }
    let workspace = state
        .tasks
        .as_ref()
        .ok_or_else(|| rejected("任务服务不可用"))?
        .resolve_workspace_id(&request.account)
        .await
        .map_err(|_| rejected("无法核实工作区"))?;
    if workspace != request.workspace_id || request.step_id.get_version_num() != 4 {
        return Err(rejected("发送任务的工作区或步骤无效"));
    }
    match &request.action {
        RoutineAction::SendMail {
            mail_account_id,
            to,
            subject,
            body,
        } => {
            let mail = new_mail(request.step_id, to, subject, body)?;
            enqueue_mail(state, request, mail_account_id, &mail).await
        }
        RoutineAction::ReplyChat { body } => reply(state, request, body).await,
        RoutineAction::Http { .. } | RoutineAction::AiAgent { .. } => {
            Err(rejected("不支持该发送操作"))
        }
    }
}

fn new_mail(
    step: Uuid,
    to: &str,
    subject: &str,
    body: &str,
) -> Result<MailSendRequest, ActionError> {
    let mail = MailSendRequest {
        kind: MailSendKind::New,
        request_key: step.to_string(),
        to: vec![MailSendRecipient {
            email: to.trim().into(),
            name: None,
        }],
        subject: subject.into(),
        body: text_to_provider(&body.replace("\r\n", "\n").replace('\r', "\n")),
        cc: None,
        bcc: None,
        from_email: None,
        thread: None,
        message: None,
        tracking: None,
        delay_seconds: None,
        scheduled_at: None,
        archive_after_send: None,
        files: None,
        staged_attachments: None,
        draft: None,
    };
    if !mail.is_valid() || subject.trim().is_empty() || body.trim().is_empty() {
        return Err(rejected("请检查收件地址、邮件主题和正文"));
    }
    Ok(mail)
}

async fn enqueue_mail(
    state: &AppState,
    request: &ActionRequest,
    mailbox: &str,
    mail: &MailSendRequest,
) -> Result<Value, ActionError> {
    let (Some(crypto), Some(_)) = (
        state.crypto.as_ref(),
        state.mail.as_ref().and_then(|m| m.archive.as_ref()),
    ) else {
        return Err(rejected("邮件服务不可用"));
    };
    let (account, _, _) = resolve_gmail_account_by_opaque_id(state, mailbox)
        .await
        .map_err(|_| rejected("无法核实发件账号"))?
        .filter(|(a, ws, id)| *ws == request.workspace_id && a.account_id == *id)
        .ok_or_else(|| rejected("发件账号已断开或不属于当前工作区"))?;
    let (_, settings) = load_gmail_settings(state).map_err(|_| rejected("邮件服务未启用"))?;
    let owner = mail_send_owner_scope(crypto, &request.account);
    let digest = hex::encode(Sha256::digest(
        serde_json::to_vec(mail).map_err(|_| rejected("无效的邮件内容"))?,
    ));
    let (job, _) = enqueue_gmail_send(
        state,
        &account,
        mail,
        GmailSendEnqueueContext {
            owner_scope: &owner,
            app_id: &settings.client_id,
            region: "google",
            intent_digest: &digest,
            external_thread_id: None,
            reply_external_message_id: None,
            undo_seconds: 5,
        },
    )
    .await
    .map_err(mail_error)?;
    Ok(json!({"status":"queued", "jobId":job.id}))
}

fn mail_error(code: &str) -> ActionError {
    match code {
        // A failed acknowledgement can follow a committed queue insert.
        "database_unavailable" | "mail_send_conflict" => {
            ActionError::Uncertain("无法确认邮件是否已入队，请核对发件记录".into())
        }
        "provider_auth" | "mail_not_connected" | "identity_changed_reauth_required" => {
            rejected("发件账号授权已变化，请重新检查连接")
        }
        _ => rejected("邮件未入队，请检查发件账号和邮件内容"),
    }
}

struct Destination<'a> {
    id: Uuid,
    generation: Uuid,
    revision: Option<Uuid>,
    thread: &'a str,
}

fn destination<'a>(source: &str, target: &'a Value) -> Option<Destination<'a>> {
    if source != "chat" {
        return None;
    }
    // Legacy unprojected Zernio events lack a generation. Never infer one from
    // a current binding: that could deliver a delayed reply to a new account.
    let (binding, revision) = match target.get("zernioFence") {
        Some(fence) => (fence, Some(fence["revision"].as_str()?.parse().ok()?)),
        None => (target, None),
    };
    Some(Destination {
        id: binding["connectionId"].as_str()?.parse().ok()?,
        generation: binding["authGeneration"].as_str()?.parse().ok()?,
        revision,
        thread: target["conversationId"]
            .as_str()
            .filter(|s| valid_thread_key(s))?,
    })
}

fn matches_connection(
    request: &ActionRequest,
    to: &Destination<'_>,
    connection: &ChannelConnection,
) -> bool {
    let target = &request.target;
    connection.workspace_id == request.workspace_id
        && connection.connection_id == to.id
        && connection.auth_generation == to.generation
        && connection
            .account_subject
            .as_ref()
            .is_none_or(|owner| owner == &request.account)
        && connection.enabled
        && target["accountId"] == connection.provider_account_id
        && target["channel"] == connection.channel.as_str()
        && if target.get("zernioFence").is_some() {
            connection.provider == ChatProviderKind::Zernio
        } else {
            connection.provider != ChatProviderKind::Zernio
                && target["provider"] == connection.provider.as_str()
        }
}

async fn reply(
    state: &AppState,
    request: &ActionRequest,
    body: &str,
) -> Result<Value, ActionError> {
    if !valid_reply_text(body) {
        return Err(rejected("回复内容无效或过长"));
    }
    let to = destination(&request.source, &request.target)
        .ok_or_else(|| rejected("仅支持回复触发本次运行的已绑定会话"))?;
    let service = ChatCoreService::new(state);
    let connection = service
        .get_connection(to.id)
        .await
        .map_err(|_| rejected("来源会话连接不可用"))?;
    if !matches_connection(request, &to, &connection) {
        return Err(rejected("来源会话账号或授权已变化"));
    }
    // Chat Core verifies both values again under the provider writer lock.
    let receipt = service
        .send_message(
            ReplyTarget {
                connection_id: to.id,
                expected: (
                    to.generation,
                    to.revision.unwrap_or(connection.configuration_revision),
                ),
                external_thread_key: to.thread,
            },
            body.trim(),
            None,
            None,
            &request.step_id.to_string(),
        )
        .await
        .map_err(chat_error)?;
    Ok(json!({"status":"submitted", "messageId":receipt.external_message_id}))
}

fn chat_error(error: ChatCoreError) -> ActionError {
    if !error.is_definitely_not_sent() {
        ActionError::Uncertain("无法确认回复是否已发送，请核对会话记录".into())
    } else if matches!(error, ChatCoreError::ReplyWindowClosed) {
        rejected("渠道回复窗口已关闭")
    } else {
        rejected("回复未发送，请检查渠道授权和会话状态")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use getrich_core::chat::{
        AuthorizationState, ChatChannel, ConnectionState, chat_provider_policy,
    };

    #[test]
    fn email_is_one_plain_text_message_with_a_stable_key() {
        let step = Uuid::new_v4();
        let build = || new_mail(step, "a@example.test", "Hello", "<img> &\r\nbody").unwrap();
        let mail = build();
        assert_eq!(mail.request_key, step.to_string());
        assert_eq!(mail.request_key, build().request_key);
        assert_eq!(mail.body, "&lt;img&gt; &amp;<br>body");
        assert_eq!(mail.to.len(), 1);
        assert!(new_mail(step, "a@example.test,b@example.test", "Hi", "Text").is_err());
        assert!(new_mail(step, "a@example.test", "Hi\r\nBcc: b@example.test", "Text").is_err());
    }

    #[test]
    fn zernio_requires_an_original_binding_and_conversation() {
        let revision = Uuid::new_v4();
        let mut target = json!({"conversationId":"thread", "zernioFence":{"revision":revision}});
        assert!(destination("chat", &target).is_none());
        target["zernioFence"]["connectionId"] = json!(Uuid::new_v4());
        target["zernioFence"]["authGeneration"] = json!(Uuid::new_v4());
        assert!(destination("webhook", &target).is_none());
        assert!(destination("manual", &target).is_none());
        assert_eq!(
            destination("chat", &target).unwrap().revision,
            Some(revision)
        );
        target["conversationId"] = json!("invalid\nthread");
        assert!(destination("chat", &target).is_none());
    }

    #[test]
    fn delayed_chat_reply_stays_bound_to_the_original_account() {
        let provider = ChatProviderKind::NativeWebsite;
        let channel = ChatChannel::Website;
        let mut conn = ChannelConnection {
            connection_id: Uuid::new_v4(),
            workspace_id: Uuid::new_v4(),
            account_subject: None,
            channel,
            provider,
            provider_integration_ref: "native_website".into(),
            provider_account_id: "default".into(),
            native_account_ref: None,
            display_name: "test".into(),
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
            auth_generation: Uuid::new_v4(),
            configuration_revision: Uuid::new_v4(),
            change_revision: 0,
            capabilities: chat_provider_policy(provider, channel)
                .unwrap()
                .capabilities,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        let req = ActionRequest {
            workspace_id: conn.workspace_id,
            account: "admin@example.test".into(),
            step_id: Uuid::new_v4(),
            source: "chat".into(),
            target: json!({
                "connectionId":conn.connection_id,"authGeneration":conn.auth_generation,
                "channel":"website","provider":"native_website",
                "accountId":"default","conversationId":"thread"
            }),
            action: RoutineAction::ReplyChat {
                body: "text".into(),
            },
        };
        let to = destination(&req.source, &req.target).unwrap();
        assert!(matches_connection(&req, &to, &conn));
        conn.auth_generation = Uuid::new_v4();
        assert!(!matches_connection(&req, &to, &conn));
        conn.auth_generation = to.generation;
        conn.workspace_id = Uuid::new_v4();
        assert!(!matches_connection(&req, &to, &conn));
        conn.workspace_id = req.workspace_id;
        conn.provider_account_id = "other".into();
        assert!(!matches_connection(&req, &to, &conn));
    }

    #[test]
    fn ambiguous_dispatches_do_not_offer_automatic_retry_or_leak_content() {
        assert!(matches!(
            mail_error("database_unavailable"),
            ActionError::Uncertain(_)
        ));
        assert!(matches!(
            chat_error(ChatCoreError::ReplyWindowClosed),
            ActionError::Rejected(_)
        ));
        assert!(matches!(
            chat_error(ChatCoreError::Internal("private".into())),
            ActionError::Uncertain(message) if !message.contains("private")
        ));
    }
}
