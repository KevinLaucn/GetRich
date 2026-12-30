use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use chrono::{DateTime, Utc};
use getrich_core::contracts::{
    CrmBulkPatchRequest, CrmBulkPatchResponse, CrmChannelIdentityDto,
    CrmClassificationCreateRequest, CrmClassificationDto, CrmClassificationReorderRequest,
    CrmClassificationUpdateRequest, CrmCommunicationItemDto, CrmContactDetailResponse, CrmFileDto,
    CrmFileListResponse, CrmFileUploadRequest, CrmIdentityAddResponse,
    CrmIdentityConflictCandidate, CrmIdentityInput, CrmIdentityKey, CrmIdentityLookupResponse,
    CrmImportSnapshotRequest, CrmImportSnapshotResponse, CrmMailListResponse, CrmMailThreadItem,
    CrmRecordCreateRequest, CrmRecordDto, CrmRecordPatchRequest, CrmResolvedIdentities,
    CrmResolvedIdentity, CrmSearchHit, CrmSearchResponse, CrmSnapshotResponse,
    CrmTaskCreateRequest, CrmTaskDto, CrmTaskListResponse, CrmTaskPatchRequest, MailContact,
    MailThread,
};
use getrich_core::task_contracts::{
    CreateTaskLinkInput, CreateTaskRequest, TaskActionType, TaskLinkEntityType, TaskOriginType,
    TaskPriority, TaskRecord, TaskStatus, UpdateTaskRequest, UpdateTaskStatusRequest,
};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use crate::pool::DbError;
use crate::tasks::{TaskListFilter, TaskStore, TaskStoreError};

mod links;
mod sources;
pub use links::CrmLinks;

pub const MAX_CRM_FILE_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug)]
pub enum CrmError {
    NotFound,
    Conflict(String),
    InvalidInput(String),
    Db(DbError),
}

impl From<sqlx::Error> for CrmError {
    fn from(err: sqlx::Error) -> Self {
        Self::Db(DbError::Sqlx(err))
    }
}

impl From<DbError> for CrmError {
    fn from(err: DbError) -> Self {
        Self::Db(err)
    }
}

#[derive(Clone)]
pub struct CrmStore {
    pool: PgPool,
    manage_shared: bool,
    source_accounts: std::collections::BTreeMap<String, Vec<String>>,
}

impl CrmStore {
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            manage_shared: false,
            source_accounts: Default::default(),
        }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    async fn resolve_workspace_id(&self) -> Result<Uuid, CrmError> {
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

    /// Return only compact navigation targets; classifieds, notes and linked identities
    /// are part of the CRM detail/snapshot contract, not the workbench search.
    pub async fn search_records(
        &self,
        subject: &str,
        term: &str,
    ) -> Result<CrmSearchResponse, CrmError> {
        let term = term.trim();
        if term.is_empty() {
            return Ok(CrmSearchResponse { items: Vec::new() });
        }
        if term.chars().count() > 128 {
            return Err(CrmError::InvalidInput("invalid_search".into()));
        }
        let workspace_id = self.resolve_workspace_id().await?;
        let rows = sqlx::query(
            "SELECT id, record_type, name FROM (
               SELECT c.id, 'contact' AS record_type, c.name, c.created_at
               FROM facai.contacts c
               LEFT JOIN facai.customers co ON co.workspace_id = c.workspace_id
                 AND co.id = c.customer_id AND co.account_subject = c.account_subject
                 AND co.kind = 'company'
               WHERE c.workspace_id = $1 AND c.account_subject = $2 AND NOT c.is_channel_profile
                 AND (c.id = $4 OR strpos(lower(concat_ws(' ', c.name, c.id::text, c.primary_contact, co.name)), lower($3)) > 0)
               UNION ALL
               SELECT co.id, 'company' AS record_type, co.name, co.created_at
               FROM facai.customers co
               WHERE co.workspace_id = $1 AND co.account_subject = $2 AND co.kind = 'company'
                 AND (co.id = $4 OR strpos(lower(concat_ws(' ', co.name, co.id::text, co.primary_contact)), lower($3)) > 0)
             ) AS matches
             ORDER BY (id = $4) DESC NULLS LAST, record_type DESC, created_at, id
             LIMIT 11",
        )
        .bind(workspace_id)
        .bind(subject)
        .bind(term)
        .bind(Uuid::parse_str(term).ok())
        .fetch_all(&self.pool)
        .await?;
        Ok(CrmSearchResponse {
            items: rows
                .into_iter()
                .map(|row| CrmSearchHit {
                    id: row.get::<Uuid, _>("id").to_string(),
                    record_type: row.get("record_type"),
                    name: row.get("name"),
                })
                .collect(),
        })
    }

    pub async fn read_snapshot(&self, subject: &str) -> Result<CrmSnapshotResponse, CrmError> {
        self.read_scoped_snapshot(subject, None, None, false).await
    }

    // Full snapshot is reserved for the CRM overview. Record operations select
    // only the target plus the relations required by their specific response.
    async fn read_scoped_snapshot(
        &self,
        subject: &str,
        kind: Option<&str>,
        id: Option<Uuid>,
        include_related: bool,
    ) -> Result<CrmSnapshotResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        // Different fixed SQL shapes avoid nullable-parameter OR clauses
        // that can defeat indexed record lookups in generic prepared plans.
        let company_predicate = match (id, kind) {
            (Some(_), Some("company")) => "AND id = $3",
            (Some(_), Some("contact")) => {
                "AND id = (SELECT customer_id FROM facai.contacts
                     WHERE workspace_id = $1 AND account_subject = $2 AND id = $3)"
            }
            (Some(_), _) => return Err(CrmError::InvalidInput("invalid_record_type".to_string())),
            (None, _) => "",
        };
        let company_count = if id.is_some() {
            "(SELECT COUNT(*)::int FROM facai.contacts c
               WHERE c.workspace_id = customers.workspace_id
                 AND c.account_subject = customers.account_subject
                 AND c.customer_id = customers.id AND NOT c.is_channel_profile)"
        } else {
            // The overview already loads all contacts; count those in memory.
            "NULL::int"
        };
        let company_sql = format!(
            "SELECT id, external_ref, source_id, name, status, level_id, primary_contact,
                    owner_name, note, region_label, starred, order_count,
                    sales_amount::text AS sales_amount, sales_currency, last_contact_at,
                    created_at, updated_at, {company_count} AS contact_count
             FROM facai.customers
             WHERE workspace_id = $1 AND kind = 'company' AND account_subject = $2
               {company_predicate}
             ORDER BY created_at ASC, id ASC",
        );
        let company_query = sqlx::query(&company_sql).bind(workspace_id).bind(subject);
        let company_rows = if let Some(record_id) = id {
            company_query.bind(record_id).fetch_all(&self.pool).await?
        } else {
            company_query.fetch_all(&self.pool).await?
        };

        let contact_predicate = match (id, kind, include_related) {
            (Some(_), Some("company"), true) => "AND customer_id = $3 AND NOT is_channel_profile",
            (Some(_), Some("company"), false) => "AND false",
            (Some(_), Some("contact"), true) => {
                "AND (id = $3 OR (NOT is_channel_profile AND customer_id = (SELECT customer_id FROM facai.contacts
                     WHERE workspace_id = $1 AND account_subject = $2 AND id = $3)))"
            }
            (Some(_), Some("contact"), false) => "AND id = $3",
            (None, _, _) => "AND NOT is_channel_profile",
            _ => return Err(CrmError::InvalidInput("invalid_record_type".to_string())),
        };
        let contact_sql = format!(
            "SELECT id, external_ref, customer_id, source_id, name, status, level_id, is_channel_profile,
                    primary_contact, owner_name, note, region_label, starred, order_count,
                    sales_amount::text AS sales_amount, sales_currency, last_contact_at,
                    created_at, updated_at
             FROM facai.contacts
             WHERE workspace_id = $1 AND account_subject = $2
               {contact_predicate}
             ORDER BY created_at ASC, id ASC",
        );
        let contact_query = sqlx::query(&contact_sql).bind(workspace_id).bind(subject);
        let contact_rows = match (id, kind, include_related) {
            // Company create/patch needs the count, not contact records.
            (Some(_), Some("company"), false) => Vec::new(),
            (Some(record_id), _, _) => contact_query.bind(record_id).fetch_all(&self.pool).await?,
            _ => contact_query.fetch_all(&self.pool).await?,
        };

        let identity_predicate = if id.is_some() {
            "AND i.contact_id = ANY($3)"
        } else {
            "AND NOT c.is_channel_profile"
        };
        let identity_sql = format!(
            "SELECT i.id, i.contact_id, i.channel, i.identity_scope, i.integration_account_id,
                    i.external_value, i.display_name, i.is_primary, i.link_source,
                    i.created_at, i.updated_at
             FROM facai.contact_identities i
             JOIN facai.contacts c ON c.workspace_id = i.workspace_id AND c.id = i.contact_id
             WHERE i.workspace_id = $1 AND c.account_subject = $2
               {identity_predicate}
             ORDER BY i.is_primary DESC, i.created_at ASC",
        );
        let identity_query = sqlx::query(&identity_sql).bind(workspace_id).bind(subject);
        let identity_rows = if id.is_some() {
            let contact_ids = contact_rows
                .iter()
                .map(|r| r.get::<Uuid, _>("id"))
                .collect::<Vec<_>>();
            if contact_ids.is_empty() {
                Vec::new()
            } else {
                identity_query
                    .bind(contact_ids)
                    .fetch_all(&self.pool)
                    .await?
            }
        } else {
            identity_query.fetch_all(&self.pool).await?
        };

        let source_filter = id.map(|_| {
            company_rows
                .iter()
                .chain(&contact_rows)
                .filter_map(|r| r.get::<Option<Uuid>, _>("source_id"))
                .collect::<Vec<_>>()
        });
        let level_filter = id.map(|_| {
            company_rows
                .iter()
                .chain(&contact_rows)
                .filter_map(|r| r.get::<Option<Uuid>, _>("level_id"))
                .collect::<Vec<_>>()
        });
        let mut sources = self
            .list_classifications(workspace_id, subject, "source", source_filter.as_deref())
            .await?;
        if id.is_none() {
            let referenced: HashSet<_> = company_rows
                .iter()
                .chain(&contact_rows)
                .filter_map(|r| r.get::<Option<Uuid>, _>("source_id"))
                .map(|id| id.to_string())
                .collect();
            sources.retain(|item| {
                item.inactive != Some(true)
                    || self.source_accounts.contains_key(&item.code)
                    || referenced.contains(&item.id)
            });
        }
        let levels = self
            .list_classifications(workspace_id, subject, "level", level_filter.as_deref())
            .await?;
        let source_names: HashMap<String, String> = sources
            .iter()
            .map(|s| (s.id.clone(), s.name.clone()))
            .collect();
        let level_names: HashMap<String, String> = levels
            .iter()
            .map(|l| (l.id.clone(), l.name.clone()))
            .collect();

        let mut identities_by_contact: HashMap<String, Vec<CrmChannelIdentityDto>> = HashMap::new();
        for row in identity_rows {
            let cid: Uuid = row.get("contact_id");
            let dto = row_to_identity(&row);
            identities_by_contact
                .entry(cid.to_string())
                .or_default()
                .push(dto);
        }

        let mut company_names: HashMap<String, String> = HashMap::new();
        for row in &company_rows {
            let id: Uuid = row.get("id");
            let name: String = row.get("name");
            company_names.insert(id.to_string(), name);
        }

        let mut contact_counts: HashMap<String, i32> = HashMap::new();
        for row in &contact_rows {
            if let Some(cid) = row.get::<Option<Uuid>, _>("customer_id") {
                *contact_counts.entry(cid.to_string()).or_insert(0) += 1;
            }
        }
        // Use the same link semantics as TaskStore::crm_counts. A legacy customer
        // link can refer to a contact, but a contact link never denotes a company.
        let pending = if id.is_none() {
            Some(
                sqlx::query_as::<_, (String, bool)>(
                    "SELECT l.entity_ref, bool_or(l.entity_type = 'customer')
                 FROM facai.tasks t JOIN facai.task_links l
                   ON l.workspace_id = t.workspace_id AND l.task_id = t.id
                 WHERE t.workspace_id = $1 AND t.account_subject = $2
                   AND t.completed_at IS NULL AND t.status <> 'cancelled'
                   AND l.entity_type IN ('customer', 'contact')
                 GROUP BY l.entity_ref",
                )
                .bind(workspace_id)
                .bind(subject)
                .fetch_all(&self.pool)
                .await?
                .into_iter()
                .collect::<HashMap<_, _>>(),
            )
        } else {
            None
        };
        let companies = company_rows
            .iter()
            .map(|row| {
                let id: Uuid = row.get("id");
                let id_str = id.to_string();
                let source_id: Option<Uuid> = row.get("source_id");
                let level_id: Option<Uuid> = row.get("level_id");
                let source_id_str = source_id.map(|u| u.to_string());
                let level_id_str = level_id.map(|u| u.to_string());
                CrmRecordDto {
                    has_pending_task: pending
                        .as_ref()
                        .map(|links| links.get(&id_str) == Some(&true)),
                    id: id_str.clone(),
                    is_channel_profile: None,
                    external_ref: row.get("external_ref"),
                    record_type: "company".to_string(),
                    name: row.get("name"),
                    status: row.get("status"),
                    contact: row.get("primary_contact"),
                    company_id: None,
                    company: None,
                    source_name: source_id_str
                        .as_ref()
                        .and_then(|s| source_names.get(s).cloned()),
                    source_id: source_id_str,
                    level: level_id_str
                        .as_ref()
                        .and_then(|s| level_names.get(s).cloned()),
                    level_id: level_id_str,
                    owner: row.get("owner_name"),
                    note: row.get("note"),
                    region_label: row.get("region_label"),
                    starred: row.get("starred"),
                    order_count: row.get("order_count"),
                    sales_amount: row.get("sales_amount"),
                    sales_currency: row.get("sales_currency"),
                    last_contact_at: row
                        .get::<Option<DateTime<Utc>>, _>("last_contact_at")
                        .map(|t| t.to_rfc3339()),
                    contact_count: Some(
                        row.get::<Option<i32>, _>("contact_count")
                            .unwrap_or_else(|| *contact_counts.get(&id_str).unwrap_or(&0)),
                    ),
                    identities: Vec::new(),
                    created_at: row.get::<DateTime<Utc>, _>("created_at").to_rfc3339(),
                    updated_at: row.get::<DateTime<Utc>, _>("updated_at").to_rfc3339(),
                }
            })
            .collect();

        let contacts = contact_rows
            .iter()
            .map(|row| {
                let id: Uuid = row.get("id");
                let id_str = id.to_string();
                let company_id: Option<Uuid> = row.get("customer_id");
                let company_id_str = company_id.map(|u| u.to_string());
                let source_id: Option<Uuid> = row.get("source_id");
                let source_id_str = source_id.map(|u| u.to_string());
                let level_id: Option<Uuid> = row.get("level_id");
                let level_id_str = level_id.map(|u| u.to_string());
                let identities = identities_by_contact.remove(&id_str).unwrap_or_default();
                let primary_from_ident = identities
                    .iter()
                    .find(|i| i.is_primary)
                    .or_else(|| identities.first())
                    .map(|i| i.external_value.clone());
                let primary_contact: Option<String> = row.get("primary_contact");
                CrmRecordDto {
                    has_pending_task: pending.as_ref().map(|links| links.contains_key(&id_str)),
                    id: id_str,
                    is_channel_profile: row.get::<bool, _>("is_channel_profile").then_some(true),
                    external_ref: row.get("external_ref"),
                    record_type: "contact".to_string(),
                    name: row.get("name"),
                    status: row.get("status"),
                    contact: primary_contact.or(primary_from_ident),
                    company: company_id_str
                        .as_ref()
                        .and_then(|c| company_names.get(c).cloned()),
                    company_id: company_id_str,
                    source_name: source_id_str
                        .as_ref()
                        .and_then(|s| source_names.get(s).cloned()),
                    source_id: source_id_str,
                    level: level_id_str
                        .as_ref()
                        .and_then(|s| level_names.get(s).cloned()),
                    level_id: level_id_str,
                    owner: row.get("owner_name"),
                    note: row.get("note"),
                    region_label: row.get("region_label"),
                    starred: row.get("starred"),
                    order_count: row.get("order_count"),
                    sales_amount: row.get("sales_amount"),
                    sales_currency: row.get("sales_currency"),
                    last_contact_at: row
                        .get::<Option<DateTime<Utc>>, _>("last_contact_at")
                        .map(|t| t.to_rfc3339()),
                    contact_count: None,
                    identities,
                    created_at: row.get::<DateTime<Utc>, _>("created_at").to_rfc3339(),
                    updated_at: row.get::<DateTime<Utc>, _>("updated_at").to_rfc3339(),
                }
            })
            .collect();

        Ok(CrmSnapshotResponse {
            sources,
            levels,
            contacts,
            companies,
        })
    }

    async fn list_classifications(
        &self,
        workspace_id: Uuid,
        subject: &str,
        kind: &str,
        ids: Option<&[Uuid]>,
    ) -> Result<Vec<CrmClassificationDto>, CrmError> {
        let table = if kind == "level" {
            "facai.crm_levels"
        } else {
            "facai.crm_sources"
        };
        let predicate = if ids.is_some() {
            "AND id = ANY($3)"
        } else {
            ""
        };
        let sql = format!(
            "SELECT id, code, name, is_preset, sort_order, account_subject
             FROM {table}
             WHERE workspace_id = $1 AND archived_at IS NULL
               AND (account_subject = '' OR account_subject = $2)
               {predicate}
             ORDER BY sort_order ASC, name ASC, id ASC"
        );
        let query = sqlx::query(&sql).bind(workspace_id).bind(subject);
        let rows = if let Some(ids) = ids {
            if ids.is_empty() {
                Vec::new()
            } else {
                query.bind(ids).fetch_all(&self.pool).await?
            }
        } else {
            query.fetch_all(&self.pool).await?
        };
        let mut items: Vec<_> = rows
            .into_iter()
            .map(|r| {
                let mut item = CrmClassificationDto {
                    id: r.get::<Uuid, _>("id").to_string(),
                    code: r.get("code"),
                    name: r.get("name"),
                    is_preset: r.get("is_preset"),
                    sort_order: r.get("sort_order"),
                    integration: None,
                    accounts: None,
                    inactive: None,
                    read_only: None,
                };
                if kind == "source" {
                    self.describe_source(&mut item, r.get::<&str, _>("account_subject").is_empty());
                }
                item
            })
            .collect();
        if kind == "source" {
            items.sort_by_key(|item| (item.integration.is_none(), item.read_only != Some(true)));
        }
        Ok(items)
    }

    pub async fn create_classification(
        &self,
        subject: &str,
        req: &CrmClassificationCreateRequest,
    ) -> Result<CrmClassificationDto, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        sources::lock_catalog(&mut tx, workspace_id).await?;
        let name = req.name.trim();
        if name.is_empty() {
            return Err(CrmError::InvalidInput(
                "classification_name_empty".to_string(),
            ));
        }
        let table = match req.kind.as_str() {
            "source" => "facai.crm_sources",
            "level" => "facai.crm_levels",
            _ => {
                return Err(CrmError::InvalidInput(
                    "invalid_classification_kind".to_string(),
                ));
            }
        };
        if req.kind == "source" && name.chars().count() > 32 {
            return Err(CrmError::InvalidInput("invalid_source_name".into()));
        }
        let existing_sql = format!(
            "SELECT 1 FROM {table} \
             WHERE workspace_id = $1 AND archived_at IS NULL AND lower(btrim(name)) = lower(btrim($2))"
        );
        if sqlx::query(&existing_sql)
            .bind(workspace_id)
            .bind(name)
            .fetch_optional(&mut *tx)
            .await?
            .is_some()
        {
            return Err(CrmError::Conflict(
                "classification_name_duplicate".to_string(),
            ));
        }
        let max_order_sql = format!(
            "SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM {table} WHERE workspace_id = $1"
        );
        let max_order: i32 = sqlx::query(&max_order_sql)
            .bind(workspace_id)
            .fetch_one(&mut *tx)
            .await?
            .get("max_order");
        let code = format!("custom_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let insert_sql = format!(
            "INSERT INTO {table} (workspace_id, account_subject, code, name, is_preset, sort_order) \
             VALUES ($1, $2, $3, $4, false, $5) \
             RETURNING id, code, name, is_preset, sort_order"
        );
        let row = sqlx::query(&insert_sql)
            .bind(workspace_id)
            .bind(subject)
            .bind(&code)
            .bind(name)
            .bind(max_order + 10)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(CrmClassificationDto {
            id: row.get::<Uuid, _>("id").to_string(),
            code: row.get("code"),
            name: row.get("name"),
            is_preset: row.get("is_preset"),
            sort_order: row.get("sort_order"),
            integration: None,
            accounts: None,
            inactive: None,
            read_only: None,
        })
    }

    pub async fn update_classification(
        &self,
        subject: &str,
        kind: &str,
        id: Uuid,
        req: &CrmClassificationUpdateRequest,
    ) -> Result<CrmClassificationDto, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        sources::lock_catalog(&mut tx, workspace_id).await?;
        let table = match kind {
            "source" => "facai.crm_sources",
            "level" => "facai.crm_levels",
            _ => {
                return Err(CrmError::InvalidInput(
                    "invalid_classification_kind".to_string(),
                ));
            }
        };
        self.lock_editable(&mut tx, workspace_id, subject, kind, id)
            .await?;
        if let Some(ref name) = req.name {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err(CrmError::InvalidInput(
                    "classification_name_empty".to_string(),
                ));
            }
            if kind == "source" && trimmed.chars().count() > 32 {
                return Err(CrmError::InvalidInput("invalid_source_name".into()));
            }
            let dup_sql = format!(
                "SELECT 1 FROM {table} \
                 WHERE workspace_id = $1 AND id <> $2 AND archived_at IS NULL \
                   AND lower(btrim(name)) = lower(btrim($3))"
            );
            if sqlx::query(&dup_sql)
                .bind(workspace_id)
                .bind(id)
                .bind(trimmed)
                .fetch_optional(&mut *tx)
                .await?
                .is_some()
            {
                return Err(CrmError::Conflict(
                    "classification_name_duplicate".to_string(),
                ));
            }
        }
        let sql = format!(
            "UPDATE {table} \
             SET name = COALESCE(NULLIF(btrim($3), ''), name), \
                 sort_order = COALESCE($4, sort_order) \
             WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL \
             RETURNING id, code, name, is_preset, sort_order"
        );
        let row = sqlx::query(&sql)
            .bind(workspace_id)
            .bind(id)
            .bind(req.name.as_deref().unwrap_or(""))
            .bind(req.sort_order)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CrmError::NotFound)?;
        tx.commit().await?;
        Ok(CrmClassificationDto {
            id: row.get::<Uuid, _>("id").to_string(),
            code: row.get("code"),
            name: row.get("name"),
            is_preset: row.get("is_preset"),
            sort_order: row.get("sort_order"),
            integration: None,
            accounts: None,
            inactive: None,
            read_only: None,
        })
    }

    pub async fn delete_classification(
        &self,
        subject: &str,
        kind: &str,
        id: Uuid,
    ) -> Result<(), CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        sources::lock_catalog(&mut tx, workspace_id).await?;
        let (table, col) = match kind {
            "source" => ("facai.crm_sources", "source_id"),
            "level" => ("facai.crm_levels", "level_id"),
            _ => {
                return Err(CrmError::InvalidInput(
                    "invalid_classification_kind".to_string(),
                ));
            }
        };
        self.lock_editable(&mut tx, workspace_id, subject, kind, id)
            .await?;
        let in_use_sql = format!(
            "SELECT (EXISTS(SELECT 1 FROM facai.contacts WHERE workspace_id = $1 AND {col} = $2) \
                 OR EXISTS(SELECT 1 FROM facai.customers WHERE workspace_id = $1 AND {col} = $2)) AS used"
        );
        let used: bool = sqlx::query(&in_use_sql)
            .bind(workspace_id)
            .bind(id)
            .fetch_one(&mut *tx)
            .await?
            .get("used");
        if used {
            return Err(CrmError::Conflict("classification_in_use".to_string()));
        }
        let del_sql = format!(
            "UPDATE {table} SET archived_at = now() \
             WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL"
        );
        let res = sqlx::query(&del_sql)
            .bind(workspace_id)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if res.rows_affected() == 0 {
            return Err(CrmError::NotFound);
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn reorder_classifications(
        &self,
        subject: &str,
        req: &CrmClassificationReorderRequest,
    ) -> Result<(), CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        sources::lock_catalog(&mut tx, workspace_id).await?;
        let table = match req.kind.as_str() {
            "source" => "facai.crm_sources",
            "level" => "facai.crm_levels",
            _ => {
                return Err(CrmError::InvalidInput(
                    "invalid_classification_kind".to_string(),
                ));
            }
        };
        for (idx, raw_id) in req.ids.iter().enumerate() {
            let uuid = Uuid::parse_str(raw_id)
                .map_err(|_| CrmError::InvalidInput("invalid_classification_id".to_string()))?;
            self.lock_editable(&mut tx, workspace_id, subject, &req.kind, uuid)
                .await?;
            let sql =
                format!("UPDATE {table} SET sort_order = $3 WHERE workspace_id = $1 AND id = $2");
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(uuid)
                .bind(((idx + 1) * 10) as i32)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn create_record(
        &self,
        subject: &str,
        req: &CrmRecordCreateRequest,
    ) -> Result<CrmRecordDto, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let name = req.name.trim();
        if name.is_empty() {
            return Err(CrmError::InvalidInput("record_name_empty".to_string()));
        }
        let source_id = parse_optional_uuid(req.source_id.as_deref())?;
        let level_id = parse_optional_uuid(req.level_id.as_deref())?;
        let company_id = parse_optional_uuid(req.company_id.as_deref())?;
        let status = req
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("潜在客户");
        let primary_contact = req
            .contact
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let mut tx = self.pool.begin().await?;
        if let Some(id) = source_id {
            self.check_source(&mut tx, workspace_id, subject, id)
                .await?;
        }
        let id = if req.record_type == "company" {
            let row = sqlx::query(
                "INSERT INTO facai.customers \
                 (workspace_id, account_subject, source_id, name, kind, status, level_id, \
                  primary_contact, owner_name, note, region_label, starred) \
                 VALUES ($1, $2, $3, $4, 'company', $5, $6, $7, $8, $9, $10, $11) \
                 RETURNING id",
            )
            .bind(workspace_id)
            .bind(subject)
            .bind(source_id)
            .bind(name)
            .bind(status)
            .bind(level_id)
            .bind(primary_contact)
            .bind(clean_opt(req.owner.as_deref()))
            .bind(clean_opt(req.note.as_deref()))
            .bind(clean_opt(req.region_label.as_deref()))
            .bind(req.starred.unwrap_or(false))
            .fetch_one(&mut *tx)
            .await?;
            row.get::<Uuid, _>("id")
        } else if req.record_type == "contact" {
            let row = sqlx::query(
                "INSERT INTO facai.contacts \
                 (workspace_id, account_subject, customer_id, source_id, name, status, level_id, \
                  primary_contact, owner_name, note, region_label, starred) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) \
                 RETURNING id",
            )
            .bind(workspace_id)
            .bind(subject)
            .bind(company_id)
            .bind(source_id)
            .bind(name)
            .bind(status)
            .bind(level_id)
            .bind(primary_contact)
            .bind(clean_opt(req.owner.as_deref()))
            .bind(clean_opt(req.note.as_deref()))
            .bind(clean_opt(req.region_label.as_deref()))
            .bind(req.starred.unwrap_or(false))
            .fetch_one(&mut *tx)
            .await?;
            let cid: Uuid = row.get("id");
            if let Some(identities) = &req.identities {
                for ident in identities {
                    insert_identity_tx(&mut tx, workspace_id, cid, ident).await?;
                }
            } else if let Some(val) = primary_contact {
                let inferred = infer_identity_from_contact(val);
                insert_identity_tx(&mut tx, workspace_id, cid, &inferred).await?;
            }
            cid
        } else {
            return Err(CrmError::InvalidInput("invalid_record_type".to_string()));
        };
        tx.commit().await?;
        let snap = self
            .read_scoped_snapshot(subject, Some(&req.record_type), Some(id), false)
            .await?;
        let list = if req.record_type == "company" {
            snap.companies
        } else {
            snap.contacts
        };
        list.into_iter()
            .find(|r| r.id == id.to_string())
            .ok_or(CrmError::NotFound)
    }

    pub async fn patch_record(
        &self,
        subject: &str,
        kind: &str,
        raw_id: &str,
        req: &CrmRecordPatchRequest,
    ) -> Result<CrmRecordDto, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let id = resolve_record_uuid(&self.pool, workspace_id, subject, kind, raw_id).await?;
        let table = if kind == "company" {
            "facai.customers"
        } else {
            "facai.contacts"
        };

        let mut tx = self.pool.begin().await?;
        let check_sql = format!(
            "SELECT updated_at, source_id FROM {table} WHERE workspace_id = $1 AND account_subject = $2 AND id = $3 FOR UPDATE"
        );
        let row = sqlx::query(&check_sql)
            .bind(workspace_id)
            .bind(subject)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CrmError::NotFound)?;
        let current_updated: DateTime<Utc> = row.get("updated_at");
        if let Some(ref expected) = req.expected_updated_at
            && let Ok(expected_dt) = DateTime::parse_from_rfc3339(expected)
            && expected_dt.with_timezone(&Utc) != current_updated
        {
            return Err(CrmError::Conflict(
                "record_modified_concurrently".to_string(),
            ));
        }

        if let Some(ref name) = req.name {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err(CrmError::InvalidInput("record_name_empty".to_string()));
            }
            let sql = format!(
                "UPDATE {table} SET name = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(trimmed)
                .execute(&mut *tx)
                .await?;
        }
        if let Some(ref contact_opt) = req.contact {
            let sql = format!(
                "UPDATE {table} SET primary_contact = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(clean_opt(contact_opt.as_deref()))
                .execute(&mut *tx)
                .await?;
        }
        if kind != "company"
            && let Some(ref company_opt) = req.company_id
        {
            let cid = parse_optional_uuid(company_opt.as_deref())?;
            sqlx::query("UPDATE facai.contacts SET customer_id = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3")
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(cid)
                .execute(&mut *tx)
                .await?;
        }
        if let Some(ref source_opt) = req.source_id {
            let sid = parse_optional_uuid(source_opt.as_deref())?;
            if let Some(id) = sid
                && sid != row.get::<Option<Uuid>, _>("source_id")
            {
                self.check_source(&mut tx, workspace_id, subject, id)
                    .await?;
            }
            let sql = format!(
                "UPDATE {table} SET source_id = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(sid)
                .execute(&mut *tx)
                .await?;
        }
        if let Some(ref level_opt) = req.level_id {
            let lid = parse_optional_uuid(level_opt.as_deref())?;
            let sql = format!(
                "UPDATE {table} SET level_id = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(lid)
                .execute(&mut *tx)
                .await?;
        }
        if let Some(ref status) = req.status {
            let trimmed = status.trim();
            if !trimmed.is_empty() {
                let sql = format!(
                    "UPDATE {table} SET status = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
                );
                sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(subject)
                    .bind(id)
                    .bind(trimmed)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        if let Some(ref owner_opt) = req.owner {
            let sql = format!(
                "UPDATE {table} SET owner_name = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(clean_opt(owner_opt.as_deref()))
                .execute(&mut *tx)
                .await?;
        }
        if let Some(ref note_opt) = req.note {
            let sql = format!(
                "UPDATE {table} SET note = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(clean_opt(note_opt.as_deref()))
                .execute(&mut *tx)
                .await?;
        }
        if let Some(ref region_opt) = req.region_label {
            let sql = format!(
                "UPDATE {table} SET region_label = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(clean_opt(region_opt.as_deref()))
                .execute(&mut *tx)
                .await?;
        }
        if let Some(starred) = req.starred {
            let sql = format!(
                "UPDATE {table} SET starred = $4, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = $3"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .bind(starred)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;

        let snap = self
            .read_scoped_snapshot(subject, Some(kind), Some(id), false)
            .await?;
        let list = if kind == "company" {
            snap.companies
        } else {
            snap.contacts
        };
        list.into_iter()
            .find(|r| r.id == id.to_string())
            .ok_or(CrmError::NotFound)
    }

    pub async fn bulk_patch(
        &self,
        subject: &str,
        req: &CrmBulkPatchRequest,
    ) -> Result<CrmBulkPatchResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let table = if req.kind == "company" {
            "facai.customers"
        } else {
            "facai.contacts"
        };
        let mut uuids = Vec::with_capacity(req.ids.len());
        for raw in &req.ids {
            if let Ok(u) =
                resolve_record_uuid(&self.pool, workspace_id, subject, &req.kind, raw).await
            {
                uuids.push(u);
            }
        }
        if uuids.is_empty() {
            return Ok(CrmBulkPatchResponse { updated_count: 0 });
        }
        let mut tx = self.pool.begin().await?;
        if let Some(ref owner_opt) = req.owner {
            let sql = format!(
                "UPDATE {table} SET owner_name = $3, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = ANY($4)"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(clean_opt(owner_opt.as_deref()))
                .bind(&uuids)
                .execute(&mut *tx)
                .await?;
        }
        if let Some(ref source_id) = req.source_id {
            let sid = Uuid::parse_str(source_id)
                .map_err(|_| CrmError::InvalidInput("invalid_source_id".to_string()))?;
            self.check_source(&mut tx, workspace_id, subject, sid)
                .await?;
            let sql = format!(
                "UPDATE {table} SET source_id = $3, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = ANY($4)"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(sid)
                .bind(&uuids)
                .execute(&mut *tx)
                .await?;
        }
        if let Some(ref level_opt) = req.level_id {
            let lid = parse_optional_uuid(level_opt.as_deref())?;
            let sql = format!(
                "UPDATE {table} SET level_id = $3, updated_at = now() WHERE workspace_id = $1 AND account_subject = $2 AND id = ANY($4)"
            );
            sqlx::query(&sql)
                .bind(workspace_id)
                .bind(subject)
                .bind(lid)
                .bind(&uuids)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(CrmBulkPatchResponse {
            updated_count: uuids.len() as i64,
        })
    }

    pub async fn delete_record(
        &self,
        subject: &str,
        kind: &str,
        raw_id: &str,
    ) -> Result<(), CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let id = resolve_record_uuid(&self.pool, workspace_id, subject, kind, raw_id).await?;
        let mut tx = self.pool.begin().await?;
        if kind == "company" {
            sqlx::query("UPDATE facai.contacts SET customer_id = NULL WHERE workspace_id = $1 AND account_subject = $2 AND customer_id = $3")
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            let res = sqlx::query("DELETE FROM facai.customers WHERE workspace_id = $1 AND account_subject = $2 AND id = $3 AND kind = 'company'")
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            if res.rows_affected() == 0 {
                return Err(CrmError::NotFound);
            }
        } else {
            let res = sqlx::query("DELETE FROM facai.contacts WHERE workspace_id = $1 AND account_subject = $2 AND id = $3")
                .bind(workspace_id)
                .bind(subject)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            if res.rows_affected() == 0 {
                return Err(CrmError::NotFound);
            }
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn lookup_identity(
        &self,
        subject: &str,
        channel: &str,
        external_value: &str,
    ) -> Result<CrmIdentityLookupResponse, CrmError> {
        self.lookup_scoped_identity(subject, channel, external_value, "", "")
            .await
    }

    pub async fn lookup_scoped_identity(
        &self,
        subject: &str,
        channel: &str,
        external_value: &str,
        identity_scope: &str,
        integration_account_id: &str,
    ) -> Result<CrmIdentityLookupResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let normalized = scoped_identity_value(channel, external_value, identity_scope);
        if normalized.is_empty() {
            return Ok(CrmIdentityLookupResponse {
                matches: Vec::new(),
                record: None,
                exact_contact_id: None,
                has_conflict: false,
            });
        }
        let rows = sqlx::query(
            "SELECT DISTINCT c.id AS contact_id, c.name, comp.name AS company, c.primary_contact \
             FROM facai.contact_identities i \
             JOIN facai.contacts c ON c.workspace_id = i.workspace_id AND c.id = i.contact_id \
             LEFT JOIN facai.customers comp ON comp.workspace_id = c.workspace_id AND comp.id = c.customer_id \
             WHERE i.workspace_id = $1 AND c.account_subject = $2 \
               AND i.channel = $3 AND i.identity_scope = $5 AND i.integration_account_id = $6 \
               AND (CASE WHEN $5 = '' AND $3 = 'email' \
                    THEN lower(btrim(i.external_value)) = $4 ELSE i.external_value = $4 END) \
             ORDER BY c.name ASC",
        )
        .bind(workspace_id)
        .bind(subject)
        .bind(channel.trim().to_lowercase())
        .bind(&normalized)
        .bind(identity_scope.trim())
        .bind(integration_account_id.trim())
        .fetch_all(&self.pool)
        .await?;

        let matches: Vec<CrmIdentityConflictCandidate> = rows
            .into_iter()
            .map(|r| CrmIdentityConflictCandidate {
                contact_id: r.get::<Uuid, _>("contact_id").to_string(),
                name: r.get("name"),
                company: r.get("company"),
                primary_contact: r.get("primary_contact"),
            })
            .collect();
        let exact_contact_id = if matches.len() == 1 {
            Some(matches[0].contact_id.clone())
        } else {
            None
        };
        let has_conflict = matches.len() > 1;
        // Resolve just this contact, without loading the directory, tasks, files or mail.
        let record = if let Some(id) = exact_contact_id.as_deref() {
            self.read_scoped_snapshot(
                subject,
                Some("contact"),
                Some(Uuid::parse_str(id).map_err(|_| CrmError::NotFound)?),
                false,
            )
            .await?
            .contacts
            .into_iter()
            .next()
        } else {
            None
        };
        Ok(CrmIdentityLookupResponse {
            matches,
            record,
            exact_contact_id,
            has_conflict,
        })
    }

    /// Resolve presentation data for a list without loading each contact's detail.
    pub async fn resolve_identities(
        &self,
        subject: &str,
        identities: &[CrmIdentityKey],
    ) -> Result<CrmResolvedIdentities, CrmError> {
        if identities.len() > 100 {
            return Err(CrmError::InvalidInput("too_many_identities".into()));
        }
        if identities.is_empty() {
            return Ok(CrmResolvedIdentities { matches: vec![] });
        }
        let mut channels = Vec::with_capacity(identities.len());
        let mut values = Vec::with_capacity(identities.len());
        let mut scopes = Vec::with_capacity(identities.len());
        let mut accounts = Vec::with_capacity(identities.len());
        for key in identities {
            let scope = key.identity_scope.as_deref().unwrap_or_default().trim();
            let account = key
                .integration_account_id
                .as_deref()
                .unwrap_or_default()
                .trim();
            if [&key.channel, &key.external_value, scope, account]
                .iter()
                .any(|value| value.contains('\0'))
            {
                return Err(CrmError::InvalidInput("invalid_identity".into()));
            }
            channels.push(key.channel.trim().to_lowercase());
            values.push(scoped_identity_value(
                &key.channel,
                &key.external_value,
                scope,
            ));
            scopes.push(scope);
            accounts.push(account);
        }

        // Use the same workspace selection as resolve_workspace_id without creating
        // a workspace on a read. Ordinality preserves duplicate inputs and gaps.
        let rows = sqlx::query_as::<_, (i64, String, String)>(
            "SELECT k.n - 1, min(c.id::text), min(c.name)
             FROM unnest($2::text[], $3::text[], $4::text[], $5::text[])
                  WITH ORDINALITY AS k(channel, value, scope, account, n)
             JOIN facai.contact_identities i
               ON i.channel = k.channel AND i.identity_scope = k.scope
              AND i.integration_account_id = k.account
              AND (CASE WHEN k.scope = '' AND k.channel = 'email'
                        THEN lower(btrim(i.external_value)) ELSE i.external_value END) = k.value
             JOIN facai.contacts c ON c.workspace_id = i.workspace_id AND c.id = i.contact_id
             WHERE c.account_subject = $1 AND k.value <> ''
               AND i.workspace_id = (SELECT id FROM facai.workspaces ORDER BY created_at ASC LIMIT 1)
             GROUP BY k.n HAVING count(DISTINCT c.id) = 1 ORDER BY k.n",
        )
        .bind(subject)
        .bind(channels)
        .bind(values)
        .bind(scopes)
        .bind(accounts)
        .fetch_all(&self.pool)
        .await?;
        let matches = rows
            .into_iter()
            .map(|(index, contact_id, name)| CrmResolvedIdentity {
                index: index as usize,
                contact_id,
                name,
            })
            .collect();
        Ok(CrmResolvedIdentities { matches })
    }

    pub async fn add_identity(
        &self,
        subject: &str,
        raw_contact_id: &str,
        input: &CrmIdentityInput,
    ) -> Result<CrmIdentityAddResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let contact_id =
            resolve_record_uuid(&self.pool, workspace_id, subject, "contact", raw_contact_id)
                .await?;
        let mut tx = self.pool.begin().await?;
        let ident = insert_identity_tx(&mut tx, workspace_id, contact_id, input).await?;
        tx.commit().await?;

        let lookup = self
            .lookup_scoped_identity(
                subject,
                &ident.channel,
                &ident.external_value,
                &ident.identity_scope,
                &ident.integration_account_id,
            )
            .await?;
        let conflicts = lookup
            .matches
            .into_iter()
            .filter(|m| m.contact_id != contact_id.to_string())
            .collect();
        Ok(CrmIdentityAddResponse {
            identity: ident,
            conflicts,
        })
    }

    pub async fn remove_identity(
        &self,
        subject: &str,
        raw_contact_id: &str,
        identity_id: Uuid,
    ) -> Result<(), CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let contact_id =
            resolve_record_uuid(&self.pool, workspace_id, subject, "contact", raw_contact_id)
                .await?;
        // A mirrored primary value is also consulted by the mail projection and
        // form fallback. Detach it atomically, preserving later manual edits.
        let res = sqlx::query(
            "WITH removed AS (
               DELETE FROM facai.contact_identities
               WHERE workspace_id = $1 AND contact_id = $2 AND id = $3
               RETURNING external_value, is_primary
             )
             UPDATE facai.contacts c
             SET primary_contact = CASE
                   WHEN r.is_primary AND c.primary_contact = r.external_value THEN NULL
                   ELSE c.primary_contact
                 END,
                 updated_at = now()
             FROM removed r
             WHERE c.workspace_id = $1 AND c.id = $2 AND c.account_subject = $4",
        )
        .bind(workspace_id)
        .bind(contact_id)
        .bind(identity_id)
        .bind(subject)
        .execute(&self.pool)
        .await?;
        if res.rows_affected() == 0 {
            return Err(CrmError::NotFound);
        }
        Ok(())
    }

    pub async fn set_primary_identity(
        &self,
        subject: &str,
        raw_contact_id: &str,
        identity_id: Uuid,
    ) -> Result<(), CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let contact_id =
            resolve_record_uuid(&self.pool, workspace_id, subject, "contact", raw_contact_id)
                .await?;
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "UPDATE facai.contact_identities SET is_primary = false, updated_at = now() \
             WHERE workspace_id = $1 AND contact_id = $2",
        )
        .bind(workspace_id)
        .bind(contact_id)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query(
            "UPDATE facai.contact_identities SET is_primary = true, updated_at = now() \
             WHERE workspace_id = $1 AND contact_id = $2 AND id = $3 \
             RETURNING external_value",
        )
        .bind(workspace_id)
        .bind(contact_id)
        .bind(identity_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(CrmError::NotFound)?;
        let val: String = row.get("external_value");
        sqlx::query(
            "UPDATE facai.contacts SET primary_contact = $3, updated_at = now() \
             WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(contact_id)
        .bind(&val)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn read_detail(
        &self,
        subject: &str,
        kind: &str,
        raw_id: &str,
    ) -> Result<CrmContactDetailResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let id = resolve_record_uuid(&self.pool, workspace_id, subject, kind, raw_id).await?;
        let snap = self
            .read_scoped_snapshot(subject, Some(kind), Some(id), true)
            .await?;
        let id_str = id.to_string();

        let record = if kind == "company" {
            snap.companies.iter().find(|r| r.id == id_str).cloned()
        } else {
            snap.contacts.iter().find(|r| r.id == id_str).cloned()
        }
        .ok_or(CrmError::NotFound)?;

        let company_contacts: Vec<CrmRecordDto> = if kind == "company" {
            snap.contacts
                .iter()
                .filter(|c| c.company_id.as_deref() == Some(id_str.as_str()))
                .cloned()
                .collect()
        } else if let Some(ref cid) = record.company_id {
            snap.contacts
                .iter()
                .filter(|c| c.company_id.as_deref() == Some(cid.as_str()) && c.id != id_str)
                .cloned()
                .collect()
        } else {
            Vec::new()
        };

        let emails = collect_email_addresses(&record, &company_contacts);
        let task_resp = self
            .list_tasks_page(
                subject,
                if kind == "contact" {
                    Some(&id_str)
                } else {
                    None
                },
                if kind == "company" {
                    Some(&id_str)
                } else {
                    None
                },
                Some("pending"),
                Some(5),
                None,
            )
            .await?;
        let recent_tasks: Vec<CrmTaskDto> = task_resp.tasks.into_iter().take(5).collect();
        let pending_task_count = task_resp.pending_count;

        let mail_resp = self
            .list_mail_by_addresses(
                workspace_id,
                subject,
                kind,
                id,
                &record.name,
                &collect_email_addresses(
                    &record,
                    if kind == "company" {
                        &company_contacts
                    } else {
                        &[]
                    },
                ),
                None,
                None,
                None,
                15,
            )
            .await?;
        let mail_count = mail_resp.total_count;
        let recent_communications: Vec<CrmCommunicationItemDto> = mail_resp
            .threads
            .into_iter()
            .take(10)
            .map(|item| CrmCommunicationItemDto {
                id: item.thread.id.clone(),
                channel: "email".to_string(),
                account_id: Some(item.account_id),
                subject_or_title: if item.thread.subject.trim().is_empty() {
                    "(无主题)".to_string()
                } else {
                    item.thread.subject
                },
                snippet: if item.thread.snippet.is_empty() {
                    None
                } else {
                    Some(item.thread.snippet)
                },
                direction: None,
                occurred_at: DateTime::from_timestamp(item.thread.timestamp.unwrap_or(0) as i64, 0)
                    .unwrap_or_else(Utc::now)
                    .to_rfc3339(),
                target_type: "mail_thread".to_string(),
                target_id: item.thread.id,
            })
            .collect();

        let file_resp = self
            .list_files(subject, kind, &id_str, None, None, None, &emails)
            .await?;

        Ok(CrmContactDetailResponse {
            record,
            company_contacts,
            recent_tasks,
            recent_communications,
            mail_count,
            file_count: file_resp.total_count,
            pending_task_count,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn list_contact_mail(
        &self,
        subject: &str,
        kind: &str,
        raw_id: &str,
        account_id_filter: Option<&str>,
        search: Option<&str>,
        cursor: Option<&str>,
        limit: i64,
    ) -> Result<CrmMailListResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let id = resolve_record_uuid(&self.pool, workspace_id, subject, kind, raw_id).await?;
        let snap = self
            .read_scoped_snapshot(subject, Some(kind), Some(id), kind == "company")
            .await?;
        let id_str = id.to_string();
        let record = if kind == "company" {
            snap.companies.iter().find(|r| r.id == id_str).cloned()
        } else {
            snap.contacts.iter().find(|r| r.id == id_str).cloned()
        }
        .ok_or(CrmError::NotFound)?;

        let company_contacts: Vec<CrmRecordDto> = if kind == "company" {
            snap.contacts
                .into_iter()
                .filter(|c| c.company_id.as_deref() == Some(id_str.as_str()))
                .collect()
        } else {
            Vec::new()
        };
        let emails = collect_email_addresses(&record, &company_contacts);
        self.list_mail_by_addresses(
            workspace_id,
            subject,
            kind,
            id,
            &record.name,
            &emails,
            account_id_filter,
            search,
            cursor,
            limit,
        )
        .await
    }

    pub async fn list_address_mail(
        &self,
        subject: &str,
        thread_id: Uuid,
        email: &str,
        cursor: Option<&str>,
        limit: i64,
    ) -> Result<CrmMailListResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        self.list_mail_by_addresses(
            workspace_id,
            subject,
            "participant",
            thread_id,
            "",
            &[email.to_lowercase()],
            None,
            None,
            cursor,
            limit,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn list_mail_by_addresses(
        &self,
        workspace_id: Uuid,
        subject: &str,
        kind: &str,
        record_id: Uuid,
        record_name: &str,
        emails: &[String],
        account_id_filter: Option<&str>,
        search: Option<&str>,
        cursor: Option<&str>,
        limit: i64,
    ) -> Result<CrmMailListResponse, CrmError> {
        if emails.is_empty() {
            return Ok(CrmMailListResponse {
                threads: Vec::new(),
                total_count: 0,
                next_cursor: None,
            });
        }

        let search_pat = search
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{}%", s.to_lowercase()));
        let (cursor_ts, cursor_id) = match cursor.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => {
                let invalid = || CrmError::InvalidInput("invalid_cursor".into());
                let (ts, id) = raw
                    .split_once('|')
                    .map_or((raw, None), |(ts, id)| (ts, Some(id)));
                let ts = DateTime::parse_from_rfc3339(ts).map_err(|_| invalid())?;
                let id = id.map(Uuid::parse_str).transpose().map_err(|_| invalid())?;
                (Some(ts.with_timezone(&Utc)), id)
            }
            None => (None, None),
        };

        let mut tx = self.pool.begin().await?;
        sqlx::query("SET LOCAL statement_timeout = '5000ms'")
            .execute(&mut *tx)
            .await?;

        let rows = sqlx::query(
            "SELECT * FROM facai.crm_logical_mail_page($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        )
        .bind(workspace_id)
        .bind(subject)
        .bind(kind)
        .bind(record_id)
        .bind(emails)
        .bind(account_id_filter.filter(|s| !s.trim().is_empty()))
        .bind(search_pat.as_deref())
        .bind(cursor_ts)
        .bind(cursor_id)
        .bind(limit.clamp(1, 50) + 1)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;

        let total_count = rows
            .first()
            .map_or(0, |row| row.get::<i64, _>("total_count"));
        let has_more = rows.len() as i64 > limit.clamp(1, 50);
        let take_len = rows.len().min(limit.clamp(1, 50) as usize);
        let mut next_cursor = None;
        let threads: Vec<CrmMailThreadItem> = rows
            .into_iter()
            .filter(|row| row.get::<Option<Uuid>, _>("id").is_some())
            .take(take_len)
            .map(|r| {
                let row_id: Uuid = r.get("id");
                let last_at: Option<DateTime<Utc>> = r.get("last_activity_at");
                if has_more {
                    next_cursor = last_at.map(|d| format!("{}|{}", d.to_rfc3339(), row_id));
                }
                let acct_ext: String = r.get("account_ext_id");
                let conversation_id: Option<Uuid> = r.get("conversation_id");
                let providers: i32 = r.get("provider_thread_count");
                let msg_count: i32 = r.get("message_count");
                CrmMailThreadItem {
                    account_id: acct_ext,
                    thread: MailThread {
                        id: row_id.to_string(),
                        subject: r.get::<Option<String>, _>("subject").unwrap_or_default(),
                        unread: r.get("unread"),
                        starred: r.get("starred"),
                        snippet: r.get::<Option<String>, _>("snippet").unwrap_or_default(),
                        participants: vec![MailContact {
                            name: record_name.to_owned(),
                            email: emails.first().cloned().unwrap_or_default(),
                        }],
                        representative_from: None,
                        representative_to: None,
                        has_attachments: r.get("has_attachments"),
                        timestamp: last_at.map(|d| d.timestamp().max(0) as u64),
                        count: Some(msg_count.max(0) as u64),
                        tracking: None,
                        tracking_opened_at: None,
                        tracking_message_id: None,
                        original_thread_ids: None,
                        conversation_id: conversation_id.map(|id| id.to_string()),
                        is_merged: Some(providers > 1),
                        provider_thread_count: Some(providers as u32),
                        custom_subject: r.get("custom_subject"),
                    },
                }
            })
            .collect();

        Ok(CrmMailListResponse {
            threads,
            total_count,
            next_cursor: if has_more { next_cursor } else { None },
        })
    }

    pub async fn list_tasks(
        &self,
        subject: &str,
        contact_id: Option<&str>,
        company_id: Option<&str>,
        status: Option<&str>,
    ) -> Result<CrmTaskListResponse, CrmError> {
        self.list_tasks_page(subject, contact_id, company_id, status, None, None)
            .await
    }

    pub async fn list_tasks_page(
        &self,
        subject: &str,
        contact_id: Option<&str>,
        company_id: Option<&str>,
        status: Option<&str>,
        max_items: Option<i64>,
        cursor: Option<&str>,
    ) -> Result<CrmTaskListResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let cid = match contact_id {
            Some(raw) if !raw.trim().is_empty() => {
                Some(resolve_record_uuid(&self.pool, workspace_id, subject, "contact", raw).await?)
            }
            _ => None,
        };
        let comp_id = match company_id {
            Some(raw) if !raw.trim().is_empty() => {
                Some(resolve_record_uuid(&self.pool, workspace_id, subject, "company", raw).await?)
            }
            _ => None,
        };

        let task_store = TaskStore::new(self.pool.clone());
        let mut filter = TaskListFilter {
            customer_ref: cid.map(|id| id.to_string()),
            crm_company_ref: comp_id.map(|id| id.to_string()),
            exclude_cancelled: true,
            completed: match status {
                Some("pending") => Some(false),
                Some("completed") => Some(true),
                _ => None,
            },
            limit: max_items.unwrap_or(100),
            cursor: cursor.map(str::to_owned),
            ..Default::default()
        };
        let (total_count, pending_count) = task_store
            .crm_counts(subject, &filter)
            .await
            .map_err(map_task_err)?;
        let mut tasks = Vec::new();
        let next_cursor = loop {
            let page = task_store
                .list_tasks(subject, &filter)
                .await
                .map_err(map_task_err)?;
            tasks.extend(page.items.iter().map(task_record_to_crm_dto));
            if max_items.is_some() {
                break page.next_cursor;
            }
            if !page.has_more || page.next_cursor.is_none() {
                break None;
            }
            filter.cursor = page.next_cursor;
        };
        Ok(CrmTaskListResponse {
            tasks,
            total_count,
            pending_count,
            next_cursor,
        })
    }

    pub async fn create_task(
        &self,
        subject: &str,
        req: &CrmTaskCreateRequest,
    ) -> Result<CrmTaskDto, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let title = req.title.trim();
        if title.is_empty() {
            return Err(CrmError::InvalidInput("task_title_empty".to_string()));
        }
        let contact_id = match req.contact_id.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                Some(resolve_record_uuid(&self.pool, workspace_id, subject, "contact", raw).await?)
            }
            _ => None,
        };
        let company_id = match req.company_id.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                Some(resolve_record_uuid(&self.pool, workspace_id, subject, "company", raw).await?)
            }
            _ => None,
        };
        if contact_id.is_none() && company_id.is_none() {
            return Err(CrmError::InvalidInput("task_owner_required".to_string()));
        }
        let due_at = req
            .due_at
            .as_deref()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.with_timezone(&Utc));

        let mut links = Vec::new();
        if let Some(cid) = contact_id {
            links.push(CreateTaskLinkInput {
                entity_type: TaskLinkEntityType::Contact,
                entity_ref: cid.to_string(),
                source_account_ref: Some("contact".to_string()),
                label: None,
                subtitle: None,
            });
        }
        if let Some(comp_id) = company_id {
            links.push(CreateTaskLinkInput {
                entity_type: TaskLinkEntityType::Customer,
                entity_ref: comp_id.to_string(),
                source_account_ref: Some("company".to_string()),
                label: None,
                subtitle: None,
            });
        }
        if let (Some(tt), Some(tid)) = (
            clean_opt(req.target_type.as_deref()),
            clean_opt(req.target_id.as_deref()),
        ) {
            let extra_type = match tt {
                "mail_thread" => Some(TaskLinkEntityType::MailThread),
                "chat_conversation" => Some(TaskLinkEntityType::ChatConversation),
                _ => None,
            };
            if let Some(et) = extra_type {
                links.push(CreateTaskLinkInput {
                    entity_type: et,
                    entity_ref: tid.to_string(),
                    source_account_ref: None,
                    label: None,
                    subtitle: None,
                });
            }
        }

        let task_store = TaskStore::new(self.pool.clone());
        let created = task_store
            .create_task(
                subject,
                &CreateTaskRequest {
                    title: title.to_string(),
                    description: clean_opt(req.description.as_deref()).map(ToOwned::to_owned),
                    status: Some(TaskStatus::NotStarted),
                    priority: Some(TaskPriority::Normal),
                    action_type: Some(TaskActionType::Internal),
                    origin_type: Some(TaskOriginType::Customer),
                    assignee: clean_opt(req.assignee.as_deref()).map(ToOwned::to_owned),
                    customer_label: None,
                    order_ref: None,
                    due_at,
                    due_has_time: Some(due_at.is_some()),
                    links,
                    reminder: None,
                    idempotency_key: None,
                },
            )
            .await
            .map_err(map_task_err)?;
        Ok(task_record_to_crm_dto(&created))
    }

    pub async fn patch_task(
        &self,
        subject: &str,
        id: Uuid,
        req: &CrmTaskPatchRequest,
    ) -> Result<CrmTaskDto, CrmError> {
        let task_store = TaskStore::new(self.pool.clone());
        let current = task_store
            .get_task(subject, id)
            .await
            .map_err(map_task_err)?;
        let status = req.completed.map(|done| {
            if done {
                TaskStatus::Completed
            } else {
                TaskStatus::NotStarted
            }
        });
        let due_at = req.due_at.as_ref().map(|opt| {
            opt.as_deref()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|d| d.with_timezone(&Utc))
        });

        let updated = task_store
            .update_task(
                subject,
                id,
                &UpdateTaskRequest {
                    expected_version: current.version,
                    title: req.title.clone(),
                    description: req
                        .description
                        .as_ref()
                        .map(|opt| clean_opt(opt.as_deref()).map(ToOwned::to_owned)),
                    status,
                    priority: None,
                    action_type: None,
                    assignee: req
                        .assignee
                        .as_ref()
                        .map(|opt| clean_opt(opt.as_deref()).map(ToOwned::to_owned)),
                    customer_label: None,
                    order_ref: None,
                    due_at,
                    due_has_time: due_at.as_ref().map(|d| d.is_some()),
                    reminder: None,
                },
            )
            .await
            .map_err(map_task_err)?;
        Ok(task_record_to_crm_dto(&updated))
    }

    pub async fn delete_task(&self, subject: &str, id: Uuid) -> Result<(), CrmError> {
        let task_store = TaskStore::new(self.pool.clone());
        let current = task_store
            .get_task(subject, id)
            .await
            .map_err(map_task_err)?;
        if !current.status.is_terminal() {
            task_store
                .update_status(
                    subject,
                    id,
                    &UpdateTaskStatusRequest {
                        expected_version: current.version,
                        status: TaskStatus::Cancelled,
                        reason: Some("从客户详情取消待办".to_string()),
                    },
                )
                .await
                .map_err(map_task_err)?;
        } else {
            for link in current.links {
                if matches!(
                    link.entity_type,
                    TaskLinkEntityType::Contact | TaskLinkEntityType::Customer
                ) {
                    let _ = task_store.remove_link(subject, id, link.id).await;
                }
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn list_files(
        &self,
        subject: &str,
        kind: &str,
        raw_id: &str,
        search: Option<&str>,
        channel: Option<&str>,
        file_type: Option<&str>,
        precomputed_emails: &[String],
    ) -> Result<CrmFileListResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let id = resolve_record_uuid(&self.pool, workspace_id, subject, kind, raw_id).await?;
        let id_str = id.to_string();

        let emails: Vec<String> = if precomputed_emails.is_empty() {
            let snap = self
                .read_scoped_snapshot(subject, Some(kind), Some(id), kind == "company")
                .await?;
            let record = if kind == "company" {
                snap.companies.iter().find(|r| r.id == id_str).cloned()
            } else {
                snap.contacts.iter().find(|r| r.id == id_str).cloned()
            };
            if let Some(rec) = record {
                let comp_contacts: Vec<CrmRecordDto> = if kind == "company" {
                    snap.contacts
                        .into_iter()
                        .filter(|c| c.company_id.as_deref() == Some(id_str.as_str()))
                        .collect()
                } else {
                    Vec::new()
                };
                collect_email_addresses(&rec, &comp_contacts)
            } else {
                Vec::new()
            }
        } else {
            precomputed_emails.to_vec()
        };

        let mut files: Vec<CrmFileDto> = Vec::new();
        let manual_rows = sqlx::query(
            "SELECT id, contact_id, company_id, source_channel, source_ref, filename, mime_type, byte_size, created_at \
             FROM facai.crm_files \
             WHERE workspace_id = $1 AND account_subject = $2 \
               AND (($3 = 'contact' AND contact_id = $4) OR ($3 = 'company' AND company_id = $4)) \
             ORDER BY created_at DESC",
        )
        .bind(workspace_id)
        .bind(subject)
        .bind(kind)
        .bind(id)
        .fetch_all(&self.pool)
        .await?;

        for row in manual_rows {
            let fid: Uuid = row.get("id");
            let mime: String = row.get("mime_type");
            let filename: String = row.get("filename");
            files.push(CrmFileDto {
                id: fid.to_string(),
                contact_id: row
                    .get::<Option<Uuid>, _>("contact_id")
                    .map(|u| u.to_string()),
                company_id: row
                    .get::<Option<Uuid>, _>("company_id")
                    .map(|u| u.to_string()),
                source_channel: row.get("source_channel"),
                source_ref: row.get("source_ref"),
                filename,
                preview_supported: is_preview_supported(&mime),
                mime_type: mime,
                byte_size: row.get("byte_size"),
                download_url: format!("/api/account/crm/files/{}/content", fid),
                message_id: None,
                thread_id: None,
                account_id: None,
                created_at: row.get::<DateTime<Utc>, _>("created_at").to_rfc3339(),
            });
        }

        if !emails.is_empty() {
            let mut file_tx = self.pool.begin().await?;
            sqlx::query("SET LOCAL statement_timeout = '5000ms'")
                .execute(&mut *file_tx)
                .await?;
            let mail_att_rows =
                sqlx::query("SELECT * FROM facai.crm_related_mail_attachments($1,$2,$3,$4,$5,$6)")
                    .bind(workspace_id)
                    .bind(subject)
                    .bind(kind)
                    .bind(id)
                    .bind(&emails)
                    .bind(kind == "contact" && !precomputed_emails.is_empty())
                    .fetch_all(&mut *file_tx)
                    .await?;
            file_tx.commit().await?;

            for row in mail_att_rows {
                let att_id: String = row.get("att_id");
                let msg_id: String = row.get("msg_id");
                let thread_id: String = row.get("thread_id");
                let account_id: String = row.get("account_id");
                let mime: String = row.get("mime_type");
                let filename: String = row.get("filename");
                let dt: DateTime<Utc> = row.get("message_at");
                let download_url = format!(
                    "/api/mail/attachment?account={}&thread={}&message={}&attachment={}&filename={}",
                    encode_query_param(&account_id),
                    encode_query_param(&thread_id),
                    encode_query_param(&msg_id),
                    encode_query_param(&att_id),
                    encode_query_param(&filename)
                );
                files.push(CrmFileDto {
                    id: format!("mail:{}:{}", msg_id, att_id),
                    contact_id: if kind == "contact" {
                        Some(id_str.clone())
                    } else {
                        None
                    },
                    company_id: if kind == "company" {
                        Some(id_str.clone())
                    } else {
                        None
                    },
                    source_channel: "email".to_string(),
                    source_ref: Some(thread_id.clone()),
                    filename,
                    preview_supported: is_preview_supported(&mime),
                    mime_type: mime,
                    byte_size: row.get::<Option<i64>, _>("byte_size").unwrap_or(0),
                    download_url,
                    message_id: Some(msg_id),
                    thread_id: Some(thread_id),
                    account_id: Some(account_id),
                    created_at: dt.to_rfc3339(),
                });
            }
        }

        files.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        let query_lower = search
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());
        let channel_filter = channel
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty() && s != "all");
        let type_filter = file_type
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty() && s != "all");

        let filtered: Vec<CrmFileDto> = files
            .into_iter()
            .filter(|f| {
                if let Some(ref q) = query_lower
                    && !f.filename.to_lowercase().contains(q)
                {
                    return false;
                }
                if let Some(ref ch) = channel_filter
                    && f.source_channel.to_lowercase() != *ch
                {
                    return false;
                }
                if let Some(ref ft) = type_filter {
                    let mime = f.mime_type.to_lowercase();
                    let name = f.filename.to_lowercase();
                    let matches = match ft.as_str() {
                        "image" => {
                            mime.starts_with("image/")
                                || name.ends_with(".ai")
                                || name.ends_with(".eps")
                        }
                        "pdf" => mime == "application/pdf" || name.ends_with(".pdf"),
                        "archive" => mime.contains("zip") || name.ends_with(".zip"),
                        "doc" => {
                            !mime.starts_with("image/")
                                && mime != "application/pdf"
                                && !mime.contains("zip")
                        }
                        _ => true,
                    };
                    if !matches {
                        return false;
                    }
                }
                true
            })
            .collect();
        let total_count = filtered.len() as i64;
        Ok(CrmFileListResponse {
            files: filtered,
            total_count,
        })
    }

    pub async fn upload_file(
        &self,
        subject: &str,
        req: &CrmFileUploadRequest,
    ) -> Result<CrmFileDto, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let filename = req.filename.trim();
        if filename.is_empty() || filename.len() > 255 {
            return Err(CrmError::InvalidInput("invalid_filename".to_string()));
        }
        let bytes = BASE64
            .decode(req.content_base64.trim())
            .map_err(|_| CrmError::InvalidInput("invalid_base64".to_string()))?;
        if bytes.is_empty() || bytes.len() > MAX_CRM_FILE_BYTES {
            return Err(CrmError::InvalidInput(
                "file_size_out_of_bounds".to_string(),
            ));
        }
        let contact_id = match req.contact_id.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                Some(resolve_record_uuid(&self.pool, workspace_id, subject, "contact", raw).await?)
            }
            _ => None,
        };
        let company_id = match req.company_id.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                Some(resolve_record_uuid(&self.pool, workspace_id, subject, "company", raw).await?)
            }
            _ => None,
        };
        if contact_id.is_none() && company_id.is_none() {
            return Err(CrmError::InvalidInput("file_owner_required".to_string()));
        }
        let mime = sanitize_mime(&req.mime_type, filename);
        let sha256 = hex::encode(Sha256::digest(&bytes));
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query(
            "INSERT INTO facai.crm_files \
             (workspace_id, account_subject, contact_id, company_id, source_channel, filename, mime_type, byte_size, sha256) \
             VALUES ($1, $2, $3, $4, 'manual', $5, $6, $7, $8) \
             RETURNING id, created_at",
        )
        .bind(workspace_id)
        .bind(subject)
        .bind(contact_id)
        .bind(company_id)
        .bind(filename)
        .bind(&mime)
        .bind(bytes.len() as i64)
        .bind(&sha256)
        .fetch_one(&mut *tx)
        .await?;
        let file_id: Uuid = row.get("id");
        let created_at: DateTime<Utc> = row.get("created_at");
        sqlx::query(
            "INSERT INTO facai.crm_file_blobs (workspace_id, file_id, data) VALUES ($1, $2, $3)",
        )
        .bind(workspace_id)
        .bind(file_id)
        .bind(&bytes)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(CrmFileDto {
            id: file_id.to_string(),
            contact_id: contact_id.map(|u| u.to_string()),
            company_id: company_id.map(|u| u.to_string()),
            source_channel: "manual".to_string(),
            source_ref: None,
            filename: filename.to_string(),
            preview_supported: is_preview_supported(&mime),
            mime_type: mime,
            byte_size: bytes.len() as i64,
            download_url: format!("/api/account/crm/files/{}/content", file_id),
            message_id: None,
            thread_id: None,
            account_id: None,
            created_at: created_at.to_rfc3339(),
        })
    }

    pub async fn read_file_blob(
        &self,
        subject: &str,
        file_id: Uuid,
    ) -> Result<(String, String, Vec<u8>), CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let row = sqlx::query(
            "SELECT f.filename, f.mime_type, b.data \
             FROM facai.crm_files f \
             JOIN facai.crm_file_blobs b ON b.workspace_id = f.workspace_id AND b.file_id = f.id \
             WHERE f.workspace_id = $1 AND f.account_subject = $2 AND f.id = $3",
        )
        .bind(workspace_id)
        .bind(subject)
        .bind(file_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(CrmError::NotFound)?;
        Ok((row.get("filename"), row.get("mime_type"), row.get("data")))
    }

    pub async fn delete_file(&self, subject: &str, file_id: Uuid) -> Result<(), CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let res = sqlx::query(
            "DELETE FROM facai.crm_files WHERE workspace_id = $1 AND account_subject = $2 AND id = $3",
        )
        .bind(workspace_id)
        .bind(subject)
        .bind(file_id)
        .execute(&self.pool)
        .await?;
        if res.rows_affected() == 0 {
            return Err(CrmError::NotFound);
        }
        Ok(())
    }

    pub async fn import_snapshot(
        &self,
        subject: &str,
        req: &CrmImportSnapshotRequest,
    ) -> Result<CrmImportSnapshotResponse, CrmError> {
        let workspace_id = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        sources::lock_catalog(&mut tx, workspace_id).await?;
        let mut source_map: HashMap<String, Uuid> = HashMap::new();
        let mut level_map: HashMap<String, Uuid> = HashMap::new();
        let mut company_map: HashMap<String, Uuid> = HashMap::new();

        for s in sqlx::query(
            "SELECT id, lower(btrim(name)) AS lname FROM facai.crm_sources WHERE workspace_id = $1 AND archived_at IS NULL AND account_subject IN ('', $2)",
        )
        .bind(workspace_id).bind(subject)
        .fetch_all(&mut *tx)
        .await?
        {
            let id: Uuid = s.get("id");
            let lname: String = s.get("lname");
            source_map.insert(id.to_string(), id);
            source_map.insert(lname, id);
        }
        for l in sqlx::query(
            "SELECT id, lower(btrim(name)) AS lname FROM facai.crm_levels WHERE workspace_id = $1 AND archived_at IS NULL",
        )
        .bind(workspace_id)
        .fetch_all(&mut *tx)
        .await?
        {
            let id: Uuid = l.get("id");
            let lname: String = l.get("lname");
            level_map.insert(id.to_string(), id);
            level_map.insert(lname, id);
        }

        let mut imported_sources = 0i64;
        for src in &req.sources {
            let name = src.name.trim();
            if name.is_empty() {
                continue;
            }
            let key = name.to_lowercase();
            if let Some(&existing) = source_map.get(&key) {
                source_map.insert(src.id.clone(), existing);
                continue;
            }
            let code = format!("imp_{}", &Uuid::new_v4().simple().to_string()[..12]);
            let row = sqlx::query(
                "INSERT INTO facai.crm_sources (workspace_id, account_subject, code, name, is_preset, sort_order) \
                 VALUES ($1, $2, $3, $4, false, 200) \
                 ON CONFLICT DO NOTHING RETURNING id",
            )
            .bind(workspace_id)
            .bind(subject)
            .bind(&code)
            .bind(name)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(r) = row {
                let id: Uuid = r.get("id");
                source_map.insert(src.id.clone(), id);
                source_map.insert(key, id);
                imported_sources += 1;
            }
        }

        let mut imported_levels = 0i64;
        for lvl in &req.levels {
            let name = lvl.name.trim();
            if name.is_empty() {
                continue;
            }
            let key = name.to_lowercase();
            if let Some(&existing) = level_map.get(&key) {
                level_map.insert(lvl.id.clone(), existing);
                continue;
            }
            let code = format!("imp_{}", &Uuid::new_v4().simple().to_string()[..12]);
            let row = sqlx::query(
                "INSERT INTO facai.crm_levels (workspace_id, account_subject, code, name, is_preset, sort_order) \
                 VALUES ($1, $2, $3, $4, false, 200) \
                 ON CONFLICT DO NOTHING RETURNING id",
            )
            .bind(workspace_id)
            .bind(subject)
            .bind(&code)
            .bind(name)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(r) = row {
                let id: Uuid = r.get("id");
                level_map.insert(lvl.id.clone(), id);
                level_map.insert(key, id);
                imported_levels += 1;
            }
        }

        let mut imported_companies = 0i64;
        for comp in &req.companies {
            let name = comp.name.trim();
            if name.is_empty() {
                continue;
            }
            let source_id = comp
                .source_id
                .as_ref()
                .and_then(|s| source_map.get(s).copied());
            let level_id = comp
                .level_id
                .as_ref()
                .and_then(|l| level_map.get(l).copied());
            let row = sqlx::query(
                "INSERT INTO facai.customers \
                 (workspace_id, account_subject, external_ref, source_id, name, kind, status, level_id, primary_contact, owner_name, note) \
                 VALUES ($1, $2, $3, $4, $5, 'company', $6, $7, $8, $9, $10) \
                 ON CONFLICT (workspace_id, account_subject, external_ref) WHERE external_ref IS NOT NULL \
                 DO NOTHING RETURNING id",
            )
            .bind(workspace_id)
            .bind(subject)
            .bind(&comp.id)
            .bind(source_id)
            .bind(name)
            .bind(comp.status.as_deref().unwrap_or("潜在客户"))
            .bind(level_id)
            .bind(clean_opt(comp.contact.as_deref()))
            .bind(clean_opt(comp.owner.as_deref()))
            .bind(clean_opt(comp.note.as_deref()))
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(r) = row {
                company_map.insert(comp.id.clone(), r.get("id"));
                imported_companies += 1;
            } else if let Some(existing) = sqlx::query(
                "SELECT id FROM facai.customers WHERE workspace_id = $1 AND account_subject = $2 AND external_ref = $3",
            )
            .bind(workspace_id)
            .bind(subject)
            .bind(&comp.id)
            .fetch_optional(&mut *tx)
            .await?
            {
                company_map.insert(comp.id.clone(), existing.get("id"));
            }
        }

        let mut imported_contacts = 0i64;
        for contact in &req.contacts {
            let name = contact.name.trim();
            if name.is_empty() {
                continue;
            }
            let source_id = contact
                .source_id
                .as_ref()
                .and_then(|s| source_map.get(s).copied());
            let level_id = contact
                .level_id
                .as_ref()
                .and_then(|l| level_map.get(l).copied());
            let company_id = contact
                .company_id
                .as_ref()
                .and_then(|c| company_map.get(c).copied());
            let row = sqlx::query(
                "INSERT INTO facai.contacts \
                 (workspace_id, account_subject, external_ref, customer_id, source_id, name, status, level_id, primary_contact, owner_name, note) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
                 ON CONFLICT (workspace_id, account_subject, external_ref) WHERE external_ref IS NOT NULL \
                 DO NOTHING RETURNING id",
            )
            .bind(workspace_id)
            .bind(subject)
            .bind(&contact.id)
            .bind(company_id)
            .bind(source_id)
            .bind(name)
            .bind(contact.status.as_deref().unwrap_or("潜在客户"))
            .bind(level_id)
            .bind(clean_opt(contact.contact.as_deref()))
            .bind(clean_opt(contact.owner.as_deref()))
            .bind(clean_opt(contact.note.as_deref()))
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(r) = row {
                let cid: Uuid = r.get("id");
                if let Some(val) = clean_opt(contact.contact.as_deref()) {
                    let mut ident = infer_identity_from_contact(val);
                    ident.link_source = Some("import".to_string());
                    insert_identity_tx(&mut tx, workspace_id, cid, &ident).await?;
                }
                imported_contacts += 1;
            }
        }

        tx.commit().await?;
        Ok(CrmImportSnapshotResponse {
            imported_sources,
            imported_levels,
            imported_companies,
            imported_contacts,
        })
    }
}

async fn resolve_record_uuid(
    pool: &PgPool,
    workspace_id: Uuid,
    subject: &str,
    kind: &str,
    raw_id: &str,
) -> Result<Uuid, CrmError> {
    let (table, kind_predicate) = match kind {
        "company" => ("facai.customers", "AND kind = 'company'"),
        "contact" => ("facai.contacts", ""),
        _ => return Err(CrmError::InvalidInput("invalid_record_type".to_string())),
    };
    // UUIDs are identifiers, not authorization. Identity writes operate on
    // workspace/contact keys, so resolve both UUID and legacy external ref
    // against the caller's account before using either in downstream queries.
    let row = if let Ok(uuid) = Uuid::parse_str(raw_id) {
        let sql = format!(
            "SELECT id FROM {table} WHERE workspace_id = $1 AND account_subject = $2
                {kind_predicate} AND id = $3 LIMIT 1"
        );
        sqlx::query(&sql)
            .bind(workspace_id)
            .bind(subject)
            .bind(uuid)
            .fetch_optional(pool)
            .await?
    } else {
        let sql = format!(
            "SELECT id FROM {table} WHERE workspace_id = $1 AND account_subject = $2
                {kind_predicate} AND external_ref = $3 LIMIT 1"
        );
        sqlx::query(&sql)
            .bind(workspace_id)
            .bind(subject)
            .bind(raw_id)
            .fetch_optional(pool)
            .await?
    }
    .ok_or(CrmError::NotFound)?;
    Ok(row.get("id"))
}

async fn insert_identity_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    workspace_id: Uuid,
    contact_id: Uuid,
    input: &CrmIdentityInput,
) -> Result<CrmChannelIdentityDto, CrmError> {
    let channel = input.channel.trim().to_lowercase();
    if channel.is_empty() {
        return Err(CrmError::InvalidInput("identity_channel_empty".to_string()));
    }
    let external_value = scoped_identity_value(
        &channel,
        &input.external_value,
        input.identity_scope.as_deref().unwrap_or_default(),
    );
    if external_value.is_empty() {
        return Err(CrmError::InvalidInput("identity_value_empty".to_string()));
    }
    let scope = input
        .identity_scope
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_string();
    let integration_account_id = input
        .integration_account_id
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_string();
    let is_primary = input.is_primary.unwrap_or(false);
    if is_primary {
        sqlx::query(
            "UPDATE facai.contact_identities SET is_primary = false, updated_at = now() \
             WHERE workspace_id = $1 AND contact_id = $2",
        )
        .bind(workspace_id)
        .bind(contact_id)
        .execute(&mut **tx)
        .await?;
    }
    let row = sqlx::query(
        "INSERT INTO facai.contact_identities \
         (workspace_id, contact_id, channel, identity_scope, integration_account_id, external_value, display_name, is_primary, link_source) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
         ON CONFLICT (workspace_id, contact_id, channel, identity_scope, external_value) \
         DO UPDATE SET \
           integration_account_id = EXCLUDED.integration_account_id, \
           display_name = COALESCE(EXCLUDED.display_name, facai.contact_identities.display_name), \
           is_primary = EXCLUDED.is_primary OR facai.contact_identities.is_primary, \
           updated_at = now() \
         RETURNING id, contact_id, channel, identity_scope, integration_account_id, external_value, \
                   display_name, is_primary, link_source, created_at, updated_at",
    )
    .bind(workspace_id)
    .bind(contact_id)
    .bind(&channel)
    .bind(&scope)
    .bind(&integration_account_id)
    .bind(&external_value)
    .bind(clean_opt(input.display_name.as_deref()))
    .bind(is_primary)
    .bind(input.link_source.as_deref().unwrap_or("manual"))
    .fetch_one(&mut **tx)
    .await?;
    if is_primary {
        sqlx::query(
            "UPDATE facai.contacts SET primary_contact = $3, updated_at = now() \
             WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(contact_id)
        .bind(&external_value)
        .execute(&mut **tx)
        .await?;
    }
    Ok(row_to_identity(&row))
}

fn row_to_identity(row: &sqlx::postgres::PgRow) -> CrmChannelIdentityDto {
    CrmChannelIdentityDto {
        id: row.get::<Uuid, _>("id").to_string(),
        contact_id: row.get::<Uuid, _>("contact_id").to_string(),
        channel: row.get("channel"),
        identity_scope: row.get("identity_scope"),
        integration_account_id: row.get("integration_account_id"),
        external_value: row.get("external_value"),
        display_name: row.get("display_name"),
        is_primary: row.get("is_primary"),
        link_source: row.get("link_source"),
        created_at: row.get::<DateTime<Utc>, _>("created_at").to_rfc3339(),
        updated_at: row.get::<DateTime<Utc>, _>("updated_at").to_rfc3339(),
    }
}

fn map_task_err(err: TaskStoreError) -> CrmError {
    match err {
        TaskStoreError::NotFound => CrmError::NotFound,
        TaskStoreError::Conflict(m) => CrmError::Conflict(m),
        TaskStoreError::Validation(m) => CrmError::InvalidInput(m),
        TaskStoreError::Db(e) => CrmError::Db(e),
    }
}

fn task_record_to_crm_dto(task: &TaskRecord) -> CrmTaskDto {
    let contact_id = task
        .links
        .iter()
        .find(|l| l.entity_type == TaskLinkEntityType::Contact)
        .map(|l| l.entity_ref.clone());
    let company_id = task
        .links
        .iter()
        .find(|l| l.entity_type == TaskLinkEntityType::Customer)
        .map(|l| l.entity_ref.clone());
    let extra_link = task.links.iter().find(|l| {
        matches!(
            l.entity_type,
            TaskLinkEntityType::MailThread | TaskLinkEntityType::ChatConversation
        )
    });
    CrmTaskDto {
        id: task.id.to_string(),
        contact_id,
        company_id,
        title: task.title.clone(),
        description: task.description.clone(),
        assignee: task.assignee.clone(),
        due_at: task.due_at.map(|d| d.to_rfc3339()),
        completed_at: task.completed_at.map(|d| d.to_rfc3339()),
        target_type: extra_link.map(|l| l.entity_type.as_str().to_string()),
        target_id: extra_link.map(|l| l.entity_ref.clone()),
        created_at: task.created_at.to_rfc3339(),
        updated_at: task.updated_at.to_rfc3339(),
    }
}

fn clean_opt(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

fn parse_optional_uuid(raw: Option<&str>) -> Result<Option<Uuid>, CrmError> {
    match clean_opt(raw) {
        None | Some("none") => Ok(None),
        Some(v) => Uuid::parse_str(v)
            .map(Some)
            .map_err(|_| CrmError::InvalidInput("invalid_uuid".to_string())),
    }
}

// Provider identifiers are opaque even when the channel also supports phone numbers.
fn scoped_identity_value(channel: &str, value: &str, scope: &str) -> String {
    if scope.trim().is_empty() {
        normalize_identity_value(channel, value)
    } else {
        value.trim().to_owned()
    }
}

pub fn normalize_identity_value(channel: &str, value: &str) -> String {
    let trimmed = value.trim();
    match channel.trim().to_lowercase().as_str() {
        "email" => trimmed.to_lowercase(),
        "whatsapp" => {
            let mut out = String::new();
            for (idx, ch) in trimmed.chars().enumerate() {
                if ch.is_ascii_digit() || (idx == 0 && ch == '+') {
                    out.push(ch);
                }
            }
            out
        }
        _ => trimmed.to_string(),
    }
}

fn infer_identity_from_contact(value: &str) -> CrmIdentityInput {
    let trimmed = value.trim();
    let channel = if trimmed.contains('@') && !trimmed.starts_with('@') {
        "email"
    } else if trimmed.starts_with('@') {
        "instagram"
    } else if trimmed.chars().any(|c| c.is_ascii_digit())
        && trimmed.chars().filter(|c| c.is_ascii_digit()).count() >= 7
    {
        "whatsapp"
    } else {
        "web"
    };
    CrmIdentityInput {
        channel: channel.to_string(),
        identity_scope: None,
        integration_account_id: None,
        external_value: trimmed.to_string(),
        display_name: None,
        is_primary: Some(true),
        link_source: Some("manual".to_string()),
    }
}

fn collect_email_addresses(
    record: &CrmRecordDto,
    company_contacts: &[CrmRecordDto],
) -> Vec<String> {
    let mut set = HashSet::new();
    for ident in &record.identities {
        if ident.channel == "email" {
            set.insert(ident.external_value.trim().to_lowercase());
        }
    }
    // A social peer ID can look like an email. Only explicit email identities
    // supply addresses for linked profiles. CRM also has a legacy free-text field.
    if record.is_channel_profile != Some(true)
        && let Some(ref c) = record.contact
        && c.contains('@')
        && !c.trim().starts_with('@')
    {
        set.insert(c.trim().to_lowercase());
    }
    for member in company_contacts {
        for ident in &member.identities {
            if ident.channel == "email" {
                set.insert(ident.external_value.trim().to_lowercase());
            }
        }
        if let Some(ref c) = member.contact
            && c.contains('@')
            && !c.trim().starts_with('@')
        {
            set.insert(c.trim().to_lowercase());
        }
    }
    set.into_iter().collect()
}

fn is_preview_supported(mime: &str) -> bool {
    let m = mime.to_lowercase();
    m == "application/pdf"
        || m == "image/jpeg"
        || m == "image/png"
        || m == "image/webp"
        || m == "image/gif"
        || m == "image/svg+xml"
}

fn encode_query_param(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", byte));
            }
        }
    }
    out
}

fn sanitize_mime(mime: &str, filename: &str) -> String {
    let trimmed = mime.trim().to_lowercase();
    if !trimmed.is_empty() && trimmed.contains('/') {
        return trimmed;
    }
    let lower = filename.to_lowercase();
    if lower.ends_with(".pdf") {
        "application/pdf".to_string()
    } else if lower.ends_with(".png") {
        "image/png".to_string()
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg".to_string()
    } else if lower.ends_with(".webp") {
        "image/webp".to_string()
    } else if lower.ends_with(".svg") {
        "image/svg+xml".to_string()
    } else if lower.ends_with(".zip") {
        "application/zip".to_string()
    } else {
        "application/octet-stream".to_string()
    }
}

#[cfg(test)]
mod identity_tests {
    use super::{CrmRecordDto, collect_email_addresses, scoped_identity_value};

    #[test]
    fn linked_profiles_only_use_explicit_email_identities() {
        let mut profile: CrmRecordDto = serde_json::from_value(serde_json::json!({
            "id": "test", "type": "contact", "status": "联系人", "name": "Test",
            "starred": false, "createdAt": "", "updatedAt": "",
            "contact": "social@example.test", "isChannelProfile": true
        }))
        .unwrap();
        assert!(collect_email_addresses(&profile, &[]).is_empty());
        profile.is_channel_profile = None;
        assert_eq!(
            collect_email_addresses(&profile, &[]),
            ["social@example.test"]
        );
    }

    #[test]
    fn scoped_lookup_preserves_provider_keys_and_normalizes_unscoped_values() {
        assert_eq!(
            scoped_identity_value("whatsapp", " User.A-12 ", "zernio:inbox"),
            "User.A-12"
        );
        assert_eq!(scoped_identity_value("whatsapp", "+1 (234)", ""), "+1234");
        assert_eq!(
            scoped_identity_value("email", " A@Example.test ", ""),
            "a@example.test"
        );
        assert_eq!(
            scoped_identity_value("email", " A@Example.test ", "external"),
            "A@Example.test"
        );
    }
}
