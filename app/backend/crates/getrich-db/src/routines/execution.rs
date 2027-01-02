use super::*;
use crate::jobs::{BackgroundJobQueue, JobTime};
use getrich_core::contracts::job_queue::JobDescriptor;
use getrich_core::task_contracts::{CreateTaskLinkInput, TaskLinkEntityType};
use serde_json::{Value, json};

pub const ROUTINE_QUEUE: &str = "routines";
pub const ROUTINE_JOB: &str = "routine.step";

const PUBLISHED:&str="SELECT r.id,r.workspace_id,r.account_subject,r.next_fire_at,v.revision,v.definition
    FROM facai.routines r JOIN facai.routine_versions v ON v.rule_id=r.id AND v.revision=r.published_revision";

async fn schedule_step(
    tx: &mut Tx<'_>,
    queue: &BackgroundJobQueue,
    step: Uuid,
    generation: i32,
    at: JobTime,
) -> Result<()> {
    let job = queue
        .enqueue_on(
            tx,
            ROUTINE_JOB,
            &step.to_string(),
            &format!("step:{step}:{generation}"),
            at,
            5,
            None,
        )
        .await
        .map_err(Error::Db)?
        .job;
    sqlx::query("UPDATE facai.routine_step_runs SET job_id=$2 WHERE id=$1")
        .bind(step)
        .bind(job.id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn add_step(
    tx: &mut Tx<'_>,
    queue: &BackgroundJobQueue,
    ws: Uuid,
    run: Uuid,
    node: Uuid,
    ordinal: i32,
    at: JobTime,
) -> Result<()> {
    let step = sqlx::query_scalar(
        "INSERT INTO facai.routine_step_runs(workspace_id,run_id,node_id,ordinal)
        VALUES($1,$2,$3,$4) RETURNING id",
    )
    .bind(ws)
    .bind(run)
    .bind(node)
    .bind(ordinal)
    .fetch_one(&mut **tx)
    .await?;
    schedule_step(tx, queue, step, 0, at).await
}

impl TaskStore {
    pub fn routine_queue(&self, ws: Uuid) -> BackgroundJobQueue {
        BackgroundJobQueue::new(self.pool().clone(), ws, ROUTINE_QUEUE).expect("valid queue name")
    }

    pub(super) async fn admit(
        &self,
        tx: &mut Tx<'_>,
        row: &PgRow,
        source: &str,
        key: &str,
        input: Value,
        target: Option<Value>,
    ) -> Result<Uuid> {
        let ws: Uuid = row.try_get("workspace_id")?;
        let id: Uuid = row.try_get("id")?;
        let account: &str = row.try_get("account_subject")?;
        let rule = row.try_get::<Json<RoutineDefinition>, _>("definition")?;
        if source == "manual"
            && rule
                .nodes
                .iter()
                .any(|n| n.kind == RoutineNodeKind::ReplyChat)
        {
            return Err(Error::Validation(
                "聊天回复需要真实入站会话，请使用试运行检查样本".into(),
            ));
        }
        let run=sqlx::query_scalar("INSERT INTO facai.routine_runs(workspace_id,account_subject,rule_id,revision,source,event_key,context,source_target)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(rule_id,source,event_key) DO NOTHING RETURNING id")
            .bind(ws).bind(account).bind(id).bind(row.try_get::<i32,_>("revision")?)
            .bind(source).bind(key).bind(input).bind(target).fetch_optional(&mut **tx).await?;
        if let Some(run) = run {
            add_step(
                tx,
                &self.routine_queue(ws),
                ws,
                run,
                rule.first,
                1,
                JobTime::AfterSeconds(0),
            )
            .await?;
            Ok(run)
        } else {
            Ok(sqlx::query_scalar(
                "SELECT id FROM facai.routine_runs WHERE rule_id=$1 AND source=$2 AND event_key=$3",
            )
            .bind(id)
            .bind(source)
            .bind(key)
            .fetch_one(&mut **tx)
            .await?)
        }
    }

    pub async fn start_routine(
        &self,
        account: &str,
        id: Uuid,
        request: Uuid,
        expected_revision: Option<i32>,
        input: Value,
    ) -> Result<RoutineRun> {
        let ws = self.resolve_workspace_id(account).await?;
        let mut tx = self.pool().begin().await?;
        let row=sqlx::query(&format!("{PUBLISHED} WHERE r.workspace_id=$1 AND r.account_subject=$2 AND r.id=$3 FOR SHARE OF r"))
            .bind(ws).bind(account).bind(id).fetch_optional(&mut *tx).await?.ok_or(Error::NotFound)?;
        let revision: i32 = row.try_get("revision")?;
        if expected_revision.is_some_and(|expected| expected != revision)
            || (expected_revision.is_none()
                && row
                    .try_get::<Json<RoutineDefinition>, _>("definition")?
                    .nodes
                    .iter()
                    .any(|n| n.kind.external()))
        {
            return Err(conflict());
        }
        let run = self
            .admit(&mut tx, &row, "manual", &request.to_string(), input, None)
            .await?;
        tx.commit().await?;
        self.one_run(account, run).await
    }

    pub async fn webhook_routine(
        &self,
        id: Uuid,
        nonce: Uuid,
        event: &str,
        input: Value,
    ) -> Result<Uuid> {
        let mut tx = self.pool().begin().await?;
        // Recheck the nonce under the same lock as admission to fence rotation or pause.
        let row = sqlx::query(&format!(
            "{PUBLISHED} WHERE r.id=$1 AND r.webhook_nonce=$2 AND r.enabled
            AND v.definition#>>'{{trigger,kind}}'='webhook' FOR SHARE OF r"
        ))
        .bind(id)
        .bind(nonce)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Error::NotFound)?;
        let run = self
            .admit(&mut tx, &row, "webhook", event, input, None)
            .await?;
        tx.commit().await?;
        Ok(run)
    }

    pub async fn schedule_routines(&self, allowed: impl Fn(&str) -> bool) -> Result<()> {
        let mut tx = self.pool().begin().await?;
        let rows = sqlx::query(&format!(
            "{PUBLISHED} WHERE r.enabled AND r.next_fire_at<=now()
            ORDER BY r.next_fire_at LIMIT 32 FOR UPDATE OF r SKIP LOCKED"
        ))
        .fetch_all(&mut *tx)
        .await?;
        for row in rows {
            if !allowed(row.try_get("account_subject")?) {
                sqlx::query(
                    "UPDATE facai.routines SET enabled=false,next_fire_at=NULL WHERE id=$1",
                )
                .bind(row.try_get::<Uuid, _>("id")?)
                .execute(&mut *tx)
                .await?;
                continue;
            }
            let slot: DateTime<Utc> = row.try_get("next_fire_at")?;
            let trigger = row
                .try_get::<Json<RoutineDefinition>, _>("definition")?
                .0
                .trigger;
            let fire = next_fire(&trigger, Utc::now().max(slot)).map_err(Error::Validation)?;
            let date = scheduled_date(&trigger, slot).map_err(Error::Validation)?;
            self.admit(
                &mut tx,
                &row,
                "schedule",
                &slot.to_rfc3339(),
                json!({"date":date}),
                None,
            )
            .await?;
            sqlx::query("UPDATE facai.routines SET next_fire_at=$2 WHERE id=$1")
                .bind(row.try_get::<Uuid, _>("id")?)
                .bind(fire)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn retry_routine(&self, account: &str, run: Uuid) -> Result<RoutineRun> {
        let ws = self.resolve_workspace_id(account).await?;
        let mut tx = self.pool().begin().await?;
        let (step, generation): (Uuid, i32) = sqlx::query_as(
            "WITH retryable AS (
                SELECT id FROM facai.routine_runs WHERE workspace_id=$1 AND account_subject=$2
                AND id=$3 AND status='failed' AND source_target IS DISTINCT FROM '{}'::jsonb FOR UPDATE)
            UPDATE facai.routine_step_runs s SET
            generation=generation+1,status='pending',summary='' FROM retryable a
            WHERE s.run_id=a.id AND s.status='failed' AND s.dispatch_state='ready' RETURNING s.id,s.generation",
        )
        .bind(ws)
        .bind(account)
        .bind(run)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(conflict)?;
        sqlx::query("UPDATE facai.routine_runs SET status='pending',finished_at=NULL WHERE id=$1")
            .bind(run)
            .execute(&mut *tx)
            .await?;
        schedule_step(
            &mut tx,
            &self.routine_queue(ws),
            step,
            generation,
            JobTime::AfterSeconds(0),
        )
        .await?;
        tx.commit().await?;
        self.one_run(account, run).await
    }

    pub async fn routine_workspaces(&self) -> Result<Vec<Uuid>> {
        // A lease expiring on the last allowed attempt can be finalized by another worker.
        // Lock the run before its step, as in withdrawal and manual retry.
        sqlx::query("WITH expired AS (
            SELECT s.id FROM facai.background_jobs j JOIN facai.routine_step_runs s ON s.job_id=j.id
            JOIN facai.routine_runs a ON a.id=s.run_id
            WHERE s.status='pending' AND j.status IN ('failed','blocked','cancelled')
            FOR UPDATE OF a SKIP LOCKED), missed AS (
            UPDATE facai.routine_step_runs s SET status='failed',
                summary=CASE WHEN s.dispatch_state='sending' THEN '发送结果未知，请在目标服务核实' ELSE '执行中断，请重试' END,
                dispatch_state=CASE WHEN s.dispatch_state='sending' THEN 'uncertain' ELSE s.dispatch_state END
            FROM expired WHERE s.id=expired.id AND s.status='pending' RETURNING s.run_id)
            UPDATE facai.routine_runs SET status='failed',finished_at=now() WHERE id IN (SELECT run_id FROM missed)")
            .execute(self.pool()).await?;
        Ok(sqlx::query_scalar("SELECT DISTINCT workspace_id FROM facai.background_jobs
            WHERE queue=$1 AND ((status='pending' AND next_run_at<=now()) OR (status='running' AND lease_until<=now()))")
            .bind(ROUTINE_QUEUE).fetch_all(self.pool()).await?)
    }

    pub async fn execute_routine_step<F>(
        &self,
        job: &JobDescriptor,
        allowed: impl Fn(&str) -> bool,
        script: ScriptExecutor,
        dispatch: impl FnOnce(ActionRequest) -> F,
    ) -> Result<()>
    where
        F: Future<Output = std::result::Result<Value, ActionError>>,
    {
        let ws = job.workspace_id;
        let row=sqlx::query("SELECT s.id AS step_id,s.dispatch_state,s.node_id,s.ordinal,s.run_id,a.account_subject,a.context,a.source,a.source_target,v.definition,
            facai.resolve_task_workspace_id(a.account_subject)=a.workspace_id AS authorized
            FROM facai.background_jobs j JOIN facai.routine_step_runs s ON s.job_id=j.id AND s.workspace_id=j.workspace_id
            JOIN facai.routine_runs a ON a.id=s.run_id
            JOIN facai.routine_versions v ON v.rule_id=a.rule_id AND v.revision=a.revision
            WHERE j.workspace_id=$1 AND j.id=$2 AND j.lease_token=$3 AND j.lease_until>clock_timestamp()
              AND j.status='running' AND s.status='pending'")
            .bind(ws).bind(job.id).bind(job.lease_token).fetch_optional(self.pool()).await?;
        let Some(row) = row else { return Ok(()) };
        let run: Uuid = row.try_get("run_id")?;
        let node_id: Uuid = row.try_get("node_id")?;
        let definition = row.try_get::<Json<RoutineDefinition>, _>("definition")?;
        let node = definition
            .nodes
            .iter()
            .find(|n| n.id == node_id)
            .ok_or(Error::NotFound)?;
        let mut input: Value = row.try_get("context")?;
        let now = Utc::now();
        let source: &str = row.try_get("source")?;
        let target = row
            .try_get::<Option<Value>, _>("source_target")?
            .unwrap_or_default();
        let mut dispatch_state: &str = row.try_get("dispatch_state")?;
        let mut result = if dispatch_state != "ready" {
            dispatch_state = "uncertain";
            Err("上次发送结果未知，已阻止重复执行，请在目标服务核实".into())
        } else if row.try_get("authorized")? && allowed(row.try_get("account_subject")?) {
            if self.source_current(ws, source, &target).await? {
                execute(node, &mut input, now, script).await
            } else {
                input = json!({});
                Err("消息来源已失效".into())
            }
        } else {
            Err("账号已无权访问工作区".into())
        };
        if let Ok(step) = &mut result
            && let Some(action) = step.action.take()
        {
            let step_id: Uuid = row.try_get("step_id")?;
            // Claim before any I/O, including mail queue admission. An expired
            // lease or an ambiguous delivery cannot enter the sender twice.
            let claimed=sqlx::query("WITH owned AS (
                SELECT id FROM facai.background_jobs WHERE workspace_id=$1 AND id=$2 AND lease_token=$3
                AND lease_until>clock_timestamp() AND status='running' FOR UPDATE)
                UPDATE facai.routine_step_runs s SET dispatch_state='sending'
                FROM owned WHERE s.job_id=owned.id AND s.id=$4 AND s.status='pending' AND s.dispatch_state='ready'")
                .bind(ws).bind(job.id).bind(job.lease_token).bind(step_id).execute(self.pool()).await?;
            if claimed.rows_affected() != 1 {
                return Ok(());
            }
            let req = ActionRequest {
                workspace_id: ws,
                account: row.try_get("account_subject")?,
                step_id,
                source: source.to_owned(),
                target: target.clone(),
                action,
            };
            match dispatch(req).await {
                Ok(output) => {
                    dispatch_state = "done";
                    step.summary = match node.kind {
                        RoutineNodeKind::AiAgent => "AI 智能体已生成结果".into(),
                        RoutineNodeKind::SendMail => "邮件已加入发件队列".into(),
                        RoutineNodeKind::ReplyChat => "聊天回复已提交".into(),
                        _ => format!("HTTP 请求成功 · {}", output["status"]),
                    };
                    if write_output(
                        &mut input,
                        node.output.as_deref().unwrap_or_default(),
                        output,
                    )
                    .is_err()
                    {
                        result = Err("动作已提交，返回数据超出上下文限制，已停止后续步骤".into());
                    }
                }
                Err(ActionError::Rejected(reason)) => result = Err(reason),
                Err(ActionError::Uncertain(reason)) => {
                    dispatch_state = "uncertain";
                    result = Err(reason);
                }
            }
        }
        // No open transaction or row locks during script evaluation. A stale
        // worker must discard its result before publishing any side effects.
        let mut tx = self.pool().begin().await?;
        let current=sqlx::query("SELECT j.id FROM facai.background_jobs j
            JOIN facai.routine_runs a ON a.id=$4 AND a.workspace_id=j.workspace_id
            JOIN facai.routine_step_runs s ON s.job_id=j.id AND s.workspace_id=j.workspace_id
              AND s.run_id=a.id
            WHERE j.workspace_id=$1 AND j.id=$2 AND j.lease_token=$3 AND j.lease_until>clock_timestamp()
              AND j.status='running' AND s.status='pending' FOR UPDATE OF j,a,s")
            .bind(ws).bind(job.id).bind(job.lease_token).bind(run).fetch_optional(&mut *tx).await?;
        if current.is_none() {
            return Ok(());
        }
        if let Ok(intent) = &mut result
            && let (Some(reference), Some(task)) = (&intent.customer_ref, &mut intent.task)
        {
            let company:Option<(Uuid,String)> = sqlx::query_as(
                "SELECT id,name FROM facai.customers WHERE workspace_id=$1 AND account_subject=$2
                 AND kind='company' AND (id=$3 OR ($3::uuid IS NULL AND external_ref=$4)) FOR SHARE"
            ).bind(ws).bind(row.try_get::<&str,_>("account_subject")?)
             .bind(Uuid::parse_str(reference).ok()).bind(reference).fetch_optional(&mut *tx).await?;
            if let Some((id, name)) = company {
                task.customer_label = Some(name.clone());
                task.links.push(CreateTaskLinkInput {
                    entity_type: TaskLinkEntityType::Customer,
                    entity_ref: id.to_string(),
                    source_account_ref: None,
                    label: Some(name),
                    subtitle: None,
                });
            } else {
                result = Err("未找到可关联的客户公司，请检查客户编号".into());
            }
        }
        let mut reminder = false;
        let mut task_id = None;
        let (status, step_status, summary) = match result {
            Ok(result) => {
                if let Some(mut task) = result.task {
                    if let Some(link) = inbound::source_link(source, &target) {
                        task.links.push(link);
                    }
                    task.idempotency_key = Some(format!("routine:{run}:{node_id}"));
                    let (created, scheduled) =
                        Self::create_task_tx(&mut tx, ws, row.try_get("account_subject")?, &task)
                            .await?;
                    task_id = Some(created.id);
                    reminder = scheduled;
                }
                let status = if let Some(next) = result.next {
                    let ordinal = row.try_get::<i32, _>("ordinal")? + 1;
                    add_step(
                        &mut tx,
                        &self.routine_queue(ws),
                        ws,
                        run,
                        next,
                        ordinal,
                        JobTime::AfterSeconds(result.delay_minutes * 60),
                    )
                    .await?;
                    if result.delay_minutes > 0 {
                        "waiting"
                    } else {
                        "running"
                    }
                } else {
                    "succeeded"
                };
                (status, "succeeded", result.summary)
            }
            Err(message) => ("failed", "failed", message),
        };
        sqlx::query(
            "UPDATE facai.routine_step_runs SET status=$2,summary=$3,task_id=$4,dispatch_state=$5 WHERE job_id=$1",
        )
        .bind(job.id)
        .bind(step_status)
        .bind(summary)
        .bind(task_id)
        .bind(dispatch_state)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE facai.routine_runs SET status=$2,context=$3,
            finished_at=CASE WHEN $2 IN ('succeeded','failed') THEN now() ELSE NULL END WHERE id=$1")
            .bind(run).bind(status).bind(if status=="succeeded"{json!({})}else{input}).execute(&mut *tx).await?;
        let current: bool = sqlx::query_scalar(
            "SELECT lease_until>clock_timestamp() FROM facai.background_jobs WHERE id=$1",
        )
        .bind(job.id)
        .fetch_one(&mut *tx)
        .await?;
        if !current {
            return Err(conflict());
        }
        tx.commit().await?;
        if reminder {
            let _ = self.reminder_job_queue().notify_due().await;
        }
        Ok(())
    }
}
