use super::*;
use crate::task_contracts::{
    CreateTaskRequest, TaskOriginType, TaskReminderPreset, TaskStatus, UpsertTaskReminderInput,
    validate_task_title,
};
use chrono::{Datelike, Duration, NaiveTime, TimeZone};
use chrono_tz::Tz;
use dom_query::Document;
use petgraph::{algo::toposort, graph::DiGraph};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Debug)]
pub struct StepResult {
    pub next: Option<Uuid>,
    pub action: Option<RoutineAction>,
    pub summary: String,
    pub task: Option<CreateTaskRequest>,
    pub customer_ref: Option<String>,
    pub delay_minutes: u32,
}

pub fn next_fire(
    trigger: &RoutineTrigger,
    after: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, String> {
    if trigger.kind != RoutineTriggerKind::Schedule {
        return Ok(None);
    }
    let tz: Tz = trigger
        .timezone
        .as_deref()
        .unwrap_or_default()
        .parse()
        .map_err(|_| "请选择有效的时区")?;
    let time = trigger.time.as_deref().unwrap_or_default();
    if !crate::validation::is_valid_time(time) {
        return Err("时间请使用 HH:MM 格式".into());
    }
    let time = NaiveTime::parse_from_str(time, "%H:%M").map_err(|_| "无效时间")?;
    if trigger.weekday.is_some_and(|day| !(1..=7).contains(&day)) {
        return Err("请选择周一至周日".into());
    }
    let start = after.with_timezone(&tz).date_naive();
    // A nonexistent wall time skips that day. A repeated wall time fires once.
    // Search two weeks to cover a weekly slot lost to a clock change.
    for offset in 0..=14 {
        let date = start
            .checked_add_signed(Duration::days(offset))
            .ok_or("日期超出范围")?;
        if trigger
            .weekday
            .is_some_and(|day| day as u32 != date.weekday().number_from_monday())
        {
            continue;
        }
        if let Some(at) = tz.from_local_datetime(&date.and_time(time)).earliest()
            && at > after
        {
            return Ok(Some(at.with_timezone(&Utc)));
        }
    }
    Err("无法计算下一次运行时间".into())
}

fn output_name(node: &RoutineNode) -> Option<&str> {
    match node.kind {
        kind if kind.external() => node.output.as_deref(),
        RoutineNodeKind::Html | RoutineNodeKind::Extract | RoutineNodeKind::Script => {
            node.output.as_deref()
        }
        _ => None,
    }
}

pub fn validate(def: &RoutineDefinition) -> Result<(), String> {
    validate_graph(def, true)
}

pub fn validate_draft(def: &RoutineDefinition) -> Result<(), String> {
    validate_graph(def, false)
}

fn validate_graph(def: &RoutineDefinition, publishing: bool) -> Result<(), String> {
    if def.schema_version != 1 {
        return Err("不支持此规则版本".into());
    }
    if def
        .nodes
        .iter()
        .filter(|n| n.kind == RoutineNodeKind::Script)
        .count()
        > 8
    {
        return Err("每条例行任务最多可添加 8 个 JS 脚本".into());
    }
    if def.trigger.channel.is_some() && def.trigger.kind != RoutineTriggerKind::Chat {
        return Err("请选择有效的聊天渠道".into());
    }
    if let Some(account) = def.trigger.source_account_id.as_deref()
        && (!matches!(
            def.trigger.kind,
            RoutineTriggerKind::Chat | RoutineTriggerKind::Mail
        ) || account.trim().is_empty()
            || account.len() > 256
            || account.trim() != account)
    {
        return Err("请检查来源账号".into());
    }
    for node in &def.nodes {
        if publishing
            && node.kind == RoutineNodeKind::ReplyChat
            && def.trigger.kind != RoutineTriggerKind::Chat
        {
            return Err("回复聊天消息需要使用聊天消息触发".into());
        }
        if node
            .code
            .as_ref()
            .is_some_and(|c| c.len() > 8192 || node.kind != RoutineNodeKind::Script)
        {
            return Err("仅脚本节点可填写代码，最多 8 KiB".into());
        }
    }
    if publishing {
        next_fire(&def.trigger, Utc::now())?;
    }
    if !(1..=64).contains(&def.nodes.len()) {
        return Err("请配置 1 至 64 个步骤".into());
    }
    let mut graph = DiGraph::<(), ()>::new();
    let mut positions = HashMap::new();
    for node in &def.nodes {
        if node.id.is_nil() || positions.insert(node.id, graph.add_node(())).is_some() {
            return Err("步骤编号为空或重复".into());
        }
    }
    if !positions.contains_key(&def.first) {
        return Err("请选择触发后的第一个步骤".into());
    }
    let mut parents = HashMap::new();
    for node in &def.nodes {
        if node.kind != RoutineNodeKind::Condition && node.otherwise.is_some() {
            return Err("只有条件步骤可以设置否分支".into());
        }
        for id in [node.next, node.otherwise].into_iter().flatten() {
            let to = positions.get(&id).ok_or("下一步不存在")?;
            if id == def.first || parents.insert(id, node.id).is_some() {
                return Err("不能连回首步或合并多个分支".into());
            }
            graph.add_edge(positions[&node.id], *to, ());
        }
    }
    let order = toposort(&graph, None).map_err(|_| "步骤之间不能形成循环")?;
    // With no joins or cycles, every step but the entry must have exactly one parent.
    if parents.len() + 1 != def.nodes.len() {
        return Err("存在未连接的步骤".into());
    }
    if !publishing {
        return Ok(());
    }
    let outputs: HashSet<_> = def.nodes.iter().filter_map(output_name).collect();
    let mut fields = vec![HashSet::new(); def.nodes.len()];
    for index in order {
        let node = &def.nodes[index.index()];
        let mut available = parents
            .get(&node.id)
            .map(|p| fields[positions[p].index()].clone())
            .unwrap_or_default();
        // A transform can replace its own input (html -> html). Sibling
        // branches must never read another branch's generated fields.
        if !node.kind.external() {
            available.extend(output_name(node));
        }
        let check = |field: &str| -> Result<(), String> {
            validate_path(field)?;
            let root = field.split('.').next().unwrap_or_default();
            if outputs.contains(root) && !available.contains(root) {
                return Err(format!("当前分支尚未生成字段 {root}"));
            }
            Ok(())
        };
        validate_node(node, check).map_err(|e| format!("第 {} 步：{e}", index.index() + 1))?;
        available.extend(output_name(node));
        fields[index.index()] = available;
    }
    Ok(())
}

fn validate_node(
    node: &RoutineNode,
    check: impl Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    match node.kind {
        RoutineNodeKind::AiAgent
        | RoutineNodeKind::SendMail
        | RoutineNodeKind::ReplyChat
        | RoutineNodeKind::Http => {
            actions::validate_action(node, check)?;
        }
        RoutineNodeKind::Html | RoutineNodeKind::Extract | RoutineNodeKind::Script => {
            if node.kind == RoutineNodeKind::Script {
                if node.code.as_deref().is_none_or(|s| s.trim().is_empty()) {
                    return Err("请填写 JavaScript 代码".into());
                }
            } else {
                check(node.field.as_deref().unwrap_or_default())?;
            }
            let output = node.output.as_deref().unwrap_or_default();
            if output.contains('.') {
                return Err("输出名称不能包含点".into());
            }
            validate_path(output)?;
        }
        RoutineNodeKind::Condition => {
            check(node.field.as_deref().unwrap_or_default())?;
            if node.operator.ok_or("请选择判断方式")? != RoutineOperator::Present {
                let value = node.value.as_deref().unwrap_or_default();
                if value.trim().is_empty() || value.chars().count() > 1024 {
                    return Err("判断内容应为 1 至 1024 个字符".into());
                }
            }
            if node.next.is_none() && node.otherwise.is_none() {
                return Err("请至少连接一个条件分支".into());
            }
        }
        RoutineNodeKind::Delay => {
            if !matches!(node.minutes, Some(1..=525600)) || node.next.is_none() {
                return Err("请设置 1 至 525600 分钟的延时并连接下一步".into());
            }
        }
        RoutineNodeKind::Task => {
            let title = node.title.as_deref().unwrap_or_default();
            validate_task_title(title)?;
            for (template, limit) in [
                (title, 240),
                (node.description.as_deref().unwrap_or_default(), 8000),
                (node.customer_label.as_deref().unwrap_or_default(), 240),
                (node.customer_ref.as_deref().unwrap_or_default(), 200),
            ] {
                render(template, limit, |path| {
                    check(path)?;
                    Ok(String::new())
                })?;
            }
            if node
                .due_hours
                .is_some_and(|hours| !(1..=8760).contains(&hours))
            {
                return Err("截止时间应为 1 至 8760 小时后".into());
            }
            if node.remind == Some(true) && node.due_hours.is_none() {
                return Err("开启提醒前请先设置截止时间".into());
            }
            if node
                .assignee
                .as_ref()
                .is_some_and(|v| v.chars().count() > 200 || v.contains("{{"))
            {
                return Err("负责人请使用固定名称且不超过 200 个字符".into());
            }
        }
    }
    Ok(())
}

pub(super) fn validate_path(path: &str) -> Result<(), String> {
    if path.len() > 160
        || path.split('.').any(|part| {
            part.is_empty()
                || !part
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-'))
        })
    {
        return Err("请用点分隔字段，例如 customer.name".into());
    }
    Ok(())
}

pub(super) fn lookup<'a>(input: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(input, |value, key| {
        if value.is_array() {
            value.get(key.parse::<usize>().ok()?)
        } else {
            value.get(key)
        }
    })
}

pub(super) fn scalar(input: &Value, path: &str) -> Result<Option<String>, String> {
    let Some(value) = lookup(input, path) else {
        return Ok(None);
    };
    match value {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s.clone())),
        Value::Number(_) | Value::Bool(_) => Ok(Some(value.to_string())),
        _ => Err(format!("字段 {path} 需要是文字、数字或布尔值")),
    }
}

// Parse each template once. Inserted values are always literal, even if they contain braces.
pub(super) fn render(
    mut template: &str,
    max_chars: usize,
    mut lookup: impl FnMut(&str) -> Result<String, String>,
) -> Result<String, String> {
    let mut text = String::new();
    while let Some((prefix, tail)) = template.split_once("{{") {
        let Some((field, rest)) = tail.split_once("}}") else {
            return Err("模板缺少结束符 }}".into());
        };
        if prefix.contains("}}") {
            return Err("模板缺少开始符 {{".into());
        }
        let path = field.trim();
        validate_path(path)?;
        text.push_str(prefix);
        text.push_str(&lookup(path)?);
        if text.len() > 4 * max_chars {
            return Err(format!("模板结果不能超过 {max_chars} 个字符"));
        }
        template = rest;
    }
    if template.contains("}}") {
        return Err("模板缺少开始符 {{".into());
    }
    text.push_str(template);
    if text.chars().count() > max_chars {
        return Err(format!("模板结果不能超过 {max_chars} 个字符"));
    }
    Ok(text)
}

fn clean_html(html: &str) -> Result<String, String> {
    if html.len() > 128 * 1024 {
        return Err("HTML 不能超过 128 KiB".into());
    }
    let document = Document::from(html);
    document
        .select("head,script,style,template,noscript,iframe,[hidden]")
        .remove();
    Ok(document
        .select("body")
        .formatted_text()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" "))
}

fn task_request(
    node: &RoutineNode,
    input: &Value,
    now: DateTime<Utc>,
) -> Result<CreateTaskRequest, String> {
    let lookup = |path: &str| scalar(input, path)?.ok_or_else(|| format!("输入缺少字段 {path}"));
    let title = render(node.title.as_deref().unwrap_or_default(), 240, lookup)?;
    let due_at = node
        .due_hours
        .map(|hours| {
            now.checked_add_signed(Duration::hours(i64::from(hours)))
                .ok_or("截止时间超出范围")
        })
        .transpose()?;
    Ok(CreateTaskRequest {
        title: validate_task_title(&title)?,
        description: node
            .description
            .as_deref()
            .map(|v| render(v, 8000, lookup))
            .transpose()?,
        status: Some(TaskStatus::NotStarted),
        priority: node.priority,
        action_type: node.action_type,
        origin_type: Some(TaskOriginType::Routine),
        assignee: node.assignee.clone(),
        customer_label: node
            .customer_label
            .as_deref()
            .map(|v| render(v, 240, lookup))
            .transpose()?,
        order_ref: None,
        due_at,
        due_has_time: Some(due_at.is_some()),
        links: vec![],
        reminder: (node.remind == Some(true)).then_some(UpsertTaskReminderInput {
            preset: TaskReminderPreset::AtDue,
            remind_at: None,
            recipient_subject: None,
        }),
        // The store binds this intent to the durable run and node IDs.
        idempotency_key: None,
    })
}

pub type ScriptFuture<'a> =
    std::pin::Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>>;
pub type ScriptExecutor = for<'a> fn(&'a str, &'a Value) -> ScriptFuture<'a>;

/// Execute one node of a published definition. The caller persists the changed
/// input and the returned intent in the same transaction as the next step.
pub async fn execute(
    node: &RoutineNode,
    input: &mut Value,
    now: DateTime<Utc>,
    script: ScriptExecutor,
) -> Result<StepResult, String> {
    if !input.is_object() {
        return Err("输入必须是 JSON 对象".into());
    }
    let mut result = StepResult {
        next: node.next,
        action: None,
        summary: String::new(),
        task: None,
        customer_ref: None,
        delay_minutes: 0,
    };
    let field = node.field.as_deref().unwrap_or_default();
    result.summary = match node.kind {
        RoutineNodeKind::AiAgent
        | RoutineNodeKind::SendMail
        | RoutineNodeKind::ReplyChat
        | RoutineNodeKind::Http => {
            let action = actions::prepare(node, input)?;
            let summary = action.preview_label();
            result.action = Some(action);
            summary.into()
        }
        RoutineNodeKind::Html | RoutineNodeKind::Extract | RoutineNodeKind::Script => {
            let output = node.output.as_deref().ok_or("请设置输出名称")?;
            let html = node.kind == RoutineNodeKind::Html;
            let value = if node.kind == RoutineNodeKind::Script {
                script(node.code.as_deref().ok_or("缺少脚本")?, input).await?
            } else {
                let value = scalar(input, field)?.ok_or_else(|| format!("输入缺少字段 {field}"))?;
                Value::String(if html { clean_html(&value)? } else { value })
            };
            write_output(input, output, value)?;
            if node.kind == RoutineNodeKind::Script {
                "已执行 JavaScript"
            } else if html {
                "已清理 HTML"
            } else {
                "已提取字段"
            }
            .into()
        }
        RoutineNodeKind::Condition => {
            let actual = scalar(input, field)?;
            let expected = node.value.as_deref().unwrap_or_default();
            let operator = node.operator.ok_or("请选择判断方式")?;
            let matched = actual.is_some_and(|value| match operator {
                RoutineOperator::Contains => value.contains(expected),
                RoutineOperator::Equals => value == expected,
                RoutineOperator::Present => !value.trim().is_empty(),
            });
            if matched {
                "满足条件".into()
            } else {
                result.next = node.otherwise;
                "未满足条件".into()
            }
        }
        RoutineNodeKind::Delay => {
            result.delay_minutes = node.minutes.ok_or("请设置延时")?;
            format!("等待 {} 分钟", result.delay_minutes)
        }
        RoutineNodeKind::Task => {
            result.task = Some(task_request(node, input, now)?);
            if let Some(template) = node
                .customer_ref
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                let reference = render(template, 200, |path| {
                    scalar(input, path)?.ok_or_else(|| format!("输入缺少字段 {path}"))
                })?;
                if reference.trim().is_empty() {
                    return Err("客户编号为空".into());
                }
                result.customer_ref = Some(reference.trim().to_owned());
            }
            "创建待办".into()
        }
    };
    Ok(result)
}

pub async fn dry_run(
    def: &RoutineDefinition,
    sample_input: Value,
    script: ScriptExecutor,
) -> Result<RoutinePreview, String> {
    validate(def)?;
    // Only the original sample can override a mock response. Steps may reuse an output name.
    let mut input = sample_input.clone();
    let mut steps = Vec::new();
    let mut now = Utc::now();
    let mut next = Some(def.first);
    while let Some(id) = next {
        let (index, node) = def
            .nodes
            .iter()
            .enumerate()
            .find(|(_, n)| n.id == id)
            .ok_or("步骤不存在")?;
        let result = execute(node, &mut input, now, script)
            .await
            .map_err(|e| format!("第 {} 步：{e}", index + 1))?;
        let output_json = if let Some(action) = result.action {
            let name = node.output.as_deref().ok_or("缺少输出字段")?;
            let sample = action.sample(sample_input.get(name));
            write_output(&mut input, name, sample)?;
            Some(serde_json::to_string(&action).map_err(|_| "无法生成动作预览")?)
        } else {
            (node.kind == RoutineNodeKind::Script)
                .then(|| input[node.output.as_deref().unwrap_or_default()].to_string())
        };
        steps.push(RoutinePreviewStep {
            node_id: node.id,
            summary: result.summary,
            task_title: result.task.map(|task| task.title),
            output_json,
        });
        next = result.next;
        now += Duration::minutes(i64::from(result.delay_minutes));
    }
    Ok(RoutinePreview { steps })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn unexpected_script<'a>(_: &'a str, _: &'a Value) -> ScriptFuture<'a> {
        panic!("non-script nodes cannot run code")
    }

    #[tokio::test]
    async fn consecutive_agents_can_reuse_an_output_with_a_different_mode() {
        let [first, second, task] = [(); 3].map(|_| Uuid::new_v4());
        let rule: RoutineDefinition = serde_json::from_value(json!({
            "schemaVersion":1, "first":first, "trigger":{"kind":"manual"},
            "nodes":[
                {"id":first,"kind":"ai_agent","instruction":"总结","body":"询价",
                 "output":"aiResult","next":second},
                {"id":second,"kind":"ai_agent","instruction":"回复","jsonOutput":true,
                 "body":"{{aiResult.text}}","output":"aiResult","next":task},
                {"id":task,"kind":"task","title":"{{aiResult.data.reply}}"}
            ]
        }))
        .unwrap();
        let preview = dry_run(&rule, json!({}), unexpected_script).await.unwrap();
        let request: Value =
            serde_json::from_str(preview.steps[1].output_json.as_deref().unwrap()).unwrap();
        assert_eq!(request["body"], "模拟回复内容");
        assert_eq!(preview.steps[2].task_title.as_deref(), Some("模拟回复内容"));
    }

    #[tokio::test]
    async fn agent_preview_passes_a_sample_to_later_steps_without_running_a_model() {
        let [agent, task] = [(); 2].map(|_| Uuid::new_v4());
        let mut rule: RoutineDefinition = serde_json::from_value(json!({
            "schemaVersion":1, "first":agent, "trigger":{"kind":"manual"},
            "nodes":[
                {"id":agent,"kind":"ai_agent","instruction":"起草回复","jsonOutput":true,
                 "body":"{{message}}","output":"answer","next":task},
                {"id":task,"kind":"task","title":"{{answer.data.reply}} {{answer.text}}"}
            ]
        }))
        .unwrap();
        let preview = dry_run(&rule, json!({"message":"询价"}), unexpected_script)
            .await
            .unwrap();
        assert!(preview.steps[0].summary.contains("AI 智能体"));
        let request: Value =
            serde_json::from_str(preview.steps[0].output_json.as_deref().unwrap()).unwrap();
        assert_eq!(request["body"], "询价");
        assert_eq!(request["jsonOutput"], true);
        assert_eq!(
            preview.steps[1].task_title.as_deref(),
            Some(r#"模拟回复内容 {"reply":"模拟回复内容"}"#)
        );
        let sample =
            json!({"message":"询价","answer":{"data":{"reply":"已收到"},"text":"测试样本"}});
        let custom = dry_run(&rule, sample, unexpected_script).await.unwrap();
        assert_eq!(
            custom.steps[1].task_title.as_deref(),
            Some("已收到 测试样本")
        );
        rule.nodes[0].body = Some("{{answer.data.reply}}".into());
        assert!(
            validate(&rule).is_err(),
            "the agent cannot consume its own result"
        );
    }

    fn inquiry_rule() -> RoutineDefinition {
        let [html, condition, extract, task, other] = [1, 2, 3, 4, 5].map(Uuid::from_u128);
        serde_json::from_value(json!({
            "schemaVersion": 1, "trigger": {"kind":"webhook"}, "first": html,
            "nodes": [
                {"id":html, "kind":"html", "field":"body.html", "output":"text", "next":condition},
                {"id":condition, "kind":"condition", "field":"text", "operator":"contains",
                 "value":"报价", "next":extract, "otherwise":other},
                {"id":extract, "kind":"extract", "field":"sender.name", "output":"customer", "next":task},
                {"id":task, "kind":"task", "title":"跟进 {{ customer }}", "description":"{{text}}",
                 "dueHours":24, "priority":"high", "remind":true},
                {"id":other, "kind":"task", "title":"其他问题"}
            ]
        })).unwrap()
    }

    #[tokio::test]
    async fn dry_run_follows_only_the_selected_branch() {
        let mut rule = inquiry_rule();
        let input = json!({"body":{"html":"<div>请<b>报价</b></div>"},"sender":{"name":"林女士"}});
        let result = dry_run(&rule, input, unexpected_script).await.unwrap();
        assert_eq!(result.steps.len(), 4);
        assert_eq!(
            result.steps.last().unwrap().task_title.as_deref(),
            Some("跟进 林女士")
        );

        let no_quote = json!({"body":{"html":"<script>报价</script><p>询问物流</p>"}});
        let result = dry_run(&rule, no_quote.clone(), unexpected_script)
            .await
            .unwrap();
        assert_eq!(result.steps.len(), 3);
        assert_eq!(
            result.steps.last().unwrap().task_title.as_deref(),
            Some("其他问题")
        );
        rule.nodes[1].otherwise = None;
        rule.nodes.pop();
        let skipped = dry_run(&rule, no_quote, unexpected_script).await.unwrap();
        assert_eq!(skipped.steps.len(), 2);
        assert!(skipped.steps.iter().all(|step| step.task_title.is_none()));
    }

    #[tokio::test]
    async fn untrusted_values_are_literal_and_cannot_grant_access() {
        let rule = inquiry_rule();
        let task = &rule.nodes[3];
        let mut input = json!({"customer":"{{text}}","text":"原始内容", "assignee":"unknown", "idempotencyKey":"spoof"});
        let now = Utc::now();
        let request = execute(task, &mut input, now, unexpected_script)
            .await
            .unwrap()
            .task
            .unwrap();
        assert_eq!(request.title, "跟进 {{text}}");
        assert_eq!(request.due_at, Some(now + Duration::hours(24)));
        assert_eq!(request.origin_type, Some(TaskOriginType::Routine));
        assert_eq!(request.reminder.unwrap().preset, TaskReminderPreset::AtDue);
        assert!(request.assignee.is_none() && request.idempotency_key.is_none());
        assert!(
            execute(task, &mut json!({"text":"内容"}), now, unexpected_script)
                .await
                .is_err()
        );
        assert!(
            execute(
                task,
                &mut json!({"customer":"a".repeat(241),"text":""}),
                now,
                unexpected_script
            )
            .await
            .is_err()
        );
    }

    #[test]
    fn publish_rejects_invalid_graphs_and_fields() {
        let mut rule = inquiry_rule();
        rule.nodes[4].title = Some("{{customer}}".into());
        assert!(
            validate(&rule).is_err(),
            "field only available on yes branch"
        );
        rule.nodes[4].title = Some("{{unclosed".into());
        assert!(validate(&rule).is_err());
        let mut rule = inquiry_rule();
        rule.nodes[4].next = Some(rule.first);
        assert!(validate(&rule).is_err(), "cycle");
        rule.nodes[4].next = rule.nodes[2].next;
        assert!(validate(&rule).is_err(), "join");
        rule.nodes[4].next = Some(Uuid::new_v4());
        assert!(validate(&rule).is_err(), "missing node");
        rule.nodes[4].next = None;
        rule.nodes[1].otherwise = None;
        assert!(validate(&rule).is_err(), "unreachable node");
    }

    #[tokio::test]
    async fn delay_returns_a_durable_intent_and_preview_does_not_sleep() {
        let mut rule = inquiry_rule();
        let mut delay = rule.nodes[2].clone();
        delay.id = Uuid::new_v4();
        delay.kind = RoutineNodeKind::Delay;
        delay.minutes = Some(15);
        rule.nodes[2].next = Some(delay.id);
        rule.nodes.push(delay.clone());
        let step = execute(&delay, &mut json!({}), Utc::now(), unexpected_script)
            .await
            .unwrap();
        assert_eq!(step.delay_minutes, 15);
        assert_eq!(step.next, Some(rule.nodes[3].id));
        assert!(step.task.is_none());
        let input = json!({"body":{"html":"报价"},"sender":{"name":"客户"}});
        assert_eq!(
            dry_run(&rule, input, unexpected_script)
                .await
                .unwrap()
                .steps
                .len(),
            5
        );
        rule.nodes.last_mut().unwrap().minutes = Some(0);
        assert!(validate(&rule).is_err());
    }

    #[test]
    fn schedule_is_strictly_future_and_fires_once_per_wall_time() {
        let mut trigger = RoutineTrigger {
            kind: RoutineTriggerKind::Schedule,
            channel: None,
            source_account_id: None,
            time: Some("01:30".into()),
            timezone: Some("America/New_York".into()),
            weekday: None,
        };
        let first = "2025-11-02T05:30:00Z".parse::<DateTime<Utc>>().unwrap();
        assert_eq!(
            next_fire(&trigger, first - Duration::seconds(1)).unwrap(),
            Some(first)
        );
        assert_eq!(
            next_fire(&trigger, first).unwrap(),
            Some(first + Duration::hours(25))
        );
        trigger.weekday = Some(7);
        trigger.time = Some("02:30".into());
        let start = "2025-03-02T07:30:00Z".parse().unwrap();
        assert_eq!(
            next_fire(&trigger, start).unwrap(),
            Some("2025-03-16T06:30:00Z".parse().unwrap())
        );
        trigger.weekday = Some(0);
        assert!(next_fire(&trigger, start).is_err());
    }
}
