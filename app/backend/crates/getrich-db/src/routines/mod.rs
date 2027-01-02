//! Account-scoped rule management and immutable published definitions.
mod execution;
mod inbound;
pub use execution::{ROUTINE_JOB, ROUTINE_QUEUE};
pub(crate) use inbound::withdraw_chat;
pub use inbound::{stage_chat, stage_mail};

use crate::tasks::{TaskStore, TaskStoreError as Error};
use chrono::{DateTime, Utc};
use getrich_core::routines::*;
use sqlx::{Postgres, Row, Transaction, postgres::PgRow, types::Json};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Error>;
type Tx<'a> = Transaction<'a, Postgres>;

fn conflict() -> Error {
    Error::Conflict("例行任务已变化，请刷新后重试".into())
}

fn record(row: &PgRow) -> Result<RoutineRecord> {
    let id: Uuid = row.try_get("id")?;
    let has_key: bool = row.try_get("has_key")?;
    Ok(RoutineRecord {
        id,
        name: row.try_get("name")?,
        definition: row.try_get::<Json<RoutineDefinition>, _>("definition")?.0,
        revision: row.try_get("revision")?,
        enabled: row.try_get("enabled")?,
        published_revision: row.try_get("published_revision")?,
        published_actions: row.try_get::<Json<Vec<RoutineNodeKind>>, _>("actions")?.0,
        published_trigger: row
            .try_get::<Option<Json<RoutineTrigger>>, _>("trigger")?
            .map(|j| j.0),
        next_fire_at: row.try_get("next_fire_at")?,
        has_key,
        webhook_path: has_key.then(|| format!("/webhooks/routines/{id}")),
    })
}

const RECORDS: &str =
    "SELECT r.id, r.name, r.definition, r.revision, r.enabled, r.published_revision,
    r.next_fire_at, r.webhook_nonce IS NOT NULL AS has_key, v.definition->'trigger' AS trigger,
    COALESCE((SELECT jsonb_agg(DISTINCT n->'kind') FROM jsonb_array_elements(v.definition->'nodes') AS n
        WHERE n->>'kind' IN ('send_mail','reply_chat','http','ai_agent')), '[]'::jsonb) AS actions
    FROM facai.routines r LEFT JOIN facai.routine_versions v
      ON v.rule_id=r.id AND v.revision=r.published_revision
    WHERE r.workspace_id=$1 AND r.account_subject=$2 AND ($3::uuid IS NULL OR r.id=$3)
    ORDER BY r.updated_at DESC";

async fn updated(
    tx: &mut Tx<'_>,
    workspace: Uuid,
    account: &str,
    id: Uuid,
) -> Result<RoutineRecord> {
    let row = sqlx::query(RECORDS)
        .bind(workspace)
        .bind(account)
        .bind(id)
        .fetch_one(&mut **tx)
        .await?;
    record(&row)
}

#[derive(Default)]
pub struct HistoryFilter {
    pub rule_id: Option<Uuid>,
    pub task_id: Option<Uuid>,
    pub before: Option<DateTime<Utc>>,
    pub run_id: Option<Uuid>,
}

impl TaskStore {
    pub async fn list_routines(&self, account: &str) -> Result<RoutineListResponse> {
        let ws = self.resolve_workspace_id(account).await?;
        let rows = sqlx::query(RECORDS)
            .bind(ws)
            .bind(account)
            .bind(None::<Uuid>)
            .fetch_all(self.pool())
            .await?;
        let rules = rows.iter().map(record).collect::<Result<Vec<_>>>()?;
        let last_task_id=sqlx::query_scalar("SELECT id FROM facai.tasks WHERE workspace_id=$1 AND account_subject=$2 AND origin_type='routine' ORDER BY created_at DESC,id DESC LIMIT 1")
            .bind(ws).bind(account).fetch_optional(self.pool()).await?;
        let runs = self
            .routine_history(account, HistoryFilter::default())
            .await?
            .runs;
        Ok(RoutineListResponse {
            rules,
            runs,
            last_task_id,
        })
    }

    pub async fn save_routine(&self, account: &str, req: RoutineSave) -> Result<RoutineRecord> {
        let name = req.name.trim();
        if name.is_empty()
            || name.chars().count() > 120
            || req.id.is_some() != req.revision.is_some()
        {
            return Err(Error::Validation(
                "请填写 1 至 120 个字符的名称并检查版本".into(),
            ));
        }
        if req.publish {
            validate(&req.definition)
        } else {
            validate_draft(&req.definition)
        }
        .map_err(Error::Validation)?;
        let ws = self.resolve_workspace_id(account).await?;
        let mut tx = self.pool().begin().await?;
        let (id, revision): (Uuid, i32) = if let Some(id) = req.id {
            sqlx::query_as("UPDATE facai.routines SET name=$4,definition=$5,revision=revision+1,updated_at=now()
                WHERE workspace_id=$1 AND account_subject=$2 AND id=$3 AND revision=$6 RETURNING id,revision")
                .bind(ws).bind(account).bind(id).bind(name).bind(Json(&req.definition)).bind(req.revision)
                .fetch_optional(&mut *tx).await?.ok_or_else(conflict)?
        } else {
            sqlx::query_as(
                "INSERT INTO facai.routines(workspace_id,account_subject,name,definition)
                VALUES($1,$2,$3,$4) RETURNING id,revision",
            )
            .bind(ws)
            .bind(account)
            .bind(name)
            .bind(Json(&req.definition))
            .fetch_one(&mut *tx)
            .await?
        };
        if req.publish {
            let fire = next_fire(&req.definition.trigger, Utc::now()).map_err(Error::Validation)?;
            sqlx::query("INSERT INTO facai.routine_versions(rule_id,revision,name,definition) VALUES($1,$2,$3,$4)")
                .bind(id).bind(revision).bind(name).bind(Json(&req.definition)).execute(&mut *tx).await?;
            sqlx::query(
                "UPDATE facai.routines SET published_revision=$2,enabled=true,next_fire_at=$3,activated_at=clock_timestamp(),
                webhook_nonce=CASE WHEN $4 THEN webhook_nonce ELSE NULL END WHERE id=$1",
            )
            .bind(id)
            .bind(revision)
            .bind(fire)
            .bind(req.definition.trigger.kind == RoutineTriggerKind::Webhook)
            .execute(&mut *tx)
            .await?;
        }
        let result = updated(&mut tx, ws, account, id).await?;
        tx.commit().await?;
        Ok(result)
    }

    pub async fn toggle_routine(
        &self,
        account: &str,
        id: Uuid,
        req: RoutineToggle,
    ) -> Result<RoutineRecord> {
        let ws = self.resolve_workspace_id(account).await?;
        let mut tx = self.pool().begin().await?;
        let trigger:Json<RoutineTrigger>=sqlx::query_scalar("SELECT v.definition->'trigger' FROM facai.routines r
            JOIN facai.routine_versions v ON v.rule_id=r.id AND v.revision=r.published_revision
            WHERE r.workspace_id=$1 AND r.account_subject=$2 AND r.id=$3 AND r.revision=$4 FOR UPDATE OF r")
            .bind(ws).bind(account).bind(id).bind(req.revision).fetch_optional(&mut *tx).await?.ok_or_else(conflict)?;
        let fire = if req.enabled {
            next_fire(&trigger, Utc::now()).map_err(Error::Validation)?
        } else {
            None
        };
        sqlx::query(
            "UPDATE facai.routines SET enabled=$2,next_fire_at=$3,activated_at=clock_timestamp() WHERE id=$1 AND enabled<>$2",
        )
        .bind(id)
        .bind(req.enabled)
        .bind(fire)
        .execute(&mut *tx)
        .await?;
        let result = updated(&mut tx, ws, account, id).await?;
        tx.commit().await?;
        Ok(result)
    }

    pub async fn rotate_routine_nonce(&self, account: &str, id: Uuid) -> Result<Uuid> {
        let ws = self.resolve_workspace_id(account).await?;
        sqlx::query_scalar("UPDATE facai.routines r SET webhook_nonce=gen_random_uuid()
            FROM facai.routine_versions v WHERE r.workspace_id=$1 AND r.account_subject=$2 AND r.id=$3
            AND v.rule_id=r.id AND v.revision=r.published_revision AND v.definition#>>'{trigger,kind}'='webhook'
            RETURNING r.webhook_nonce")
            .bind(ws).bind(account).bind(id).fetch_optional(self.pool()).await?.ok_or(Error::NotFound)
    }

    pub async fn webhook_owner(&self, id: Uuid) -> Result<(String, Uuid)> {
        sqlx::query_as("SELECT account_subject,webhook_nonce FROM facai.routines WHERE id=$1 AND enabled AND webhook_nonce IS NOT NULL
                        AND workspace_id=facai.resolve_task_workspace_id(account_subject)")
            .bind(id).fetch_optional(self.pool()).await?.ok_or(Error::NotFound)
    }

    pub async fn routine_history(&self, account: &str, f: HistoryFilter) -> Result<RoutineHistory> {
        let ws = self.resolve_workspace_id(account).await?;
        let rows=sqlx::query("WITH recent AS (
            SELECT a.* FROM facai.routine_runs a WHERE workspace_id=$1 AND account_subject=$2
            AND ($3::uuid IS NULL OR rule_id=$3) AND ($4::uuid IS NULL OR EXISTS(
                SELECT 1 FROM facai.routine_step_runs s WHERE s.run_id=a.id AND s.task_id=$4))
            AND ($5::timestamptz IS NULL OR created_at<$5) AND ($6::uuid IS NULL OR a.id=$6)
            ORDER BY created_at DESC,id DESC LIMIT 50)
            SELECT a.id,a.rule_id,a.revision,a.source,a.status,a.created_at,a.finished_at,v.name,
                s.node_id,s.status AS step_status,s.summary,s.task_id,t.title,n.node->'kind' AS kind,
                s.status='failed' AND (s.dispatch_state<>'ready'
                    OR (a.source='chat' AND a.source_target='{}')) AS retry_blocked
            FROM recent a JOIN facai.routine_versions v ON v.rule_id=a.rule_id AND v.revision=a.revision
            JOIN facai.routine_step_runs s ON s.run_id=a.id
            JOIN LATERAL jsonb_array_elements(v.definition->'nodes') AS n(node) ON n.node->>'id'=s.node_id::text
            LEFT JOIN facai.tasks t ON t.workspace_id=a.workspace_id AND t.account_subject=a.account_subject AND t.id=s.task_id
            ORDER BY a.created_at DESC,a.id DESC,s.ordinal")
            .bind(ws).bind(account).bind(f.rule_id).bind(f.task_id).bind(f.before).bind(f.run_id)
            .fetch_all(self.pool()).await?;
        let mut runs = Vec::<RoutineRun>::new();
        for row in rows {
            let id = row.try_get("id")?;
            if runs.last().is_none_or(|run| run.id != id) {
                runs.push(RoutineRun {
                    id,
                    rule_id: row.try_get("rule_id")?,
                    name: row.try_get("name")?,
                    revision: row.try_get("revision")?,
                    status: row.try_get("status")?,
                    source: match row.try_get::<&str, _>("source")? {
                        "schedule" => RoutineTriggerKind::Schedule,
                        "webhook" => RoutineTriggerKind::Webhook,
                        "mail" => RoutineTriggerKind::Mail,
                        "chat" => RoutineTriggerKind::Chat,
                        _ => RoutineTriggerKind::Manual,
                    },
                    created_at: row.try_get("created_at")?,
                    finished_at: row.try_get("finished_at")?,
                    steps: vec![],
                });
            }
            runs.last_mut().unwrap().steps.push(RoutineStepRecord {
                retry_blocked: row.try_get("retry_blocked")?,
                node_id: row.try_get("node_id")?,
                kind: row.try_get::<Json<RoutineNodeKind>, _>("kind")?.0,
                status: row.try_get("step_status")?,
                summary: row.try_get("summary")?,
                task_id: row.try_get("task_id")?,
                task_title: row.try_get("title")?,
            });
        }
        Ok(RoutineHistory { runs })
    }

    async fn one_run(&self, account: &str, id: Uuid) -> Result<RoutineRun> {
        self.routine_history(
            account,
            HistoryFilter {
                run_id: Some(id),
                ..Default::default()
            },
        )
        .await?
        .runs
        .pop()
        .ok_or(Error::NotFound)
    }
}
