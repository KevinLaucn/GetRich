use chrono::{DateTime, Utc};
use getrich_core::agent::{
    AgentMessageListResponse, AgentMessageRecord, AgentMessageRole, AgentPreferences,
    AgentPreferencesPatch, AgentRunStatus, AgentSessionListResponse, AgentSessionRecord,
    AgentUsageSummaryResponse, CODEX_PROVIDER_ID, CreateAgentSessionRequest, ReasoningEffort,
    UsageInfo,
};
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::pool::DbError;

#[derive(Clone)]
pub struct AgentStore {
    pool: PgPool,
}

impl AgentStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn mark_interrupted_runs_on_startup(&self) -> Result<(), DbError> {
        sqlx::query(
            "UPDATE facai.agent_runs
             SET status = 'interrupted', finished_at = now(), error_code = 'server_restarted'
             WHERE status IN ('queued', 'starting', 'running', 'streaming')",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "UPDATE facai.agent_messages
             SET status = 'interrupted', updated_at = now(), error_code = 'server_restarted'
             WHERE status IN ('queued', 'starting', 'running', 'streaming')",
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn read_preferences(
        &self,
        account_subject: &str,
    ) -> Result<AgentPreferences, DbError> {
        let row = sqlx::query(
            "SELECT default_provider_id, default_model_id, default_reasoning_effort, updated_at
             FROM facai.agent_preferences
             WHERE account_subject = $1",
        )
        .bind(account_subject)
        .fetch_optional(&self.pool)
        .await?;

        if let Some(r) = row {
            let effort_raw: Option<String> = r.try_get("default_reasoning_effort")?;
            Ok(AgentPreferences {
                default_provider_id: r.try_get("default_provider_id")?,
                default_model_id: r.try_get("default_model_id")?,
                default_reasoning_effort: effort_raw.as_deref().and_then(ReasoningEffort::from_db),
                updated_at: r.try_get("updated_at")?,
            })
        } else {
            Ok(AgentPreferences {
                default_provider_id: Some(CODEX_PROVIDER_ID.to_string()),
                default_model_id: None,
                default_reasoning_effort: Some(ReasoningEffort::Medium),
                updated_at: Utc::now(),
            })
        }
    }

    pub async fn update_preferences(
        &self,
        account_subject: &str,
        patch: &AgentPreferencesPatch,
    ) -> Result<AgentPreferences, DbError> {
        let current = self.read_preferences(account_subject).await?;
        let provider_id = patch
            .default_provider_id
            .clone()
            .or(current.default_provider_id);
        let model_id = patch.default_model_id.clone().or(current.default_model_id);
        let effort = patch
            .default_reasoning_effort
            .or(current.default_reasoning_effort);

        let row = sqlx::query(
            "INSERT INTO facai.agent_preferences (
                account_subject, default_provider_id, default_model_id, default_reasoning_effort, updated_at
             ) VALUES ($1, $2, $3, $4, now())
             ON CONFLICT (account_subject) DO UPDATE
               SET default_provider_id = excluded.default_provider_id,
                   default_model_id = excluded.default_model_id,
                   default_reasoning_effort = excluded.default_reasoning_effort,
                   updated_at = now()
             RETURNING default_provider_id, default_model_id, default_reasoning_effort, updated_at",
        )
        .bind(account_subject)
        .bind(&provider_id)
        .bind(&model_id)
        .bind(effort.map(|e| e.as_str()))
        .fetch_one(&self.pool)
        .await?;

        let effort_raw: Option<String> = row.try_get("default_reasoning_effort")?;
        Ok(AgentPreferences {
            default_provider_id: row.try_get("default_provider_id")?,
            default_model_id: row.try_get("default_model_id")?,
            default_reasoning_effort: effort_raw.as_deref().and_then(ReasoningEffort::from_db),
            updated_at: row.try_get("updated_at")?,
        })
    }

    pub async fn list_sessions(
        &self,
        account_subject: &str,
        cursor: Option<&str>,
        limit: i64,
    ) -> Result<AgentSessionListResponse, DbError> {
        let safe_limit = limit.clamp(1, 100);
        let (cursor_ts, cursor_id) = match cursor {
            Some(raw) => {
                let (ts, id) = parse_session_cursor(raw)
                    .ok_or_else(|| DbError::InvalidInput("invalid_agent_session_cursor".into()))?;
                (Some(ts), Some(id))
            }
            None => (None, None),
        };
        let rows = sqlx::query(
            "SELECT s.id, s.title, s.purpose, s.provider_id, s.model_id, s.reasoning_effort,
                    s.route_context, s.created_at, s.updated_at,
                    (SELECT COUNT(*)::bigint FROM facai.agent_messages m WHERE m.session_id = s.id) AS message_count
             FROM facai.agent_sessions s
             WHERE s.account_subject = $1
               AND ($2::timestamptz IS NULL OR (s.updated_at, s.id) < ($2, $3::uuid))
             ORDER BY s.updated_at DESC, s.id DESC
             LIMIT $4",
        )
        .bind(account_subject)
        .bind(cursor_ts)
        .bind(cursor_id)
        .bind(safe_limit + 1)
        .fetch_all(&self.pool)
        .await?;

        let has_more = rows.len() as i64 > safe_limit;
        let items = rows
            .iter()
            .take(safe_limit as usize)
            .map(row_to_session)
            .collect::<Result<Vec<_>, _>>()?;
        let next_cursor = if has_more {
            items
                .last()
                .map(|session| format!("{},{}", session.updated_at.timestamp_micros(), session.id))
        } else {
            None
        };
        Ok(AgentSessionListResponse { items, next_cursor })
    }

    pub async fn create_session(
        &self,
        account_subject: &str,
        req: &CreateAgentSessionRequest,
        fallback_provider_id: &str,
        fallback_model_id: &str,
    ) -> Result<AgentSessionRecord, DbError> {
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("新对话")
            .chars()
            .take(200)
            .collect::<String>();
        let purpose = req
            .purpose
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("assistant");
        let provider_id = req
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_provider_id);
        let model_id = req
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_model_id);

        let row = sqlx::query(
            "INSERT INTO facai.agent_sessions (
                account_subject, title, purpose, provider_id, model_id, reasoning_effort, route_context
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id, title, purpose, provider_id, model_id, reasoning_effort, route_context,
                       created_at, updated_at, 0::bigint AS message_count",
        )
        .bind(account_subject)
        .bind(&title)
        .bind(purpose)
        .bind(provider_id)
        .bind(model_id)
        .bind(req.reasoning_effort.map(|e| e.as_str()))
        .bind(req.route_context.as_deref())
        .fetch_one(&self.pool)
        .await?;

        Ok(row_to_session(&row)?)
    }

    pub async fn get_session(
        &self,
        account_subject: &str,
        session_id: Uuid,
    ) -> Result<Option<(AgentSessionRecord, Option<String>)>, DbError> {
        let row = sqlx::query(
            "SELECT s.id, s.title, s.purpose, s.provider_id, s.model_id, s.reasoning_effort,
                    s.provider_session_ref, s.route_context, s.created_at, s.updated_at,
                    (SELECT COUNT(*)::bigint FROM facai.agent_messages m WHERE m.session_id = s.id) AS message_count
             FROM facai.agent_sessions s
             WHERE s.account_subject = $1 AND s.id = $2",
        )
        .bind(account_subject)
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?;

        let Some(r) = row else {
            return Ok(None);
        };
        let provider_ref: Option<String> = r.try_get("provider_session_ref")?;
        Ok(Some((row_to_session(&r)?, provider_ref)))
    }

    pub async fn update_session_provider_ref(
        &self,
        account_subject: &str,
        session_id: Uuid,
        provider_id: &str,
        model_id: &str,
        provider_session_ref: Option<&str>,
    ) -> Result<(), DbError> {
        sqlx::query(
            "UPDATE facai.agent_sessions
             SET provider_id = $3,
                 model_id = $4,
                 provider_session_ref = COALESCE($5, provider_session_ref),
                 updated_at = now()
             WHERE account_subject = $1 AND id = $2",
        )
        .bind(account_subject)
        .bind(session_id)
        .bind(provider_id)
        .bind(model_id)
        .bind(provider_session_ref)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn delete_session(
        &self,
        account_subject: &str,
        session_id: Uuid,
    ) -> Result<bool, DbError> {
        let res =
            sqlx::query("DELETE FROM facai.agent_sessions WHERE account_subject = $1 AND id = $2")
                .bind(account_subject)
                .bind(session_id)
                .execute(&self.pool)
                .await?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn list_messages(
        &self,
        account_subject: &str,
        session_id: Uuid,
        cursor: Option<i64>,
        limit: i64,
    ) -> Result<AgentMessageListResponse, DbError> {
        let safe_limit = limit.clamp(1, 200);
        let rows = sqlx::query(
            "SELECT id, session_id, role, content, status, sequence, provider_id, model_id,
                    input_tokens, output_tokens, cached_tokens, error_code, error_message,
                    created_at, updated_at
             FROM facai.agent_messages
             WHERE account_subject = $1 AND session_id = $2
               AND ($3::bigint IS NULL OR sequence < $3)
             ORDER BY sequence DESC, id DESC
             LIMIT $4",
        )
        .bind(account_subject)
        .bind(session_id)
        .bind(cursor)
        .bind(safe_limit + 1)
        .fetch_all(&self.pool)
        .await?;

        let has_more = rows.len() as i64 > safe_limit;
        let mut items = rows
            .into_iter()
            .take(safe_limit as usize)
            .map(|r| row_to_message(&r))
            .collect::<Result<Vec<_>, _>>()?;
        items.reverse();

        let next_cursor = if has_more {
            items.first().map(|m| m.sequence.to_string())
        } else {
            None
        };
        Ok(AgentMessageListResponse {
            items,
            next_cursor,
            has_more,
        })
    }

    pub async fn list_recent_context_messages(
        &self,
        account_subject: &str,
        session_id: Uuid,
        limit: i64,
    ) -> Result<Vec<AgentMessageRecord>, DbError> {
        let safe_limit = limit.clamp(1, 200);
        let rows = sqlx::query(
            "SELECT id, session_id, role, content, status, sequence, provider_id, model_id,
                    input_tokens, output_tokens, cached_tokens, error_code, error_message,
                    created_at, updated_at
             FROM facai.agent_messages
             WHERE account_subject = $1 AND session_id = $2
               AND status = 'completed'
               AND btrim(content) <> ''
             ORDER BY sequence DESC, id DESC
             LIMIT $3",
        )
        .bind(account_subject)
        .bind(session_id)
        .bind(safe_limit)
        .fetch_all(&self.pool)
        .await?;

        let mut items = rows
            .into_iter()
            .map(|r| row_to_message(&r))
            .collect::<Result<Vec<_>, _>>()?;
        items.reverse();
        Ok(items)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn begin_turn(
        &self,
        account_subject: &str,
        session_id: Uuid,
        provider_id: &str,
        model_id: &str,
        purpose: &str,
        prompt: &str,
        client_request_id: Option<&str>,
    ) -> Result<(Uuid, Uuid), DbError> {
        let mut tx = self.pool.begin().await?;

        let max_seq: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(sequence), 0)::bigint FROM facai.agent_messages WHERE session_id = $1",
        )
        .bind(session_id)
        .fetch_one(&mut *tx)
        .await?;

        let user_seq = max_seq + 1;
        let assistant_seq = max_seq + 2;

        // If this is the first turn, set session title from prompt
        if max_seq == 0 {
            let auto_title: String = prompt.trim().chars().take(48).collect();
            if !auto_title.is_empty() {
                sqlx::query(
                    "UPDATE facai.agent_sessions
                     SET title = $3, updated_at = now()
                     WHERE account_subject = $1 AND id = $2 AND title = '新对话'",
                )
                .bind(account_subject)
                .bind(session_id)
                .bind(&auto_title)
                .execute(&mut *tx)
                .await?;
            }
        }

        sqlx::query(
            "INSERT INTO facai.agent_messages (
                session_id, account_subject, role, content, status, sequence, provider_id, model_id
             ) VALUES ($1, $2, 'user', $3, 'completed', $4, $5, $6)",
        )
        .bind(session_id)
        .bind(account_subject)
        .bind(prompt)
        .bind(user_seq)
        .bind(provider_id)
        .bind(model_id)
        .execute(&mut *tx)
        .await?;

        let assistant_msg_id: Uuid = sqlx::query_scalar(
            "INSERT INTO facai.agent_messages (
                session_id, account_subject, role, content, status, sequence, provider_id, model_id
             ) VALUES ($1, $2, 'assistant', '', 'streaming', $3, $4, $5)
             RETURNING id",
        )
        .bind(session_id)
        .bind(account_subject)
        .bind(assistant_seq)
        .bind(provider_id)
        .bind(model_id)
        .fetch_one(&mut *tx)
        .await?;

        let run_id: Uuid = sqlx::query_scalar(
            "INSERT INTO facai.agent_runs (
                session_id, account_subject, provider_id, model_id, purpose, status, client_request_id
             ) VALUES ($1, $2, $3, $4, $5, 'running', $6)
             RETURNING id",
        )
        .bind(session_id)
        .bind(account_subject)
        .bind(provider_id)
        .bind(model_id)
        .bind(purpose)
        .bind(client_request_id)
        .fetch_one(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok((run_id, assistant_msg_id))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn finalize_turn(
        &self,
        account_subject: &str,
        run_id: Uuid,
        message_id: Uuid,
        session_id: Uuid,
        status: AgentRunStatus,
        content: &str,
        usage: &UsageInfo,
        error_code: Option<&str>,
        error_message: Option<&str>,
    ) -> Result<(), DbError> {
        let mut tx = self.pool.begin().await?;

        sqlx::query(
            "UPDATE facai.agent_messages
             SET content = $3,
                 status = $4,
                 input_tokens = $5,
                 output_tokens = $6,
                 cached_tokens = $7,
                 error_code = $8,
                 error_message = $9,
                 updated_at = now()
             WHERE account_subject = $1 AND id = $2",
        )
        .bind(account_subject)
        .bind(message_id)
        .bind(content)
        .bind(status.as_str())
        .bind(usage.input_tokens)
        .bind(usage.output_tokens)
        .bind(usage.cached_tokens)
        .bind(error_code)
        .bind(error_message)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE facai.agent_runs
             SET status = $3,
                 input_tokens = $4,
                 output_tokens = $5,
                 cached_tokens = $6,
                 error_code = $7,
                 finished_at = now()
             WHERE account_subject = $1 AND id = $2",
        )
        .bind(account_subject)
        .bind(run_id)
        .bind(status.as_str())
        .bind(usage.input_tokens)
        .bind(usage.output_tokens)
        .bind(usage.cached_tokens)
        .bind(error_code)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE facai.agent_sessions SET updated_at = now() WHERE account_subject = $1 AND id = $2",
        )
        .bind(account_subject)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    pub async fn usage_summary(
        &self,
        account_subject: &str,
    ) -> Result<AgentUsageSummaryResponse, DbError> {
        let row = sqlx::query(
            "SELECT
                COUNT(*)::bigint AS total_runs,
                COUNT(*) FILTER (WHERE status = 'completed')::bigint AS completed_runs,
                COALESCE(SUM(input_tokens), 0)::bigint AS total_input_tokens,
                COALESCE(SUM(output_tokens), 0)::bigint AS total_output_tokens,
                COALESCE(SUM(cached_tokens), 0)::bigint AS total_cached_tokens
             FROM facai.agent_runs
             WHERE account_subject = $1",
        )
        .bind(account_subject)
        .fetch_one(&self.pool)
        .await?;

        Ok(AgentUsageSummaryResponse {
            total_runs: row.try_get("total_runs")?,
            completed_runs: row.try_get("completed_runs")?,
            total_input_tokens: row.try_get("total_input_tokens")?,
            total_output_tokens: row.try_get("total_output_tokens")?,
            total_cached_tokens: row.try_get("total_cached_tokens")?,
            codex_usage: None,
        })
    }
}

fn row_to_session(row: &PgRow) -> Result<AgentSessionRecord, sqlx::Error> {
    let effort_raw: Option<String> = row.try_get("reasoning_effort")?;
    Ok(AgentSessionRecord {
        id: row.try_get("id")?,
        title: row.try_get("title")?,
        purpose: row.try_get("purpose")?,
        provider_id: row.try_get("provider_id")?,
        model_id: row.try_get("model_id")?,
        reasoning_effort: effort_raw.as_deref().and_then(ReasoningEffort::from_db),
        route_context: row.try_get("route_context")?,
        message_count: row.try_get("message_count")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn row_to_message(row: &PgRow) -> Result<AgentMessageRecord, sqlx::Error> {
    let role_raw: String = row.try_get("role")?;
    let status_raw: String = row.try_get("status")?;
    let input_tokens: Option<i64> = row.try_get("input_tokens")?;
    let output_tokens: Option<i64> = row.try_get("output_tokens")?;
    let cached_tokens: Option<i64> = row.try_get("cached_tokens")?;
    let usage = if input_tokens.is_some() || output_tokens.is_some() || cached_tokens.is_some() {
        Some(UsageInfo {
            input_tokens,
            output_tokens,
            cached_tokens,
        })
    } else {
        None
    };
    Ok(AgentMessageRecord {
        id: row.try_get("id")?,
        session_id: row.try_get("session_id")?,
        role: AgentMessageRole::from_db(&role_raw).unwrap_or(AgentMessageRole::Assistant),
        content: row.try_get("content")?,
        status: AgentRunStatus::from_db(&status_raw).unwrap_or(AgentRunStatus::Completed),
        sequence: row.try_get("sequence")?,
        provider_id: row.try_get("provider_id")?,
        model_id: row.try_get("model_id")?,
        usage,
        error_code: row.try_get("error_code")?,
        error_message: row.try_get("error_message")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn parse_session_cursor(raw: &str) -> Option<(DateTime<Utc>, Uuid)> {
    let (ts, id) = raw.split_once(',')?;
    Some((
        DateTime::<Utc>::from_timestamp_micros(ts.parse().ok()?)?,
        Uuid::parse_str(id).ok()?,
    ))
}
