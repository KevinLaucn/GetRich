use getrich_core::label_contracts::{
    LabelEntityType, WorkspaceLabelAssignmentSetRequest, WorkspaceLabelAssignmentsItem,
    WorkspaceLabelAssignmentsResponse, WorkspaceLabelCreateRequest, WorkspaceLabelDto,
    WorkspaceLabelListResponse, WorkspaceLabelReorderRequest, WorkspaceLabelUpdateRequest,
};
use sqlx::{PgPool, Postgres, Row, Transaction};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use crate::pool::DbError;

const ALLOWED_LABEL_COLORS: &[&str] = &[
    "amber", "emerald", "indigo", "violet", "blue", "rose", "slate", "teal", "orange",
];
const MAX_LABEL_NAME_CHARS: usize = 40;
const MAX_ENTITY_REF_CHARS: usize = 256;
const MAX_ASSIGNMENT_REFS: usize = 100;

#[derive(Debug)]
pub enum LabelError {
    NotFound,
    Conflict(String),
    InvalidInput(String),
    Db(DbError),
}

impl From<sqlx::Error> for LabelError {
    fn from(err: sqlx::Error) -> Self {
        Self::Db(DbError::Sqlx(err))
    }
}

impl From<DbError> for LabelError {
    fn from(err: DbError) -> Self {
        Self::Db(err)
    }
}

#[derive(Clone)]
pub struct WorkspaceLabelStore {
    pool: PgPool,
}

impl WorkspaceLabelStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    async fn resolve_workspace_id(&self) -> Result<Uuid, LabelError> {
        if let Some(row) =
            sqlx::query("SELECT id FROM facai.workspaces ORDER BY created_at ASC LIMIT 1")
                .fetch_optional(&self.pool)
                .await?
        {
            return Ok(row.get("id"));
        }
        let inserted = sqlx::query(
            "INSERT INTO facai.workspaces (slug, name) VALUES ('studio', '发财总局') \
             ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id",
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(inserted.get("id"))
    }

    fn validate_name(raw: &str) -> Result<String, LabelError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.chars().count() > MAX_LABEL_NAME_CHARS {
            return Err(LabelError::InvalidInput("label_name_invalid".to_string()));
        }
        Ok(trimmed.to_string())
    }

    fn validate_color(raw: &str) -> Result<String, LabelError> {
        let normalized = raw.trim().to_ascii_lowercase();
        if !ALLOWED_LABEL_COLORS.contains(&normalized.as_str()) {
            return Err(LabelError::InvalidInput("invalid_label_color".to_string()));
        }
        Ok(normalized)
    }

    // Serialize archive and assignment replacement per workspace. The lock also
    // covers empty assignment sets, for which there may be no rows to lock.
    async fn begin_label_usage_write(
        &self,
        workspace_id: Uuid,
    ) -> Result<Transaction<'_, Postgres>, LabelError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "SELECT pg_advisory_xact_lock(hashtextextended('getrich:label-usage:' || $1::uuid::text, 0))",
        )
        .bind(workspace_id)
        .execute(&mut *tx)
        .await?;
        Ok(tx)
    }

    fn map_row(row: &sqlx::postgres::PgRow) -> WorkspaceLabelDto {
        WorkspaceLabelDto {
            id: row.get::<Uuid, _>("id").to_string(),
            code: row.get("code"),
            name: row.get("name"),
            color_token: row.get("color_token"),
            is_preset: row.get("is_preset"),
            sort_order: row.get("sort_order"),
        }
    }

    pub async fn list_labels(&self) -> Result<WorkspaceLabelListResponse, LabelError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let rows = sqlx::query(
            "SELECT id, code, name, color_token, is_preset, sort_order \
             FROM facai.workspace_labels \
             WHERE workspace_id = $1 AND archived_at IS NULL \
             ORDER BY sort_order ASC, name ASC",
        )
        .bind(workspace_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(WorkspaceLabelListResponse {
            items: rows.iter().map(Self::map_row).collect(),
        })
    }

    pub async fn create_label(
        &self,
        req: &WorkspaceLabelCreateRequest,
    ) -> Result<WorkspaceLabelDto, LabelError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let name = Self::validate_name(&req.name)?;
        let color = Self::validate_color(req.color_token.as_deref().unwrap_or("blue"))?;

        let dup = sqlx::query(
            "SELECT 1 FROM facai.workspace_labels \
             WHERE workspace_id = $1 AND archived_at IS NULL AND lower(btrim(name)) = lower(btrim($2))",
        )
        .bind(workspace_id)
        .bind(&name)
        .fetch_optional(&self.pool)
        .await?;
        if dup.is_some() {
            return Err(LabelError::Conflict("label_name_duplicate".to_string()));
        }

        let max_order: i32 = sqlx::query(
            "SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM facai.workspace_labels WHERE workspace_id = $1",
        )
        .bind(workspace_id)
        .fetch_one(&self.pool)
        .await?
        .get("max_order");

        let code = format!("lbl_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let row = sqlx::query(
            "INSERT INTO facai.workspace_labels (workspace_id, code, name, color_token, is_preset, sort_order) \
             VALUES ($1, $2, $3, $4, false, $5) \
             RETURNING id, code, name, color_token, is_preset, sort_order",
        )
        .bind(workspace_id)
        .bind(&code)
        .bind(&name)
        .bind(&color)
        .bind(max_order + 10)
        .fetch_one(&self.pool)
        .await?;
        Ok(Self::map_row(&row))
    }

    pub async fn update_label(
        &self,
        id: Uuid,
        req: &WorkspaceLabelUpdateRequest,
    ) -> Result<WorkspaceLabelDto, LabelError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let name = match req.name.as_deref() {
            Some(raw) => {
                let validated = Self::validate_name(raw)?;
                let dup = sqlx::query(
                    "SELECT 1 FROM facai.workspace_labels \
                     WHERE workspace_id = $1 AND id <> $2 AND archived_at IS NULL \
                       AND lower(btrim(name)) = lower(btrim($3))",
                )
                .bind(workspace_id)
                .bind(id)
                .bind(&validated)
                .fetch_optional(&self.pool)
                .await?;
                if dup.is_some() {
                    return Err(LabelError::Conflict("label_name_duplicate".to_string()));
                }
                Some(validated)
            }
            None => None,
        };
        let color = match req.color_token.as_deref() {
            Some(raw) => Some(Self::validate_color(raw)?),
            None => None,
        };

        let row = sqlx::query(
            "UPDATE facai.workspace_labels \
             SET name = COALESCE($3, name), \
                 color_token = COALESCE($4, color_token), \
                 sort_order = COALESCE($5, sort_order) \
             WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL \
             RETURNING id, code, name, color_token, is_preset, sort_order",
        )
        .bind(workspace_id)
        .bind(id)
        .bind(name)
        .bind(color)
        .bind(req.sort_order)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(LabelError::NotFound)?;
        Ok(Self::map_row(&row))
    }

    pub async fn delete_label(&self, id: Uuid) -> Result<(), LabelError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let mut tx = self.begin_label_usage_write(workspace_id).await?;
        let used: bool = sqlx::query(
            "SELECT (\
                EXISTS(SELECT 1 FROM facai.workspace_label_assignments WHERE workspace_id = $1 AND label_id = $2) \
             OR EXISTS(SELECT 1 FROM facai.customer_labels WHERE workspace_id = $1 AND label_id = $2) \
             OR EXISTS(SELECT 1 FROM facai.contact_labels WHERE workspace_id = $1 AND label_id = $2) \
             OR EXISTS(SELECT 1 FROM facai.mail_thread_labels WHERE workspace_id = $1 AND label_id = $2) \
             OR EXISTS(SELECT 1 FROM facai.chat_conversation_labels WHERE workspace_id = $1 AND label_id = $2)\
            ) AS used",
        )
        .bind(workspace_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
        .get("used");
        if used {
            return Err(LabelError::Conflict("label_in_use".to_string()));
        }
        let res = sqlx::query(
            "UPDATE facai.workspace_labels SET archived_at = now() \
             WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL",
        )
        .bind(workspace_id)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        if res.rows_affected() == 0 {
            return Err(LabelError::NotFound);
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn reorder_labels(
        &self,
        req: &WorkspaceLabelReorderRequest,
    ) -> Result<(), LabelError> {
        if req.ids.len() > 200 {
            return Err(LabelError::InvalidInput("too_many_labels".to_string()));
        }
        let workspace_id = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        for (idx, raw_id) in req.ids.iter().enumerate() {
            let uuid = Uuid::parse_str(raw_id)
                .map_err(|_| LabelError::InvalidInput("invalid_label_id".to_string()))?;
            sqlx::query(
                "UPDATE facai.workspace_labels SET sort_order = $3 \
                 WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL",
            )
            .bind(workspace_id)
            .bind(uuid)
            .bind(((idx + 1) * 10) as i32)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn list_assignments(
        &self,
        entity_type: LabelEntityType,
        entity_refs: &[String],
    ) -> Result<WorkspaceLabelAssignmentsResponse, LabelError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let refs: Vec<String> = entity_refs
            .iter()
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty())
            .collect();
        if refs.is_empty() {
            return Ok(WorkspaceLabelAssignmentsResponse { items: Vec::new() });
        }
        if refs.len() > MAX_ASSIGNMENT_REFS {
            return Err(LabelError::InvalidInput("too_many_entity_refs".to_string()));
        }
        let rows = sqlx::query(
            "SELECT a.entity_ref, a.label_id \
             FROM facai.workspace_label_assignments a \
             JOIN facai.workspace_labels l ON l.workspace_id = a.workspace_id AND l.id = a.label_id \
             WHERE a.workspace_id = $1 AND a.entity_type = $2 AND a.entity_ref = ANY($3) AND l.archived_at IS NULL \
             ORDER BY l.sort_order ASC, l.name ASC",
        )
        .bind(workspace_id)
        .bind(entity_type.as_str())
        .bind(&refs)
        .fetch_all(&self.pool)
        .await?;

        let mut grouped: HashMap<String, Vec<String>> = HashMap::new();
        for r in &refs {
            grouped.entry(r.clone()).or_default();
        }
        for row in rows {
            let entity_ref: String = row.get("entity_ref");
            let label_id: Uuid = row.get("label_id");
            grouped
                .entry(entity_ref)
                .or_default()
                .push(label_id.to_string());
        }
        let mut seen = HashSet::new();
        let items = refs
            .into_iter()
            .filter(|r| seen.insert(r.clone()))
            .map(|entity_ref| WorkspaceLabelAssignmentsItem {
                label_ids: grouped.remove(&entity_ref).unwrap_or_default(),
                entity_ref,
            })
            .collect();
        Ok(WorkspaceLabelAssignmentsResponse { items })
    }

    pub async fn set_assignments(
        &self,
        req: &WorkspaceLabelAssignmentSetRequest,
    ) -> Result<WorkspaceLabelAssignmentsItem, LabelError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let entity_ref = req.entity_ref.trim().to_string();
        if entity_ref.is_empty() || entity_ref.chars().count() > MAX_ENTITY_REF_CHARS {
            return Err(LabelError::InvalidInput("invalid_entity_ref".to_string()));
        }
        if req.label_ids.len() > 50 {
            return Err(LabelError::InvalidInput("too_many_labels".to_string()));
        }

        let mut unique_ids = Vec::with_capacity(req.label_ids.len());
        let mut seen = HashSet::new();
        for raw_id in &req.label_ids {
            let uuid = Uuid::parse_str(raw_id.trim())
                .map_err(|_| LabelError::InvalidInput("invalid_label_id".to_string()))?;
            if seen.insert(uuid) {
                unique_ids.push(uuid);
            }
        }

        let mut tx = self.begin_label_usage_write(workspace_id).await?;
        if !unique_ids.is_empty() {
            let valid_count: i64 = sqlx::query(
                "SELECT COUNT(*) AS cnt FROM facai.workspace_labels \
                 WHERE workspace_id = $1 AND id = ANY($2) AND archived_at IS NULL",
            )
            .bind(workspace_id)
            .bind(&unique_ids)
            .fetch_one(&mut *tx)
            .await?
            .get("cnt");
            if valid_count as usize != unique_ids.len() {
                return Err(LabelError::InvalidInput("unknown_label_id".to_string()));
            }
        }

        sqlx::query(
            "DELETE FROM facai.workspace_label_assignments \
             WHERE workspace_id = $1 AND entity_type = $2 AND entity_ref = $3",
        )
        .bind(workspace_id)
        .bind(req.entity_type.as_str())
        .bind(&entity_ref)
        .execute(&mut *tx)
        .await?;

        for label_id in &unique_ids {
            sqlx::query(
                "INSERT INTO facai.workspace_label_assignments (workspace_id, entity_type, entity_ref, label_id) \
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(workspace_id)
            .bind(req.entity_type.as_str())
            .bind(&entity_ref)
            .bind(label_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;

        Ok(WorkspaceLabelAssignmentsItem {
            entity_ref,
            label_ids: unique_ids.into_iter().map(|id| id.to_string()).collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_label_name_and_color() {
        assert_eq!(
            WorkspaceLabelStore::validate_name("  VIP 客户  ").unwrap(),
            "VIP 客户"
        );
        assert!(WorkspaceLabelStore::validate_name("   ").is_err());
        assert!(WorkspaceLabelStore::validate_name(&"a".repeat(41)).is_err());

        assert_eq!(
            WorkspaceLabelStore::validate_color(" AMBER ").unwrap(),
            "amber"
        );
        assert!(WorkspaceLabelStore::validate_color("neon-pink").is_err());
    }
}
