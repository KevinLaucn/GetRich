use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, broadcast, oneshot};

use super::protocol::{
    JsonRpcIncoming, JsonRpcNotification, JsonRpcRequest, build_initialize_params,
};

#[derive(Debug, Clone)]
pub struct CodexLaunchConfig {
    pub binary_path: PathBuf,
    pub extra_args: Vec<String>,
    pub home_dir: PathBuf,
    pub codex_home_dir: PathBuf,
    pub workspace_dir: PathBuf,
}

fn codex_rpc_error(code: i64) -> String {
    // Retain numeric protocol diagnostics only; upstream text/data may contain
    // auth credentials, private prompt contents or paths.
    format!("Codex 请求失败 (code {code})")
}

type PendingRequests = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>>;

pub struct CodexAppServerClient {
    next_id: AtomicI64,
    stdin: Arc<Mutex<tokio::process::ChildStdin>>,
    pending: PendingRequests,
    notifications: broadcast::Sender<JsonRpcNotification>,
    alive: Arc<AtomicBool>,
    child: Mutex<Option<Child>>,
}

impl CodexAppServerClient {
    pub async fn spawn(config: &CodexLaunchConfig) -> Result<Arc<Self>, String> {
        tokio::fs::create_dir_all(&config.home_dir)
            .await
            .map_err(|e| format!("无法创建 Codex home 目录: {e}"))?;
        tokio::fs::create_dir_all(&config.codex_home_dir)
            .await
            .map_err(|e| format!("无法创建 CODEX_HOME 目录: {e}"))?;
        tokio::fs::create_dir_all(&config.workspace_dir)
            .await
            .map_err(|e| format!("无法创建 Codex 隔离工作目录: {e}"))?;

        let mut cmd = Command::new(&config.binary_path);
        if config.extra_args.is_empty() {
            cmd.arg("app-server").arg("--stdio");
        } else {
            cmd.args(&config.extra_args);
        }

        cmd.current_dir(&config.workspace_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env_clear();

        // Strictly allow-list non-secret runtime environment variables only.
        for key in [
            "PATH",
            "LANG",
            "LC_ALL",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "TMPDIR",
        ] {
            if let Ok(val) = std::env::var(key) {
                cmd.env(key, val);
            }
        }
        cmd.env("HOME", &config.home_dir);
        cmd.env("CODEX_HOME", &config.codex_home_dir);
        cmd.env("NO_COLOR", "1");

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动 Codex App Server 失败: {e}"))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Codex App Server stdin 不可用".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Codex App Server stdout 不可用".to_string())?;
        let stderr = child.stderr.take();

        let (notif_tx, _) = broadcast::channel::<JsonRpcNotification>(256);
        let pending: PendingRequests = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let stdin_arc = Arc::new(Mutex::new(stdin));

        let client = Arc::new(Self {
            next_id: AtomicI64::new(1),
            stdin: Arc::clone(&stdin_arc),
            pending: Arc::clone(&pending),
            notifications: notif_tx.clone(),
            alive: Arc::clone(&alive),
            child: Mutex::new(Some(child)),
        });

        // Child stderr is arbitrary potentially secret-bearing text. Drain it
        // without logging/retaining lines, including non-UTF8 or oversized lines.
        if let Some(mut err_stream) = stderr {
            tokio::spawn(async move {
                let _ = tokio::io::copy(&mut err_stream, &mut tokio::io::sink()).await;
            });
        }

        // Reader loop
        let pending_reader = Arc::clone(&pending);
        let alive_reader = Arc::clone(&alive);
        let stdin_writer = Arc::clone(&stdin_arc);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<JsonRpcIncoming>(trimmed) else {
                    tracing::debug!("ignored non-JSON line from codex app-server");
                    continue;
                };

                if let (Some(req_id), Some(method)) = (&msg.id, &msg.method) {
                    // Server-initiated request (e.g., command/file approval): ALWAYS decline safely.
                    tracing::warn!("declining server-initiated approval/tool request from codex");
                    let reply = if method.contains("Approval") || method.contains("approval") {
                        json!({ "id": req_id, "result": { "decision": "decline" } })
                    } else {
                        json!({
                            "id": req_id,
                            "error": {
                                "code": -32601,
                                "message": "GetRich execution policy denies interactive tool/approval requests"
                            }
                        })
                    };
                    if let Ok(raw) = serde_json::to_string(&reply) {
                        let mut guard = stdin_writer.lock().await;
                        let _ = guard.write_all(raw.as_bytes()).await;
                        let _ = guard.write_all(b"\n").await;
                        let _ = guard.flush().await;
                    }
                    continue;
                }

                if let Some(id_val) = msg.id {
                    if let Some(id) = id_val.as_i64() {
                        let tx = {
                            let mut guard = pending_reader.lock().await;
                            guard.remove(&id)
                        };
                        if let Some(tx) = tx {
                            if let Some(err) = msg.error {
                                let _ = tx.send(Err(codex_rpc_error(err.code)));
                            } else {
                                let _ = tx.send(Ok(msg.result.unwrap_or(Value::Null)));
                            }
                        }
                    }
                    continue;
                }

                if let Some(method) = msg.method {
                    let _ = notif_tx.send(JsonRpcNotification {
                        method,
                        params: msg.params.unwrap_or(Value::Null),
                    });
                }
            }

            alive_reader.store(false, Ordering::SeqCst);
            let mut guard = pending_reader.lock().await;
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err("Codex App Server 连接已断开".to_string()));
            }
        });

        // Perform JSON-RPC initialize + initialized handshake
        client
            .request(
                "initialize",
                Some(build_initialize_params()),
                Duration::from_secs(15),
            )
            .await?;
        client.notify("initialized", None).await?;

        Ok(client)
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub fn subscribe_notifications(&self) -> broadcast::Receiver<JsonRpcNotification> {
        self.notifications.subscribe()
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), String> {
        if !self.is_alive() {
            return Err("Codex App Server 未运行".to_string());
        }
        let msg = match params {
            Some(p) => json!({ "method": method, "params": p }),
            None => json!({ "method": method }),
        };
        let raw = serde_json::to_string(&msg).map_err(|e| e.to_string())?;
        let mut guard = self.stdin.lock().await;
        guard
            .write_all(raw.as_bytes())
            .await
            .map_err(|e| format!("写入 Codex 失败: {e}"))?;
        guard
            .write_all(b"\n")
            .await
            .map_err(|e| format!("写入 Codex 失败: {e}"))?;
        guard
            .flush()
            .await
            .map_err(|e| format!("刷新 Codex 通道失败: {e}"))?;
        Ok(())
    }

    pub async fn request(
        &self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, String> {
        if !self.is_alive() {
            return Err("Codex App Server 未运行".to_string());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let req = JsonRpcRequest {
            id,
            method: method.to_string(),
            params,
        };
        let raw = serde_json::to_string(&req).map_err(|e| e.to_string())?;

        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().await;
            guard.insert(id, tx);
        }

        let write_res = {
            let mut guard = self.stdin.lock().await;
            let r1 = guard.write_all(raw.as_bytes()).await;
            let r2 = if r1.is_ok() {
                guard.write_all(b"\n").await
            } else {
                r1
            };
            if r2.is_ok() { guard.flush().await } else { r2 }
        };

        if let Err(err) = write_res {
            let mut guard = self.pending.lock().await;
            guard.remove(&id);
            return Err(format!("发送 Codex 请求失败: {err}"));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("Codex App Server 提前关闭".to_string()),
            Err(_) => {
                let mut guard = self.pending.lock().await;
                guard.remove(&id);
                Err(format!("Codex 请求超时 ({method})"))
            }
        }
    }

    pub async fn shutdown(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let mut guard = self.child.lock().await;
        if let Some(mut child) = guard.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }
}

#[cfg(test)]
mod secret_redaction_tests {
    use super::*;

    #[test]
    fn codex_upstream_errors_and_protocol_debug_do_not_expose_secrets() {
        let incoming: JsonRpcIncoming = serde_json::from_value(json!({
            "id": 1,
            "error": {"code": -32001, "message": "SECRET_MARKER", "data": {"token":"SECRET_MARKER"}}
        }))
        .unwrap();
        let error = incoming.error.as_ref().unwrap();
        let safe = codex_rpc_error(error.code);
        assert!(safe.contains("-32001"));
        assert!(!safe.contains("SECRET_MARKER"));
        assert!(!format!("{incoming:?} {error:?}").contains("SECRET_MARKER"));
        let notif = JsonRpcNotification {
            method: "SECRET_MARKER".to_owned(),
            params: json!({"token":"SECRET_MARKER"}),
        };
        assert!(!format!("{notif:?}").contains("SECRET_MARKER"));
    }
}
