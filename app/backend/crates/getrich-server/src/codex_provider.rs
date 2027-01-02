use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use async_stream::try_stream;
use async_trait::async_trait;
use chrono::Utc;
use getrich_agent::error::AgentError;
use getrich_agent::provider::{AiEventBoxStream, AiProvider, AiStreamRequest};
use getrich_core::agent::{
    AgentErrorInfo, AgentEvent, AiModel, CODEX_PROVIDER_ID, ModelCapabilities, ProviderHealth,
    ProviderHealthState,
};
use getrich_integrations::codex::CodexRuntimeManager;
use getrich_integrations::codex::protocol::parse_token_usage_notification;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

// Automated downstream actions must never receive interim commentary.
fn isolated_reply(item: &serde_json::Value) -> Option<&str> {
    if item["type"] != "agentMessage"
        || !(item["phase"].is_null() || item["phase"] == "final_answer")
    {
        return None;
    }
    item["text"].as_str()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedCodexSettings {
    pub enabled: bool,
}

impl Default for SavedCodexSettings {
    fn default() -> Self {
        Self { enabled: true }
    }
}

pub struct CodexAiProvider {
    runtime: Arc<CodexRuntimeManager>,
    enabled: Arc<AtomicBool>,
}

impl CodexAiProvider {
    pub fn new(runtime: Arc<CodexRuntimeManager>, enabled: Arc<AtomicBool>) -> Self {
        Self { runtime, enabled }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
    }
}

#[async_trait]
impl AiProvider for CodexAiProvider {
    fn id(&self) -> &str {
        CODEX_PROVIDER_ID
    }

    fn display_name(&self) -> &str {
        "OpenAI Codex"
    }

    async fn health(&self, account_subject: &str) -> Result<ProviderHealth, AgentError> {
        let bin = self.runtime.binary_info();
        let enabled = self.is_enabled();
        let checked_at = Utc::now();

        if !enabled {
            return Ok(ProviderHealth {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                display_name: "OpenAI Codex".to_string(),
                enabled: false,
                state: ProviderHealthState::Disabled,
                message: Some("OpenAI Codex 服务已停用".to_string()),
                runtime_version: bin.version,
                supports_account_auth: true,
                supports_usage: true,
                checked_at,
            });
        }

        if !bin.installed {
            return Ok(ProviderHealth {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                display_name: "OpenAI Codex".to_string(),
                enabled: true,
                state: ProviderHealthState::NotInstalled,
                message: bin.diagnostic,
                runtime_version: None,
                supports_account_auth: true,
                supports_usage: true,
                checked_at,
            });
        }

        match self.runtime.account_read(account_subject).await {
            Ok((state, account)) => Ok(ProviderHealth {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                display_name: "OpenAI Codex".to_string(),
                enabled: true,
                state,
                message: account
                    .as_ref()
                    .and_then(|a| a.email.clone())
                    .map(|e| format!("已连接 {e}")),
                runtime_version: bin.version,
                supports_account_auth: true,
                supports_usage: true,
                checked_at,
            }),
            Err(err) => Ok(ProviderHealth {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                display_name: "OpenAI Codex".to_string(),
                enabled: true,
                state: ProviderHealthState::RuntimeError,
                message: Some(err),
                runtime_version: bin.version,
                supports_account_auth: true,
                supports_usage: true,
                checked_at,
            }),
        }
    }

    async fn models(&self, account_subject: &str) -> Result<Vec<AiModel>, AgentError> {
        if !self.is_enabled() {
            return Err(AgentError::ProviderDisabled(CODEX_PROVIDER_ID.to_string()));
        }
        let bin = self.runtime.binary_info();
        if !bin.installed {
            return Err(AgentError::ProviderDisconnected(
                "服务端未安装 Codex CLI".to_string(),
            ));
        }
        self.runtime
            .list_models(account_subject)
            .await
            .map_err(AgentError::Upstream)
    }

    async fn capabilities(
        &self,
        account_subject: &str,
        model_id: &str,
    ) -> Result<ModelCapabilities, AgentError> {
        let models = self.models(account_subject).await?;
        models
            .into_iter()
            .find(|m| m.model_id == model_id)
            .map(|m| m.capabilities)
            .ok_or_else(|| AgentError::ModelUnavailable(model_id.to_string()))
    }

    async fn stream(&self, request: AiStreamRequest) -> Result<AiEventBoxStream, AgentError> {
        if !self.is_enabled() {
            return Err(AgentError::ProviderDisabled(CODEX_PROVIDER_ID.to_string()));
        }

        let dev_instructions = request.system_instructions.as_deref();
        let thread_id = self
            .runtime
            .ensure_thread(
                &request.account_subject,
                request.provider_session_ref.as_deref(),
                &request.model_id,
                dev_instructions,
                request.isolated,
            )
            .await
            .map_err(AgentError::Upstream)?;

        let prompt_with_context =
            if request.provider_session_ref.is_some() || request.history.is_empty() {
                request.prompt.clone()
            } else {
                let mut buf = String::from("以下是本次对话的历史上下文：\n");
                for item in &request.history {
                    let role = match item.role {
                        getrich_core::agent::AgentMessageRole::System => "系统",
                        getrich_core::agent::AgentMessageRole::User => "用户",
                        getrich_core::agent::AgentMessageRole::Assistant => "助手",
                    };
                    buf.push_str(&format!("[{role}] {}\n", item.content));
                }
                buf.push_str(&format!("\n[用户当前输入] {}", request.prompt));
                buf
            };

        let (turn_id, mut rx) = self
            .runtime
            .start_turn(
                &request.account_subject,
                &thread_id,
                &request.model_id,
                request.reasoning_effort,
                &prompt_with_context,
            )
            .await
            .map_err(AgentError::Upstream)?;

        let runtime = Arc::clone(&self.runtime);
        let subject = request.account_subject.clone();
        let thread_id_for_cancel = thread_id.clone();
        let turn_id_for_cancel = turn_id.clone();
        let cancel_token = request.cancel_token.clone();

        let s = try_stream! {
            let mut seq: i64 = 1;
            yield AgentEvent::Started {
                run_id: request.run_id,
                session_id: request.session_id,
                message_id: request.message_id,
                sequence: seq,
                timestamp: Utc::now(),
            };

            loop {
                tokio::select! {
                    biased;
                    _ = cancel_token.cancelled() => {
                        let _ = runtime
                            .interrupt_turn(&subject, &thread_id_for_cancel, &turn_id_for_cancel)
                            .await;
                        seq += 1;
                        yield AgentEvent::Cancelled {
                            run_id: request.run_id,
                            session_id: request.session_id,
                            message_id: request.message_id,
                            sequence: seq,
                            timestamp: Utc::now(),
                        };
                        break;
                    }
                    recv_res = rx.recv() => {
                        match recv_res {
                            Ok(notif) => {
                                let notif_turn = notif
                                    .params
                                    .get("turnId")
                                    .or_else(|| notif.params.get("turn").and_then(|t| t.get("id")))
                                    .and_then(|v| v.as_str());
                                if let Some(tid) = notif_turn && tid != turn_id {
                                    continue;
                                }
                                if request.isolated && (notif_turn.is_none()
                                    || notif.params["threadId"] != thread_id) {
                                    continue;
                                }

                                match notif.method.as_str() {
                                    "turn/started" => {
                                        seq += 1;
                                        yield AgentEvent::Processing {
                                            run_id: request.run_id,
                                            session_id: request.session_id,
                                            message_id: request.message_id,
                                            sequence: seq,
                                            timestamp: Utc::now(),
                                            label: "正在生成回复…".to_string(),
                                        };
                                    }
                                    "item/agentMessage/delta" | "item/completed" => {
                                        let delta = match (request.isolated, notif.method.as_str()) {
                                            (true, "item/completed") => isolated_reply(&notif.params["item"]),
                                            (false, "item/agentMessage/delta") => notif.params["delta"].as_str(),
                                            _ => None,
                                        };
                                        if let Some(delta) = delta
                                            && !delta.is_empty()
                                        {
                                            seq += 1;
                                            yield AgentEvent::TextDelta {
                                                run_id: request.run_id,
                                                session_id: request.session_id,
                                                message_id: request.message_id,
                                                sequence: seq,
                                                timestamp: Utc::now(),
                                                text: delta.to_string(),
                                            };
                                        }
                                    }
                                    "thread/tokenUsage/updated" => {
                                        if let Some(usage) = parse_token_usage_notification(&notif.params) {
                                            seq += 1;
                                            yield AgentEvent::UsageUpdated {
                                                run_id: request.run_id,
                                                session_id: request.session_id,
                                                message_id: request.message_id,
                                                sequence: seq,
                                                timestamp: Utc::now(),
                                                usage,
                                            };
                                        }
                                    }
                                    "turn/completed" => {
                                        let turn_status = notif
                                            .params
                                            .get("turn")
                                            .and_then(|t| t.get("status"))
                                            .and_then(|v| v.as_str())
                                            .unwrap_or(if request.isolated { "failed" } else { "completed" });
                                        seq += 1;
                                        match turn_status {
                                            "interrupted" => {
                                                yield AgentEvent::Cancelled {
                                                    run_id: request.run_id,
                                                    session_id: request.session_id,
                                                    message_id: request.message_id,
                                                    sequence: seq,
                                                    timestamp: Utc::now(),
                                                };
                                            }
                                            status if status == "failed" || (request.isolated && status != "completed") => {
                                                yield AgentEvent::Failed {
                                                    run_id: request.run_id,
                                                    session_id: request.session_id,
                                                    message_id: request.message_id,
                                                    sequence: seq,
                                                    timestamp: Utc::now(),
                                                    error: AgentErrorInfo {
                                                        code: "codex_turn_failed".to_string(),
                                                        message: "Codex 执行失败，请稍后重试。".to_owned(),
                                                        retryable: true,
                                                    },
                                                };
                                            }
                                            _ => {
                                                yield AgentEvent::Completed {
                                                    run_id: request.run_id,
                                                    session_id: request.session_id,
                                                    message_id: request.message_id,
                                                    sequence: seq,
                                                    timestamp: Utc::now(),
                                                };
                                            }
                                        }
                                        break;
                                    }
                                    _ => {}
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) if !request.isolated => continue,
                            Err(_) => {
                                seq += 1;
                                yield AgentEvent::Failed {
                                    run_id: request.run_id,
                                    session_id: request.session_id,
                                    message_id: request.message_id,
                                    sequence: seq,
                                    timestamp: Utc::now(),
                                    error: AgentErrorInfo {
                                        code: "codex_disconnected".to_string(),
                                        message: "Codex App Server 连接中断".to_string(),
                                        retryable: true,
                                    },
                                };
                                break;
                            }
                        }
                    }
                }
            }
        };

        Ok(Box::pin(s))
    }
}

#[test]
fn routine_only_uses_final_messages() {
    use serde_json::json;
    for phase in ["commentary", "partial_answer", "unknown"] {
        assert_eq!(
            isolated_reply(&json!({"type":"agentMessage","phase":phase,"text":"draft"})),
            None
        );
    }
    assert_eq!(
        isolated_reply(&json!({"type":"agentMessage","phase":"final_answer","text":"ok"})),
        Some("ok")
    );
    assert_eq!(
        isolated_reply(&json!({"type":"agentMessage","text":"ok"})),
        Some("ok")
    );
}
