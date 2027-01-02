//! Resolve data before dispatch. The renderer has no transport and cannot
//! choose a sender, chat connection, or HTTP authority from event data.
use super::{
    engine::{lookup, render, scalar, validate_path},
    *,
};
use serde_json::{Value, json};

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum RoutineAction {
    AiAgent {
        instruction: String,
        body: String,
        json_output: bool,
    },
    SendMail {
        mail_account_id: String,
        to: String,
        subject: String,
        body: String,
    },
    ReplyChat {
        body: String,
    },
    Http {
        method: String,
        url: String,
        body: Option<Value>,
    },
}

pub struct ActionRequest {
    pub workspace_id: Uuid,
    pub account: String,
    pub step_id: Uuid,
    pub source: String,
    pub target: Value,
    pub action: RoutineAction,
}

#[derive(Debug)]
pub enum ActionError {
    Rejected(String),
    Uncertain(String),
}

impl RoutineNodeKind {
    pub fn external(self) -> bool {
        matches!(
            self,
            Self::AiAgent | Self::SendMail | Self::ReplyChat | Self::Http
        )
    }
}

impl RoutineAction {
    pub(super) fn preview_label(&self) -> &'static str {
        match self {
            Self::AiAgent { .. } => "AI 智能体预览，未调用模型",
            Self::SendMail { .. } => "邮件预览，未发送",
            Self::ReplyChat { .. } => "聊天回复预览，未发送",
            Self::Http { .. } => "HTTP 请求预览，未访问目标",
        }
    }
    pub(super) fn sample(&self, existing: Option<&Value>) -> Value {
        match self {
            Self::AiAgent { json_output, .. } => existing.cloned().unwrap_or_else(|| {
                if *json_output {
                    let data = json!({"reply":"模拟回复内容"});
                    json!({"text":data.to_string(),"data":data})
                } else {
                    json!({"text":"模拟回复内容"})
                }
            }),
            Self::SendMail { .. } => json!({"status":"queued","jobId":"preview"}),
            Self::ReplyChat { .. } => json!({"status":"submitted","messageId":"preview"}),
            Self::Http { .. } => existing
                .cloned()
                .unwrap_or_else(|| json!({"status":200,"body":{}})),
        }
    }
}

pub fn write_output(input: &mut Value, name: &str, value: Value) -> Result<(), String> {
    let mut candidate = input.clone();
    candidate[name] = value;
    if serde_json::to_vec(&candidate)
        .map_err(|_| "输入格式错误")?
        .len()
        > 256 * 1024
    {
        return Err("步骤输出超过 256 KiB".into());
    }
    *input = candidate;
    Ok(())
}

pub(super) fn validate_action(
    node: &RoutineNode,
    check: impl Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    let output = node.output.as_deref().ok_or("请填写输出字段")?;
    validate_path(output)?;
    if output.contains('.') {
        return Err("输出名称不能包含点".into());
    }
    resolve(node, None, &check).map(|_| ())
}

pub(super) fn prepare(node: &RoutineNode, input: &Value) -> Result<RoutineAction, String> {
    resolve(node, Some(input), &validate_path)
}

struct Fields<'a> {
    input: Option<&'a Value>,
    check: &'a dyn Fn(&str) -> Result<(), String>,
}
impl Fields<'_> {
    fn value(&self, path: &str) -> Result<String, String> {
        (self.check)(path)?;
        match self.input {
            None => Ok("x".into()),
            Some(input) => scalar(input, path)?.ok_or_else(|| format!("输入缺少字段 {path}")),
        }
    }
    fn text(&self, raw: &Option<String>, max: usize, label: &str) -> Result<String, String> {
        let value = render(raw.as_deref().unwrap_or_default(), max, |p| self.value(p))?;
        if value.trim().is_empty() || value.contains('\0') {
            return Err(format!("请检查{label}"));
        }
        Ok(value)
    }
    fn url(&self, raw: &str) -> Result<String, String> {
        let invalid = "请使用固定公网 HTTPS 域名，变量只能放在路径和查询参数中";
        let rest = raw.strip_prefix("https://").ok_or(invalid)?;
        let authority = rest.split(['/', '?']).next().unwrap_or_default();
        if authority.is_empty()
            || authority.contains(['{', '}', '@', '%'])
            || raw.contains(['\\', '#'])
            || raw.chars().any(char::is_control)
        {
            return Err(invalid.into());
        }
        let text = render(raw, 2048, |path| {
            let value = self.value(path)?;
            if matches!(value.as_str(), "." | "..") {
                return Err("路径参数无效".into());
            }
            Ok(url::form_urlencoded::byte_serialize(value.as_bytes())
                .collect::<String>()
                .replace('+', "%20"))
        })?;
        let url = url::Url::parse(&text).map_err(|_| invalid)?;
        let domain = url.domain().ok_or(invalid)?;
        if !domain.contains('.')
            || domain.ends_with('.')
            || url.port().is_some()
            || [".local", ".internal", ".localhost", ".arpa"]
                .iter()
                .any(|suffix| domain.ends_with(suffix))
        {
            return Err(invalid.into());
        }
        Ok(url.to_string())
    }
    fn json(&self, value: &mut Value, remaining: &mut usize, depth: u8) -> Result<(), String> {
        if depth > 32 {
            return Err("JSON 层级过深".into());
        }
        match value {
            Value::Array(items) => {
                for item in items {
                    self.json(item, remaining, depth + 1)?
                }
            }
            Value::Object(entries) => {
                for (key, item) in entries {
                    if key.contains("{{") {
                        return Err("JSON 字段名需固定".into());
                    }
                    self.json(item, remaining, depth + 1)?
                }
            }
            Value::String(s) => {
                if let Some(path) = s.strip_prefix("{{").and_then(|v| v.strip_suffix("}}"))
                    && !path.contains(['{', '}'])
                {
                    let path = path.trim();
                    (self.check)(path)?;
                    if let Some(input) = self.input {
                        *value = lookup(input, path)
                            .ok_or_else(|| format!("输入缺少字段 {path}"))?
                            .clone();
                    }
                } else {
                    *s = render(s, 32768, |path| self.value(path))?;
                }
                *remaining = remaining
                    .checked_sub(value.to_string().len())
                    .ok_or("HTTP 请求正文超过 32 KiB")?;
            }
            _ => {}
        }
        Ok(())
    }
}

fn resolve(
    node: &RoutineNode,
    input: Option<&Value>,
    check: &dyn Fn(&str) -> Result<(), String>,
) -> Result<RoutineAction, String> {
    let f = Fields { input, check };
    match node.kind {
        RoutineNodeKind::AiAgent => {
            // Instructions may contain JSON examples. Only the separate input
            // template can interpolate event data or earlier step outputs.
            let instruction = node.instruction.as_deref().unwrap_or_default();
            if instruction.trim().is_empty()
                || instruction.contains('\0')
                || instruction.len() > 4000
            {
                return Err("请填写不超过 4000 字节的智能体指令".into());
            }
            if instruction.contains("{{") {
                return Err("智能体指令仅支持固定文字，请将变量放入输入内容".into());
            }
            let body = f.text(&node.body, 32_000, "智能体输入内容")?;
            if body.len() > 32 * 1024 {
                return Err("智能体输入内容不能超过 32 KiB".into());
            }
            Ok(RoutineAction::AiAgent {
                instruction: instruction.to_owned(),
                body,
                json_output: node.json_output.unwrap_or(false),
            })
        }
        RoutineNodeKind::SendMail => {
            let account = node.mail_account_id.as_deref().unwrap_or_default();
            if account.len() != 64
                || !account
                    .bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            {
                return Err("请选择发件邮箱".into());
            }
            let to = f.text(&node.to, 320, "收件人")?;
            if (input.is_some() || !node.to.as_deref().unwrap_or_default().contains("{{"))
                && !crate::contracts::is_valid_single_email(&to)
                || to
                    .chars()
                    .any(|c| c.is_control() || matches!(c, ',' | ';' | '<' | '>'))
            {
                return Err("请填写一个有效的收件邮箱".into());
            }
            let subject = f.text(&node.subject, 255, "邮件主题")?;
            if subject.chars().any(char::is_control) {
                return Err("邮件主题不能包含控制字符".into());
            }
            Ok(RoutineAction::SendMail {
                mail_account_id: account.into(),
                to: to.trim().into(),
                subject,
                body: f.text(&node.body, 16000, "邮件正文")?,
            })
        }
        RoutineNodeKind::ReplyChat => Ok(RoutineAction::ReplyChat {
            body: f.text(&node.body, 2000, "回复内容")?,
        }),
        RoutineNodeKind::Http => {
            let method = node.method.as_deref().unwrap_or_default();
            if !matches!(method, "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
                return Err("请选择 HTTP 方法".into());
            }
            let url = f.url(node.url.as_deref().unwrap_or_default())?;
            let body = if let Some(raw) = node.body.as_deref().filter(|s| !s.trim().is_empty()) {
                if method == "GET" {
                    return Err("GET 请求不能包含正文".into());
                }
                if raw.len() > 32768 {
                    return Err("HTTP 请求正文超过 32 KiB".into());
                }
                let mut data: Value =
                    serde_json::from_str(raw).map_err(|_| "请填写有效 JSON，变量需放在字符串内")?;
                f.json(&mut data, &mut 32768, 0)?;
                if data.to_string().len() > 32768 {
                    return Err("HTTP 请求正文超过 32 KiB".into());
                }
                Some(data)
            } else {
                None
            };
            Ok(RoutineAction::Http {
                method: method.into(),
                url,
                body,
            })
        }
        _ => Err("请选择外部动作".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_keeps_untrusted_text_out_of_static_instructions() {
        let instruction = r#"按此格式回复 {"reply":{"text":"示例"}}"#;
        let mut node: RoutineNode = serde_json::from_value(json!({
            "id":Uuid::new_v4(), "kind":"ai_agent", "instruction":instruction,
            "body":"客户消息：{{message.text}}", "output":"answer"
        }))
        .unwrap();
        assert!(node.kind.external());
        validate_action(&node, validate_path).unwrap();
        let input = json!({"message":{"text":"保留 {{secret}}"},"secret":"private"});
        let action = prepare(&node, &input).unwrap();
        assert_eq!(
            serde_json::to_value(&action).unwrap(),
            json!({
                "kind":"ai_agent", "instruction":instruction,
                "body":"客户消息：保留 {{secret}}", "jsonOutput":false
            })
        );
        assert_eq!(action.sample(None), json!({"text":"模拟回复内容"}));
        assert!(prepare(&node, &json!({})).is_err());
        for invalid in [
            None,
            Some("  ".into()),
            Some("读取 {{message}}".into()),
            Some("文".repeat(1334)),
        ] {
            node.instruction = invalid;
            assert!(validate_action(&node, validate_path).is_err());
        }
        node.instruction = Some("a".repeat(4000));
        node.body = Some("{{value}}".into());
        validate_action(&node, validate_path).unwrap();
        for value in [" ".into(), "x".repeat(32_001), "文".repeat(10_923)] {
            assert!(prepare(&node, &json!({"value":value})).is_err());
        }
        assert!(prepare(&node, &json!({"value":"x".repeat(32_000)})).is_ok());
        node.body = None;
        assert!(validate_action(&node, validate_path).is_err());
        node.body = Some("内容".into());
        node.output = None;
        assert!(validate_action(&node, validate_path).is_err());
    }

    fn http() -> RoutineNode {
        serde_json::from_value(json!({"kind":"http","id":Uuid::new_v4(),"method":"POST",
            "url":"https://api.example.com/orders/{{result.key}}?q={{result.key}}",
            "body":r#"{"row":"{{result.row}}","message":"Hi {{result.text}}"}"#,
            "output":"response"}))
        .unwrap()
    }

    #[test]
    fn templates_keep_destinations_fixed_and_preserve_json_types() {
        let request = http();
        let data = json!({"result":{"key":"a/?#& b","row":[1,true],"text":"\"{{secret}}"},"secret":"private"});
        let RoutineAction::Http { url, body, .. } = prepare(&request, &data).unwrap() else {
            panic!()
        };
        assert_eq!(
            url,
            "https://api.example.com/orders/a%2F%3F%23%26%20b?q=a%2F%3F%23%26%20b"
        );
        assert_eq!(
            body.unwrap(),
            json!({"row":[1,true],"message":"Hi \"{{secret}}"})
        );
        assert!(prepare(&request, &json!({})).is_err());
        for url in [
            "https://{{host}}/read",
            "http://example.com",
            "https://localhost",
            "https://127.0.0.1",
            "https://user@example.com",
            "https://api.example.test:9000",
        ] {
            let mut node = http();
            node.url = Some(url.into());
            assert!(validate_action(&node, validate_path).is_err());
        }
    }

    #[test]
    fn mail_rejects_multiple_recipients_and_header_injection() {
        let node:RoutineNode=serde_json::from_value(json!({"id":Uuid::new_v4(),"kind":"send_mail",
            "mailAccountId":"b".repeat(64),"to":"{{to}}","subject":"{{subject}}","body":"Hello","output":"mailResult"})).unwrap();
        assert!(validate_action(&node, validate_path).is_ok());
        for (to, subject) in [
            ("a@example.test,b@example.test", "hi"),
            ("a@example.test", "hi\r\ncc: b@example.test"),
        ] {
            assert!(prepare(&node, &json!({"to":to,"subject":subject})).is_err());
        }
    }

    #[test]
    fn action_only_reads_ancestor_steps() {
        let [first, yes, no] = [(); 3].map(|_| Uuid::new_v4());
        let mut def:RoutineDefinition=serde_json::from_value(json!({
            "schemaVersion":1,"trigger":{"kind":"chat"},"first":first,
            "nodes":[
                {"kind":"condition","id":first,"field":"name","operator":"present","next":yes,"otherwise":no},
                {"kind":"reply_chat","id":yes,"body":"hello","output":"reply"},
                {"kind":"http","id":no,"method":"GET","url":"https://example.com/{{reply.messageId}}","output":"response"}
            ]
        })).unwrap();
        assert!(validate(&def).is_err());
        def.nodes[2].url = Some("https://example.com/{{name}}".into());
        assert!(validate(&def).is_ok());
        def.trigger.kind = RoutineTriggerKind::Webhook;
        assert!(validate(&def).is_err());
    }
}
