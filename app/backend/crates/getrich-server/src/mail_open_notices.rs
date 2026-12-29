use getrich_core::crypto::CredentialCrypto;
use getrich_db::notifications::{NewNotificationEvent, UnifiedNotificationStore};
use getrich_db::pool::DbError;

pub(crate) async fn enqueue(
    store: &UnifiedNotificationStore,
    crypto: &CredentialCrypto,
    owner: &str,
    app: &str,
    workspace: &str,
    subject: &str,
) -> Result<usize, DbError> {
    store
        .enqueue_recent_mail_opens(owner, app, |opened| {
            // One tracking image is shared by all recipients, including Bcc.
            // Its load is not evidence that an individual has read the message.
            let to = match (opened.count, opened.recipient) {
                (1, Some(email)) => format!("发给 {email}"),
                (2.., _) => "发给多位收件人".to_owned(),
                _ => "请到「已发送」查看。".to_owned(),
            };
            NewNotificationEvent {
                event_key: format!("mail_opened:{}", opened.job_id),
                kind: "mail_new".into(),
                workspace_scope: workspace.into(),
                recipient_subject: subject.into(),
                source_account_id: crypto.stable_id("mail-account", &["gmail", &opened.grant]),
                channel: None,
                target_type: "mail_thread".into(),
                target_payload: serde_json::json!({"opened":true,"threadId":opened.thread}),
                sender_label: Some(to),
                title_label: opened.subject,
                preview_snippet: None,
            }
        })
        .await
}
