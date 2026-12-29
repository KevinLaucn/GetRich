use super::{CrmError, CrmStore};
use getrich_core::contracts::{CrmClassificationDto, CrmManualSource, CrmSaveSourcesRequest};
use sqlx::{PgConnection, Row};
use std::collections::{BTreeMap, HashSet};
use uuid::Uuid;

fn integration(code: &str) -> Option<&str> {
    match code {
        "site" => Some("web"),
        "email" => Some("gmail"),
        "etsy" | "amazon" | "instagram" | "whatsapp" | "facebook" | "wechat" => Some(code),
        _ => None,
    }
}

fn source_write_error(err: sqlx::Error) -> CrmError {
    if err
        .as_database_error()
        .is_some_and(|e| e.is_unique_violation())
    {
        CrmError::Conflict("classification_name_duplicate".into())
    } else {
        err.into()
    }
}

pub(super) async fn lock_catalog(conn: &mut PgConnection, workspace: Uuid) -> Result<(), CrmError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm_catalog'), hashtext($1))")
        .bind(workspace.to_string())
        .execute(conn)
        .await?;
    Ok(())
}

impl CrmStore {
    pub fn for_catalog(
        &self,
        manage_shared: bool,
        source_accounts: BTreeMap<String, Vec<String>>,
    ) -> Self {
        Self {
            pool: self.pool.clone(),
            manage_shared,
            source_accounts,
        }
    }

    pub(super) fn describe_source(&self, item: &mut CrmClassificationDto, shared: bool) {
        if let Some(key) = integration(&item.code) {
            let accounts = self
                .source_accounts
                .get(&item.code)
                .cloned()
                .unwrap_or_default();
            item.integration = Some(key.to_owned());
            item.inactive = Some(accounts.is_empty());
            item.accounts = Some(accounts);
            item.read_only = Some(true);
        } else if shared && !self.manage_shared {
            item.read_only = Some(true);
        }
    }

    pub(super) async fn check_source(
        &self,
        conn: &mut PgConnection,
        workspace: Uuid,
        subject: &str,
        id: Uuid,
    ) -> Result<(), CrmError> {
        let code: String = sqlx::query_scalar(
            "SELECT code FROM facai.crm_sources WHERE workspace_id=$1 AND id=$2
             AND account_subject IN ('',$3) AND archived_at IS NULL FOR SHARE",
        )
        .bind(workspace)
        .bind(id)
        .bind(subject)
        .fetch_optional(conn)
        .await?
        .ok_or_else(|| CrmError::InvalidInput("invalid_source_id".into()))?;
        if integration(&code).is_some() && self.source_accounts.get(&code).is_none_or(Vec::is_empty)
        {
            return Err(CrmError::Conflict("source_inactive".into()));
        }
        Ok(())
    }

    pub(super) async fn lock_editable(
        &self,
        conn: &mut PgConnection,
        workspace: Uuid,
        subject: &str,
        kind: &str,
        id: Uuid,
    ) -> Result<(), CrmError> {
        let table = if kind == "source" {
            "facai.crm_sources"
        } else {
            "facai.crm_levels"
        };
        let code: String = sqlx::query_scalar(&format!(
            "SELECT code FROM {table} WHERE workspace_id=$1 AND id=$2 AND archived_at IS NULL
             AND (account_subject=$3 OR (account_subject='' AND $4)) FOR UPDATE"
        ))
        .bind(workspace)
        .bind(id)
        .bind(subject)
        .bind(self.manage_shared)
        .fetch_optional(conn)
        .await?
        .ok_or(CrmError::NotFound)?;
        if kind == "source" && integration(&code).is_some() {
            return Err(CrmError::Conflict("source_read_only".into()));
        }
        Ok(())
    }

    // Compare the manual draft only. A provider connecting while the dialog is
    // open must never overwrite the user's edits or turn into a manual source.
    pub async fn save_sources(
        &self,
        subject: &str,
        req: &CrmSaveSourcesRequest,
    ) -> Result<(), CrmError> {
        let workspace = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        lock_catalog(&mut tx, workspace).await?;
        let rows = sqlx::query(
            "SELECT id,code,name,account_subject FROM facai.crm_sources
             WHERE workspace_id=$1 AND account_subject IN ('',$2) AND archived_at IS NULL
             ORDER BY (account_subject='' AND NOT $3) DESC, sort_order,name,id FOR UPDATE",
        )
        .bind(workspace)
        .bind(subject)
        .bind(self.manage_shared)
        .fetch_all(&mut *tx)
        .await?;
        let mut current = Vec::new();
        let mut readonly = 0;
        let mut ids = HashSet::new();
        for row in rows {
            if integration(row.get("code")).is_some() {
                continue;
            }
            let id = row.get::<Uuid, _>("id");
            if row.get::<&str, _>("account_subject").is_empty() && !self.manage_shared {
                readonly += 1;
            } else {
                ids.insert(id);
            }
            current.push(CrmManualSource {
                id: Some(id.to_string()),
                name: row.get("name"),
            });
        }
        if current != req.previous {
            return Err(CrmError::Conflict("sources_changed".into()));
        }
        if !req.items.starts_with(&current[..readonly]) {
            return Err(CrmError::Conflict("source_read_only".into()));
        }
        let mut draft = Vec::new();
        for item in &req.items[readonly..] {
            let name = item.name.trim();
            if name.is_empty() || (name.chars().count() > 32 && !current.contains(item)) {
                return Err(CrmError::InvalidInput("invalid_source_name".into()));
            }
            let id = match &item.id {
                None => None,
                Some(raw) => Some(
                    Uuid::parse_str(raw)
                        .ok()
                        .filter(|id| ids.remove(id))
                        .ok_or_else(|| CrmError::InvalidInput("invalid_source_id".into()))?,
                ),
            };
            draft.push((id, name));
        }
        let removed: Vec<_> = ids.into_iter().collect();
        if !removed.is_empty() {
            let used: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM facai.contacts WHERE workspace_id=$1 AND source_id=ANY($2))
                     OR EXISTS(SELECT 1 FROM facai.customers WHERE workspace_id=$1 AND source_id=ANY($2))"
            ).bind(workspace).bind(&removed).fetch_one(&mut *tx).await?;
            if used {
                return Err(CrmError::Conflict("classification_in_use".into()));
            }
            sqlx::query("UPDATE facai.crm_sources SET archived_at=now() WHERE workspace_id=$1 AND id=ANY($2)")
                .bind(workspace).bind(&removed).execute(&mut *tx).await?;
        }
        // Free changed names inside this transaction so swapping two names is valid.
        let retained: Vec<_> = draft.iter().filter_map(|(id, _)| *id).collect();
        sqlx::query(
            "UPDATE facai.crm_sources SET archived_at=now() WHERE workspace_id=$1 AND id=ANY($2)",
        )
        .bind(workspace)
        .bind(&retained)
        .execute(&mut *tx)
        .await?;
        for (idx, (id, name)) in draft.into_iter().enumerate() {
            let position = (idx as i32 + 1) * 10;
            if let Some(id) = id {
                sqlx::query("UPDATE facai.crm_sources SET name=$3,sort_order=$4,archived_at=NULL WHERE workspace_id=$1 AND id=$2")
                    .bind(workspace).bind(id).bind(name).bind(position).execute(&mut *tx).await.map_err(source_write_error)?;
            } else {
                sqlx::query("INSERT INTO facai.crm_sources(workspace_id,account_subject,code,name,sort_order)
                             VALUES ($1,$2,$3,$4,$5)")
                    .bind(workspace).bind(subject).bind(format!("custom_{}",Uuid::new_v4().simple()))
                    .bind(name).bind(position).execute(&mut *tx).await.map_err(source_write_error)?;
            }
        }
        tx.commit().await?;
        Ok(())
    }
}
