pub mod process;
pub mod protocol;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use getrich_core::agent::{
    AiModel, CodexAccountSummary, CodexLoginMode, CodexLoginStartResponse, CodexUsageResponse,
    ProviderHealthState, ReasoningEffort,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use self::process::{CodexAppServerClient, CodexLaunchConfig};
use self::protocol::{
    JsonRpcNotification, build_login_params, parse_account_read_response,
    parse_login_start_response, parse_models_response, parse_rate_limits_response,
};

#[derive(Debug, Clone)]
pub struct CodexBinaryInfo {
    pub installed: bool,
    pub path: Option<PathBuf>,
    pub version: Option<String>,
    pub compatible: bool,
    pub diagnostic: Option<String>,
}

pub fn detect_codex_binary() -> CodexBinaryInfo {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = std::env::var("GETRICH_CODEX_BIN")
        && !explicit.trim().is_empty()
    {
        candidates.push(PathBuf::from(explicit.trim()));
    }
    candidates.push(PathBuf::from("codex"));
    if let Ok(home) = std::env::var("HOME") {
        candidates.push(PathBuf::from(home).join(".npm-global/bin/codex"));
    }
    candidates.push(PathBuf::from("/usr/local/bin/codex"));
    candidates.push(PathBuf::from("/opt/homebrew/bin/codex"));

    for cand in candidates {
        let output = std::process::Command::new(&cand).arg("--version").output();
        if let Ok(out) = output
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let version = text
                .split_whitespace()
                .last()
                .map(ToString::to_string)
                .filter(|v| !v.is_empty());
            return CodexBinaryInfo {
                installed: true,
                path: Some(cand),
                version,
                compatible: true,
                diagnostic: None,
            };
        }
    }

    CodexBinaryInfo {
        installed: false,
        path: None,
        version: None,
        compatible: false,
        diagnostic: Some("未在服务端运行环境中检测到 Codex CLI".to_string()),
    }
}

pub fn scope_hash(subject: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(subject.trim().to_lowercase().as_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..12])
}

struct ScopeRuntime {
    client: Arc<CodexAppServerClient>,
    pending_login_id: Option<String>,
}

#[derive(Clone)]
pub struct CodexRuntimeManager {
    data_root: PathBuf,
    override_binary: Option<(PathBuf, Vec<String>)>,
    scopes: Arc<Mutex<HashMap<String, ScopeRuntime>>>,
    init_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
}

impl CodexRuntimeManager {
    pub fn new(app_data_dir: &Path) -> Self {
        Self {
            data_root: app_data_dir.join("ai").join("codex"),
            override_binary: None,
            scopes: Arc::new(Mutex::new(HashMap::new())),
            init_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn with_command_override(
        app_data_dir: &Path,
        binary_path: PathBuf,
        extra_args: Vec<String>,
    ) -> Self {
        Self {
            data_root: app_data_dir.join("ai").join("codex"),
            override_binary: Some((binary_path, extra_args)),
            scopes: Arc::new(Mutex::new(HashMap::new())),
            init_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn binary_info(&self) -> CodexBinaryInfo {
        if let Some((ref path, _)) = self.override_binary {
            return CodexBinaryInfo {
                installed: true,
                path: Some(path.clone()),
                version: Some("mock-codex-test".to_string()),
                compatible: true,
                diagnostic: None,
            };
        }
        detect_codex_binary()
    }

    pub fn launch_config_for(&self, subject: &str) -> Result<CodexLaunchConfig, String> {
        let (binary_path, extra_args) = if let Some(ref ov) = self.override_binary {
            (ov.0.clone(), ov.1.clone())
        } else {
            let info = detect_codex_binary();
            let path = info
                .path
                .ok_or_else(|| "服务端未安装 Codex CLI".to_string())?;
            (path, Vec::new())
        };

        let hash = scope_hash(subject);
        let base = self.data_root.join("accounts").join(hash);
        Ok(CodexLaunchConfig {
            binary_path,
            extra_args,
            home_dir: base.join("home"),
            codex_home_dir: base.join("codex_home"),
            workspace_dir: base.join("workspace"),
        })
    }

    async fn scope_lock(&self, hash: &str) -> Arc<Mutex<()>> {
        let mut locks = self.init_locks.lock().await;
        locks
            .entry(hash.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub async fn ensure_client(&self, subject: &str) -> Result<Arc<CodexAppServerClient>, String> {
        let hash = scope_hash(subject);
        let lock = self.scope_lock(&hash).await;
        let _guard = lock.lock().await;

        {
            let scopes = self.scopes.lock().await;
            if let Some(rt) = scopes.get(&hash)
                && rt.client.is_alive()
            {
                return Ok(Arc::clone(&rt.client));
            }
        }

        let cfg = self.launch_config_for(subject)?;
        let client = CodexAppServerClient::spawn(&cfg).await?;
        let mut rx = client.subscribe_notifications();
        let scopes_ref = Arc::clone(&self.scopes);
        let hash_clone = hash.clone();

        tokio::spawn(async move {
            while let Ok(notif) = rx.recv().await {
                if notif.method == "account/login/completed" {
                    let mut guard = scopes_ref.lock().await;
                    if let Some(rt) = guard.get_mut(&hash_clone) {
                        rt.pending_login_id = None;
                    }
                }
            }
        });

        let mut scopes = self.scopes.lock().await;
        scopes.insert(
            hash,
            ScopeRuntime {
                client: Arc::clone(&client),
                pending_login_id: None,
            },
        );
        Ok(client)
    }

    pub async fn pending_login_id(&self, subject: &str) -> Option<String> {
        let hash = scope_hash(subject);
        let scopes = self.scopes.lock().await;
        scopes.get(&hash).and_then(|s| s.pending_login_id.clone())
    }

    pub async fn shutdown_scope(&self, subject: &str) {
        let hash = scope_hash(subject);
        let removed = {
            let mut scopes = self.scopes.lock().await;
            scopes.remove(&hash)
        };
        if let Some(rt) = removed {
            rt.client.shutdown().await;
        }
    }

    pub async fn shutdown_all(&self) {
        let all: Vec<ScopeRuntime> = {
            let mut scopes = self.scopes.lock().await;
            scopes.drain().map(|(_, v)| v).collect()
        };
        for rt in all {
            rt.client.shutdown().await;
        }
    }

    pub async fn start_login(
        &self,
        subject: &str,
        mode: CodexLoginMode,
    ) -> Result<CodexLoginStartResponse, String> {
        let client = self.ensure_client(subject).await?;
        let res = client
            .request(
                "account/login/start",
                Some(build_login_params(mode)),
                Duration::from_secs(20),
            )
            .await?;
        let parsed = parse_login_start_response(&res, mode)?;
        let hash = scope_hash(subject);
        let mut scopes = self.scopes.lock().await;
        if let Some(rt) = scopes.get_mut(&hash) {
            rt.pending_login_id = Some(parsed.login_id.clone());
        }
        Ok(parsed)
    }

    pub async fn cancel_login(&self, subject: &str, login_id: Option<&str>) -> Result<(), String> {
        let hash = scope_hash(subject);
        let target_id = match login_id {
            Some(id) if !id.trim().is_empty() => Some(id.trim().to_string()),
            _ => self.pending_login_id(subject).await,
        };
        if let Some(id) = target_id {
            let client = self.ensure_client(subject).await?;
            let _ = client
                .request(
                    "account/login/cancel",
                    Some(json!({ "loginId": id })),
                    Duration::from_secs(10),
                )
                .await?;
        }
        let mut scopes = self.scopes.lock().await;
        if let Some(rt) = scopes.get_mut(&hash) {
            rt.pending_login_id = None;
        }
        Ok(())
    }

    pub async fn logout(&self, subject: &str) -> Result<(), String> {
        if let Ok(client) = self.ensure_client(subject).await {
            let _ = client
                .request("account/logout", None, Duration::from_secs(10))
                .await;
        }
        self.shutdown_scope(subject).await;
        let hash = scope_hash(subject);
        let codex_home = self
            .data_root
            .join("accounts")
            .join(hash)
            .join("codex_home");
        let auth_file = codex_home.join("auth.json");
        let _ = tokio::fs::remove_file(auth_file).await;
        Ok(())
    }

    pub async fn account_read(
        &self,
        subject: &str,
    ) -> Result<(ProviderHealthState, Option<CodexAccountSummary>), String> {
        let client = self.ensure_client(subject).await?;
        let res = client
            .request(
                "account/read",
                Some(json!({ "refreshToken": false })),
                Duration::from_secs(15),
            )
            .await?;
        let (requires_auth, summary) = parse_account_read_response(&res);
        if summary.is_some() {
            Ok((ProviderHealthState::Connected, summary))
        } else if self.pending_login_id(subject).await.is_some() {
            Ok((ProviderHealthState::Authorizing, None))
        } else if requires_auth {
            Ok((ProviderHealthState::Disconnected, None))
        } else {
            Ok((ProviderHealthState::Connected, None))
        }
    }

    pub async fn rate_limits_read(&self, subject: &str) -> Result<CodexUsageResponse, String> {
        let client = self.ensure_client(subject).await?;
        let res = client
            .request("account/rateLimits/read", None, Duration::from_secs(15))
            .await?;
        Ok(parse_rate_limits_response(&res))
    }

    pub async fn list_models(&self, subject: &str) -> Result<Vec<AiModel>, String> {
        let client = self.ensure_client(subject).await?;
        let res = client
            .request(
                "model/list",
                Some(json!({ "includeHidden": false })),
                Duration::from_secs(15),
            )
            .await?;
        Ok(parse_models_response(&res))
    }

    pub async fn ensure_thread(
        &self,
        subject: &str,
        existing_thread_id: Option<&str>,
        model_id: &str,
        developer_instructions: Option<&str>,
        isolated: bool,
    ) -> Result<String, String> {
        let client = self.ensure_client(subject).await?;
        if !isolated
            && let Some(tid) = existing_thread_id
            && !tid.trim().is_empty()
        {
            let resumed = client
                .request(
                    "thread/resume",
                    Some(json!({
                        "threadId": tid,
                        "model": model_id,
                        "approvalPolicy": "never",
                        "sandbox": "read-only"
                    })),
                    Duration::from_secs(15),
                )
                .await;
            if let Ok(val) = resumed
                && let Some(id) = val
                    .get("thread")
                    .and_then(|t| t.get("id"))
                    .and_then(|v| v.as_str())
            {
                return Ok(id.to_string());
            }
        }

        let mut params = json!({
            "model": model_id,
            "approvalPolicy": "never",
            "sandbox": "read-only",
            "developerInstructions": developer_instructions,
            "ephemeral": isolated
        });
        if isolated {
            params["config"] = json!({
                "features": { "shell_tool": false, "multi_agent": false, "apps": false },
                "web_search": "disabled",
                "mcp_servers": {}
            });
        }
        let started = client
            .request("thread/start", Some(params), Duration::from_secs(15))
            .await?;
        started
            .get("thread")
            .and_then(|t| t.get("id"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .ok_or_else(|| "Codex thread/start 未返回有效 threadId".to_string())
    }

    pub async fn start_turn(
        &self,
        subject: &str,
        thread_id: &str,
        model_id: &str,
        reasoning_effort: Option<ReasoningEffort>,
        input_text: &str,
    ) -> Result<
        (
            String,
            tokio::sync::broadcast::Receiver<JsonRpcNotification>,
        ),
        String,
    > {
        let client = self.ensure_client(subject).await?;
        let rx = client.subscribe_notifications();

        let mut params = json!({
            "threadId": thread_id,
            "model": model_id,
            "approvalPolicy": "never",
            "sandboxPolicy": { "type": "readOnly" },
            "input": [{ "type": "text", "text": input_text }]
        });
        if let Some(eff) = reasoning_effort {
            params["effort"] = Value::String(eff.as_str().to_string());
        }

        let res = client
            .request("turn/start", Some(params), Duration::from_secs(20))
            .await?;
        let turn_id = res
            .get("turn")
            .and_then(|t| t.get("id"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .ok_or_else(|| "Codex turn/start 未返回 turnId".to_string())?;
        Ok((turn_id, rx))
    }

    pub async fn interrupt_turn(
        &self,
        subject: &str,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<(), String> {
        let client = self.ensure_client(subject).await?;
        let _ = client
            .request(
                "turn/interrupt",
                Some(json!({ "threadId": thread_id, "turnId": turn_id })),
                Duration::from_secs(10),
            )
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const MOCK_APP_SERVER_PY: &str = r#"
import sys, json

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({"id": mid, "result": {"userAgent": "codex-mock/0.1"}}), flush=True)
    elif method == "initialized":
        continue
    elif method == "account/login/start":
        mode = params.get("type", "chatgpt")
        if mode == "chatgptDeviceCode":
            print(json.dumps({"id": mid, "result": {"type": "chatgptDeviceCode", "loginId": "login-dc-1", "verificationUrl": "https://auth.openai.com/codex/device", "userCode": "ABCD-1234"}}), flush=True)
        else:
            print(json.dumps({"id": mid, "result": {"type": "chatgpt", "loginId": "login-1", "authUrl": "https://chatgpt.com/auth"}}), flush=True)
    elif method == "account/login/cancel":
        print(json.dumps({"id": mid, "result": {"status": "canceled"}}), flush=True)
        print(json.dumps({"method": "account/login/completed", "params": {"loginId": params.get("loginId"), "success": False}}), flush=True)
    elif method == "account/read":
        print(json.dumps({"id": mid, "result": {"requiresOpenaiAuth": True, "account": {"type": "chatgpt", "email": "mock@example.com", "planType": "plus"}}}), flush=True)
    elif method == "account/rateLimits/read":
        print(json.dumps({"id": mid, "result": {"rateLimits": {"planType": "plus", "primary": {"usedPercent": 12.5, "windowDurationMins": 300, "resetsAt": 1900000000}, "secondary": {"usedPercent": 24.0, "windowDurationMins": 10080, "resetsAt": 1900500000}}}}), flush=True)
    elif method == "model/list":
        print(json.dumps({"id": mid, "result": {"data": [{"id": "gpt-5.3-codex", "displayName": "GPT-5.3 Codex", "isDefault": True, "supportedReasoningEfforts": [{"reasoningEffort": "medium"}, {"reasoningEffort": "high"}], "inputModalities": ["text", "image"]}]}}), flush=True)
    elif method == "thread/start":
        if params.get("ephemeral"):
            assert params["config"]["features"]["shell_tool"] == False
            assert params["config"]["web_search"] == "disabled"
            assert params["developerInstructions"] == "text only"
            print(json.dumps({"id": mid, "result": {"thread": {"id": "temporary"}}}), flush=True)
            continue
        print(json.dumps({"id": mid, "result": {"thread": {"id": "thr-1"}}}), flush=True)
    elif method == "turn/start":
        print(json.dumps({"id": mid, "result": {"turn": {"id": "turn-1", "status": "inProgress"}}}), flush=True)
        # Send an unexpected server approval request first to verify GetRich declines it
        print(json.dumps({"id": 999, "method": "item/commandExecution/requestApproval", "params": {"itemId": "cmd-1"}}), flush=True)
        print(json.dumps({"method": "item/agentMessage/delta", "params": {"threadId": "thr-1", "turnId": "turn-1", "itemId": "it-1", "delta": "你好，"}}), flush=True)
        print(json.dumps({"method": "item/agentMessage/delta", "params": {"threadId": "thr-1", "turnId": "turn-1", "itemId": "it-1", "delta": "Codex！"}}), flush=True)
        print(json.dumps({"method": "thread/tokenUsage/updated", "params": {"threadId": "thr-1", "turnId": "turn-1", "tokenUsage": {"last": {"inputTokens": 20, "outputTokens": 10, "cachedInputTokens": 4}}}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"threadId": "thr-1", "turn": {"id": "turn-1", "status": "completed"}}}), flush=True)
    elif method == "turn/interrupt":
        print(json.dumps({"id": mid, "result": {}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"threadId": params.get("threadId"), "turn": {"id": params.get("turnId"), "status": "interrupted"}}}), flush=True)
"#;

    #[tokio::test]
    async fn codex_protocol_roundtrip_auth_models_usage_stream_and_approval_decline() {
        let dir = std::env::temp_dir().join(format!(
            "getrich-codex-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let script_path = dir.join("mock_codex.py");
        let mut f = std::fs::File::create(&script_path).expect("create mock script");
        f.write_all(MOCK_APP_SERVER_PY.as_bytes())
            .expect("write script");

        let mgr = CodexRuntimeManager::with_command_override(
            &dir,
            PathBuf::from("python3"),
            vec![script_path.to_string_lossy().to_string()],
        );

        let login = mgr
            .start_login("user-a", CodexLoginMode::ChatgptDeviceCode)
            .await
            .expect("device login");
        assert_eq!(login.user_code.as_deref(), Some("ABCD-1234"));
        mgr.cancel_login("user-a", Some(&login.login_id))
            .await
            .expect("cancel login");

        let (state, acc) = mgr.account_read("user-a").await.expect("account read");
        assert_eq!(state, ProviderHealthState::Connected);
        assert_eq!(acc.unwrap().email.as_deref(), Some("mock@example.com"));

        let usage = mgr.rate_limits_read("user-a").await.expect("rate limits");
        assert!(usage.available);
        assert_eq!(usage.windows.len(), 2);

        let models = mgr.list_models("user-a").await.expect("models");
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].model_id, "gpt-5.3-codex");

        let thread_id = mgr
            .ensure_thread("user-a", None, "gpt-5.3-codex", None, false)
            .await
            .expect("thread start");
        assert_eq!(thread_id, "thr-1");
        let temporary = mgr
            .ensure_thread("user-a", None, "gpt-5.3-codex", Some("text only"), true)
            .await
            .expect("isolated thread");
        assert_eq!(temporary, "temporary");

        let (turn_id, mut rx) = mgr
            .start_turn(
                "user-a",
                &thread_id,
                "gpt-5.3-codex",
                Some(ReasoningEffort::High),
                "hi",
            )
            .await
            .expect("turn start");
        assert_eq!(turn_id, "turn-1");

        let mut text = String::new();
        let mut completed = false;
        while let Ok(notif) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
            let Ok(notif) = notif else { break };
            if notif.method == "item/agentMessage/delta"
                && let Some(delta) = notif.params.get("delta").and_then(|v| v.as_str())
            {
                text.push_str(delta);
            }
            if notif.method == "turn/completed" {
                completed = true;
                break;
            }
        }
        assert_eq!(text, "你好，Codex！");
        assert!(completed);

        mgr.shutdown_all().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
