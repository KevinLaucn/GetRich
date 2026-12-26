use chrono::{DateTime, Utc};
use getrich_core::agent::{
    AiModel, CODEX_PROVIDER_ID, CodexAccountSummary, CodexLoginMode, CodexLoginStartResponse,
    CodexRateLimitWindow, CodexUsageResponse, ModelCapabilities, ReasoningEffort, UsageInfo,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub id: i64,
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct JsonRpcNotification {
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Clone, Deserialize)]
pub struct JsonRpcErrorObj {
    pub code: i64,
}

#[derive(Clone, Deserialize)]
pub struct JsonRpcIncoming {
    #[serde(default)]
    pub id: Option<Value>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub params: Option<Value>,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<JsonRpcErrorObj>,
}

// Protocol payloads are arbitrary values containing credentials and private prompts.
impl std::fmt::Debug for JsonRpcRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsonRpcRequest")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

impl std::fmt::Debug for JsonRpcNotification {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsonRpcNotification")
            .finish_non_exhaustive()
    }
}

impl std::fmt::Debug for JsonRpcErrorObj {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsonRpcErrorObj")
            .field("code", &self.code)
            .finish_non_exhaustive()
    }
}

impl std::fmt::Debug for JsonRpcIncoming {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsonRpcIncoming").finish_non_exhaustive()
    }
}

pub fn build_initialize_params() -> Value {
    json!({
        "clientInfo": {
            "name": "getrich",
            "title": "GetRich",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "capabilities": {
            "experimentalApi": false
        }
    })
}

pub fn build_login_params(mode: CodexLoginMode) -> Value {
    match mode {
        CodexLoginMode::Chatgpt => json!({ "type": "chatgpt" }),
        CodexLoginMode::ChatgptDeviceCode => json!({ "type": "chatgptDeviceCode" }),
    }
}

pub fn parse_login_start_response(
    val: &Value,
    requested_mode: CodexLoginMode,
) -> Result<CodexLoginStartResponse, String> {
    let login_id = val
        .get("loginId")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .unwrap_or_default();
    let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let auth_url = val
        .get("authUrl")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let verification_url = val
        .get("verificationUrl")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let user_code = val
        .get("userCode")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);

    let mode = match kind {
        "chatgptDeviceCode" => CodexLoginMode::ChatgptDeviceCode,
        "chatgpt" => CodexLoginMode::Chatgpt,
        _ => requested_mode,
    };

    if login_id.is_empty() && auth_url.is_none() && user_code.is_none() {
        return Err("Codex 登录响应缺少有效授权信息".to_string());
    }

    Ok(CodexLoginStartResponse {
        login_id,
        mode,
        auth_url,
        verification_url,
        user_code,
    })
}

pub fn parse_account_read_response(val: &Value) -> (bool, Option<CodexAccountSummary>) {
    let requires_auth = val
        .get("requiresOpenaiAuth")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let Some(account) = val.get("account").and_then(|v| v.as_object()) else {
        return (requires_auth, None);
    };
    let auth_mode = account
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("chatgpt")
        .to_string();
    let email = account
        .get("email")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let plan_type = account
        .get("planType")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);

    (
        requires_auth,
        Some(CodexAccountSummary {
            email,
            plan_type,
            auth_mode,
        }),
    )
}

pub fn parse_rate_limits_response(val: &Value) -> CodexUsageResponse {
    let mut windows = Vec::new();
    let root = val
        .get("rateLimitsByLimitId")
        .and_then(|m| m.get("codex"))
        .or_else(|| val.get("rateLimits"));

    let Some(snapshot) = root.and_then(|v| v.as_object()) else {
        return CodexUsageResponse {
            available: false,
            plan_type: None,
            windows,
            message: Some("未获取到可用额度窗口".to_string()),
        };
    };

    let plan_type = snapshot
        .get("planType")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);

    for (key, default_label) in [("primary", "短周期额度"), ("secondary", "长周期额度")] {
        if let Some(w) = snapshot.get(key).and_then(|v| v.as_object())
            && let Some(used_percent) = w.get("usedPercent").and_then(|v| v.as_f64())
        {
            let window_minutes = w.get("windowDurationMins").and_then(|v| v.as_i64());
            let resets_at = w
                .get("resetsAt")
                .and_then(|v| v.as_i64())
                .and_then(|secs| DateTime::<Utc>::from_timestamp(secs, 0));
            let label = match window_minutes {
                Some(m) if m >= 1440 => format!("{} 天周期", m / 1440),
                Some(m) if m >= 60 => format!("{} 小时周期", m / 60),
                Some(m) => format!("{m} 分钟周期"),
                None => default_label.to_string(),
            };
            windows.push(CodexRateLimitWindow {
                window_label: label,
                used_percent,
                resets_at,
                window_minutes,
            });
        }
    }

    CodexUsageResponse {
        available: !windows.is_empty(),
        plan_type,
        windows,
        message: None,
    }
}

pub fn parse_models_response(val: &Value) -> Vec<AiModel> {
    let Some(items) = val.get("data").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let model_id = obj
                .get("id")
                .or_else(|| obj.get("model"))
                .and_then(|v| v.as_str())?
                .to_string();
            let display_name = obj
                .get("displayName")
                .and_then(|v| v.as_str())
                .unwrap_or(&model_id)
                .to_string();
            let description = obj
                .get("description")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let is_default = obj
                .get("isDefault")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let hidden = obj.get("hidden").and_then(|v| v.as_bool()).unwrap_or(false);
            if hidden {
                return None;
            }

            let supported_reasoning_levels: Vec<ReasoningEffort> = obj
                .get("supportedReasoningEfforts")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|entry| {
                            entry
                                .get("reasoningEffort")
                                .and_then(|r| r.as_str())
                                .and_then(ReasoningEffort::from_db)
                        })
                        .collect()
                })
                .unwrap_or_default();

            let vision = obj
                .get("inputModalities")
                .and_then(|v| v.as_array())
                .is_some_and(|arr| arr.iter().any(|m| m.as_str() == Some("image")));

            Some(AiModel {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                model_id,
                display_name,
                description,
                capabilities: ModelCapabilities {
                    streaming: true,
                    vision,
                    tools: false,
                    structured_output: false,
                    reasoning: !supported_reasoning_levels.is_empty(),
                    native_sessions: true,
                    usage_reporting: true,
                    supported_reasoning_levels,
                    max_context_tokens: None,
                },
                is_default,
                available: true,
            })
        })
        .collect()
}

pub fn parse_token_usage_notification(params: &Value) -> Option<UsageInfo> {
    let total = params
        .get("tokenUsage")
        .and_then(|u| u.get("last"))
        .or_else(|| params.get("tokenUsage").and_then(|u| u.get("total")))?;
    Some(UsageInfo {
        input_tokens: total.get("inputTokens").and_then(|v| v.as_i64()),
        output_tokens: total.get("outputTokens").and_then(|v| v.as_i64()),
        cached_tokens: total.get("cachedInputTokens").and_then(|v| v.as_i64()),
    })
}
