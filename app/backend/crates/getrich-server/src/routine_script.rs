//! Run the synchronous transform in a fresh, bounded child before server startup.
//! Neither untrusted input nor source code is exposed via argv or environment.
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use rquickjs::{Context, Function, Runtime, context::intrinsic};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;

const MAX_CODE: usize = 8192;
const MAX_INPUT: usize = 256 * 1024;
const MAX_OUTPUT: usize = 32 * 1024;
// The request tuple contains JS source and an already serialized JSON input.
const MAX_WIRE: usize = MAX_CODE * 6 + MAX_INPUT * 2 + 32;
pub const MAX_PROCESS_DATA: usize = 64 * 1024 * 1024;
static SLOTS: Semaphore = Semaphore::const_new(2);
const FAILURE: &str = "JS 执行器不可用";
const TIMEOUT: &str = "JS 运行超时";
const INVALID_VALUE: &str = "JS 请返回不超过 32 KiB 的有效 JSON 值";
const SYNTAX_ERROR: i32 = 2;
const RUNTIME_ERROR: i32 = 3;
const OUTPUT_ERROR: i32 = 4;
const DEADLINE: i32 = 5;
const READY: u8 = 1;

fn executable() -> Result<PathBuf, &'static str> {
    let path = std::env::current_exe().map_err(|_| FAILURE)?;
    // Only known Cargo test harnesses may launch a different executable.
    if let Some(dir) = path.parent()
        && let Some(name) = path.file_stem().and_then(|s| s.to_str())
        && let Some(("routine_script" | "routines_postgres", hash)) = name.rsplit_once('-')
        && hash.len() == 16
        && hash.bytes().all(|b| b.is_ascii_hexdigit())
    {
        let profile = if dir.ends_with("deps") {
            dir.parent()
        } else if dir.ends_with(format!("build/getrich-server/{hash}/out")) {
            dir.ancestors().nth(4)
        } else {
            return Ok(path);
        };
        let binary = profile
            .ok_or(FAILURE)?
            .join(format!("getrich-app{}", std::env::consts::EXE_SUFFIX));
        if !binary.symlink_metadata().is_ok_and(|entry| entry.is_file()) {
            return Err(FAILURE);
        }
        return Ok(binary);
    }
    Ok(path)
}

pub async fn run(code: &str, input: &Value, validate_only: bool) -> Result<Value, String> {
    if code.trim().is_empty() || code.len() > MAX_CODE {
        return Err("请填写不超过 8 KiB 的 JS 脚本".into());
    }
    let _slot = tokio::time::timeout(Duration::from_millis(500), SLOTS.acquire())
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or("JS 执行器繁忙，请稍后重试")?;
    let input = serde_json::to_string(input).map_err(|_| FAILURE)?;
    if input.len() > MAX_INPUT {
        return Err("JS 输入不能超过 256 KiB".into());
    }
    let request = serde_json::to_vec(&(code, input, validate_only)).map_err(|_| FAILURE)?;
    let mut child = tokio::process::Command::new(executable()?)
        .arg("--routine-script")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| FAILURE)?;
    let mut stdin = child.stdin.take().ok_or(FAILURE)?;
    let mut stdout = child.stdout.take().ok_or(FAILURE)?;
    // The OS may still be loading/verifying the executable after spawn().
    // Don't transmit any user data until the child has applied its limits.
    let ready = tokio::time::timeout(Duration::from_secs(8), stdout.read_u8()).await;
    if !matches!(ready, Ok(Ok(READY))) {
        let _ = child.kill().await;
        return Err(if ready.is_err() {
            "JS 执行器启动超时"
        } else {
            FAILURE
        }
        .into());
    }
    let mut stdout = stdout.take(MAX_OUTPUT as u64 + 1);
    let result = tokio::time::timeout(Duration::from_millis(1300), async {
        let mut output = Vec::new();
        let send = async move {
            let written = stdin.write_all(&request).await;
            drop(stdin);
            written
        };
        let (sent, read) = tokio::join!(send, stdout.read_to_end(&mut output));
        let status = child.wait().await.map_err(|_| FAILURE)?;
        match status.code() {
            Some(0) => {}
            Some(SYNTAX_ERROR) => return Err("请检查 JS 语法"),
            Some(RUNTIME_ERROR) => return Err("JS 运行失败，请检查脚本和输入"),
            Some(OUTPUT_ERROR) => return Err(INVALID_VALUE),
            Some(DEADLINE) => return Err(TIMEOUT),
            _ => return Err("JS 执行中止或超出资源限制"),
        }
        sent.map_err(|_| FAILURE)?;
        read.map_err(|_| FAILURE)?;
        if output.len() > MAX_OUTPUT {
            return Err(INVALID_VALUE);
        }
        serde_json::from_slice(&output).map_err(|_| INVALID_VALUE)
    })
    .await;
    match result {
        Ok(value) => value.map_err(String::from),
        Err(_) => {
            let _ = child.kill().await;
            Err(TIMEOUT.into())
        }
    }
}

pub fn run_stdio() -> i32 {
    process().map_or_else(|error| error, |()| 0)
}

fn process() -> Result<(), i32> {
    #[cfg(unix)]
    {
        rlimit::Resource::CORE.set(0, 0).map_err(|_| 1)?;
        rlimit::Resource::CPU.set(1, 1).map_err(|_| 1)?;
    }
    #[cfg(target_os = "linux")]
    {
        // RLIMIT_AS includes read-only mappings of the server and shared libraries.
        let data = MAX_PROCESS_DATA as u64;
        let address_space = data + 192 * 1024 * 1024;
        rlimit::Resource::DATA.set(data, data).map_err(|_| 1)?;
        rlimit::Resource::AS
            .set(address_space, address_space)
            .map_err(|_| 1)?;
    }
    {
        let mut out = std::io::stdout().lock();
        out.write_all(&[READY])
            .and_then(|_| out.flush())
            .map_err(|_| 1)?;
    }
    let mut bytes = Vec::new();
    std::io::stdin()
        .take(MAX_WIRE as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| 1)?;
    if bytes.len() > MAX_WIRE {
        return Err(1);
    }
    let (code, input, validate_only): (String, String, bool) =
        serde_json::from_slice(&bytes).map_err(|_| 1)?;
    if code.trim().is_empty() || code.len() > MAX_CODE || input.len() > MAX_INPUT {
        return Err(1);
    }
    let output = evaluate(&code, &input, validate_only)?;
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(output.as_bytes())
        .and_then(|_| stdout.flush())
        .map_err(|_| 1)
}

// Capture the intrinsics before user code runs. JSON.stringify normally silently
// drops undefined properties and coerces infinities to null.
const CHECK_JSON: &str = r#"
((finite, proto, plain, array) => (_key, value) => {
    if (value === null || typeof value === "boolean" || typeof value === "string" ||
        finite(value) || array(value) ||
        (typeof value === "object" && (proto(value) === plain || proto(value) === null))) {
        return value;
    }
    throw null;
})(Number.isFinite, Object.getPrototypeOf, Object.prototype, Array.isArray)
"#;

fn evaluate(code: &str, input: &str, validate_only: bool) -> Result<String, i32> {
    let runtime = Runtime::new().map_err(|_| 1)?;
    runtime.set_memory_limit(16 * 1024 * 1024);
    runtime.set_max_stack_size(256 * 1024);
    let deadline = Instant::now() + Duration::from_millis(250);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    // Reject even fire-and-forget async calls. Never pump the VM job queue.
    let asynchronous = Arc::new(AtomicBool::new(false));
    let flag = asynchronous.clone();
    runtime.set_promise_hook(Some(Box::new(move |_, _, _, _| {
        flag.store(true, Ordering::Relaxed);
    })));
    // Only language primitives. No loader, host callbacks, bytecode, file or network APIs.
    let context = Context::custom::<(
        intrinsic::Date,
        intrinsic::Eval,
        intrinsic::RegExpCompiler,
        intrinsic::RegExp,
        intrinsic::Json,
        intrinsic::MapSet,
        intrinsic::Promise,
    )>(&runtime)
    .map_err(|_| 1)?;
    let result = context.with(|ctx| {
        let constructor: Function = ctx.globals().get("Function").map_err(|_| 1)?;
        // Function() parses a body, avoiding string interpolation into executable code.
        let transform: Function = constructor
            .call(("input", format!("\"use strict\";\n{code}")))
            .map_err(|_| SYNTAX_ERROR)?;
        if validate_only {
            return Ok("null".to_owned());
        }
        let validate: Function = ctx.eval(CHECK_JSON).map_err(|_| 1)?;
        let data = ctx.json_parse(input).map_err(|_| RUNTIME_ERROR)?;
        let value: rquickjs::Value = transform.call((data,)).map_err(|_| RUNTIME_ERROR)?;
        let json = ctx
            .json_stringify_replacer(value, validate)
            .map_err(|_| OUTPUT_ERROR)?
            .ok_or(OUTPUT_ERROR)?;
        let encoded = json.to_cstring().map_err(|_| OUTPUT_ERROR)?;
        if encoded.as_bytes().len() > MAX_OUTPUT {
            return Err(OUTPUT_ERROR);
        }
        let text = encoded.validate().map_err(|_| OUTPUT_ERROR)?;
        let value = serde_json::from_str(text.as_str()).map_err(|_| OUTPUT_ERROR)?;
        if !valid_output(&value, 0) {
            return Err(OUTPUT_ERROR);
        }
        Ok(text.as_str().to_owned())
    });
    if Instant::now() >= deadline {
        return Err(DEADLINE);
    }
    if asynchronous.load(Ordering::Relaxed) || runtime.is_job_pending() {
        return Err(OUTPUT_ERROR);
    }
    result
}

// Keep depth bounded, and do not admit NUL characters into PostgreSQL jsonb.
pub(crate) fn valid_output(value: &Value, depth: usize) -> bool {
    depth <= 32
        && match value {
            Value::String(s) => !s.contains('\0'),
            Value::Array(items) => items.iter().all(|v| valid_output(v, depth + 1)),
            Value::Object(map) => map
                .iter()
                .all(|(k, v)| !k.contains('\0') && valid_output(v, depth + 1)),
            _ => true,
        }
}
