use std::collections::{BTreeMap, HashSet};

use getrich_core::contracts::{
    CrmIdentityInput, CrmLinkIdentitiesRequest, CrmLinkIdentitiesResponse, CrmMailParticipant,
    CrmMailParticipantsResponse,
};
use getrich_core::validation::normalize_login_email;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use super::{CrmError, CrmStore, insert_identity_tx, scoped_identity_value};

pub struct CrmLinks {
    contact: Option<Uuid>,
    name: String,
    // The first entry always represents the current correspondent.
    identities: Vec<CrmIdentityInput>,
    remove: Vec<Uuid>,
    connections: BTreeMap<Uuid, (String, String)>,
}

impl CrmLinks {
    pub fn connections(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.connections.keys().copied()
    }
}

fn invalid() -> CrmError {
    CrmError::InvalidInput("invalid_identity".into())
}

fn conflict() -> CrmError {
    CrmError::Conflict("identity_conflict".into())
}

fn parse_id(raw: &str) -> Result<Uuid, CrmError> {
    Uuid::parse_str(raw).map_err(|_| invalid())
}

impl CrmStore {
    pub async fn mail_participants(
        &self,
        term: &str,
        cursor: Option<&str>,
        limit: i64,
    ) -> Result<CrmMailParticipantsResponse, CrmError> {
        if !(1..=50).contains(&limit)
            || term.chars().count() > 128
            || term.contains(char::is_control)
        {
            return Err(CrmError::InvalidInput("invalid_input".into()));
        }
        if let Some(raw) = cursor
            && (raw.contains(char::is_control)
                || normalize_login_email(raw).as_deref() != Some(raw))
        {
            return Err(CrmError::InvalidInput("invalid_cursor".into()));
        }
        let workspace = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET LOCAL statement_timeout = '5000ms'")
            .execute(&mut *tx)
            .await?;
        let rows = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT email, name FROM facai.crm_mail_participants($1,$2,$3,$4,NULL) ORDER BY email",
        )
        .bind(workspace)
        .bind(term.trim())
        .bind(cursor.unwrap_or_default())
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        let next_cursor = (rows.len() > limit as usize).then(|| rows[limit as usize - 1].0.clone());
        let items = rows
            .into_iter()
            .take(limit as usize)
            .map(|(email, name)| CrmMailParticipant { email, name })
            .collect();
        Ok(CrmMailParticipantsResponse { items, next_cursor })
    }

    pub fn validate_links(req: &CrmLinkIdentitiesRequest) -> Result<CrmLinks, CrmError> {
        let name = req.name.trim();
        if req.add.len() > 32
            || req.remove_ids.len() > 32
            || name.is_empty()
            || name.chars().count() > 256
            || name.contains(char::is_control)
        {
            return Err(invalid());
        }
        let contact = req.contact_id.as_deref().map(parse_id).transpose()?;
        let remove = req
            .remove_ids
            .iter()
            .map(|s| parse_id(s))
            .collect::<Result<Vec<_>, _>>()?;
        if contact.is_none() && (!remove.is_empty() || req.add.is_empty()) {
            return Err(invalid());
        }
        let mut connections = BTreeMap::new();
        let mut identities = Vec::new();
        let mut seen = HashSet::new();
        for (index, input) in std::iter::once(&req.anchor).chain(&req.add).enumerate() {
            let channel = input.channel.as_str();
            let scope = input.identity_scope.as_deref().unwrap_or_default();
            let account = input.integration_account_id.as_deref().unwrap_or_default();
            let value = scoped_identity_value(channel, &input.external_value, scope);
            if value.is_empty()
                || value.len() > 1024
                || value.contains(char::is_control)
                || input
                    .display_name
                    .as_ref()
                    .is_some_and(|n| n.contains(char::is_control) || n.chars().count() > 256)
                || !seen.insert((channel, scope, value.clone()))
            {
                return Err(invalid());
            }
            if channel == "email" {
                if !scope.is_empty()
                    || !account.is_empty()
                    || normalize_login_email(&value).is_none()
                {
                    return Err(invalid());
                }
            } else if scope.is_empty() && account.is_empty() && index == 0 && contact.is_some() {
                // A manually entered CRM anchor must already belong to this record.
                if channel.is_empty() || channel.len() > 64 || channel.contains(char::is_control) {
                    return Err(invalid());
                }
            } else {
                let id = parse_id(account)?;
                let (provider, suffix) = scope.split_once(':').ok_or_else(invalid)?;
                let binding = match (provider, channel) {
                    ("meta" | "zernio", "instagram" | "facebook") => (provider, channel),
                    ("zernio", "whatsapp") | ("wechat_ilink", "wechat") if index == 0 => {
                        (provider, channel)
                    }
                    ("website-conversation", "web") if index == 0 => ("native_website", "website"),
                    _ => return Err(invalid()),
                };
                let binding = (binding.0.to_owned(), binding.1.to_owned());
                if suffix != account
                    || account != id.to_string()
                    || connections
                        .insert(id, binding.clone())
                        .is_some_and(|prior| prior != binding)
                {
                    return Err(invalid());
                }
            }
            identities.push(CrmIdentityInput {
                external_value: value,
                is_primary: Some(false),
                link_source: Some(if channel == "email" { "mail" } else { "chat" }.to_owned()),
                ..input.clone()
            });
        }
        Ok(CrmLinks {
            contact,
            name: name.to_owned(),
            identities,
            remove,
            connections,
        })
    }

    pub async fn link_identities(
        &self,
        subject: &str,
        mut links: CrmLinks,
        mail_enabled: bool,
    ) -> Result<CrmLinkIdentitiesResponse, CrmError> {
        let workspace = self.resolve_workspace_id().await?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET LOCAL statement_timeout = '5000ms'")
            .execute(&mut *tx)
            .await?;
        // Two panels can link the same previously unseen identities at once.
        // Locking only existing contacts would leave that first write unprotected.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))")
            .bind(workspace.to_string())
            .bind(subject)
            .execute(&mut *tx)
            .await?;
        for (id, (provider, channel)) in &links.connections {
            sqlx::query(
                "SELECT 1 FROM facai.chat_connections
                 WHERE workspace_id = $1 AND connection_id = $2 AND provider = $3 AND channel = $4
                   AND (account_subject IS NULL OR account_subject = $5)
                   AND enabled AND authorization_state = 'authorized' AND connection_state = 'connected'
                 FOR SHARE",
            )
            .bind(workspace)
            .bind(id)
            .bind(provider)
            .bind(channel)
            .bind(subject)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CrmError::NotFound)?;
        }
        let mut target = links.contact;
        let mut existing = HashSet::new();
        let mut emails = Vec::new();
        for (index, input) in links.identities.iter().enumerate() {
            let owners = sqlx::query_as::<_, (Uuid, Uuid)>(
                "SELECT c.id, i.id FROM facai.contact_identities i JOIN facai.contacts c
                   ON c.workspace_id = i.workspace_id AND c.id = i.contact_id
                 WHERE c.workspace_id = $1 AND c.account_subject = $2 AND i.channel = $3
                   AND i.identity_scope = $4 AND i.integration_account_id = $5 AND i.external_value = $6
                 LIMIT 2 FOR UPDATE",
            )
            .bind(workspace)
            .bind(subject)
            .bind(&input.channel)
            .bind(input.identity_scope.as_deref().unwrap_or_default())
            .bind(input.integration_account_id.as_deref().unwrap_or_default())
            .bind(&input.external_value)
            .fetch_all(&mut *tx)
            .await?;
            if let Some(&(owner, id)) = owners.first() {
                if owners.len() != 1
                    || target.is_some_and(|t| t != owner)
                    || links.remove.contains(&id)
                {
                    return Err(conflict());
                }
                target = Some(owner);
                existing.insert(index);
            } else if input.channel == "email" {
                emails.push(input.external_value.as_str());
            } else if input
                .identity_scope
                .as_deref()
                .unwrap_or_default()
                .is_empty()
            {
                return Err(invalid());
            }
        }
        if !emails.is_empty() {
            if !mail_enabled {
                return Err(CrmError::Conflict("mail_not_connected".into()));
            }
            verify_mail_peers(&mut tx, workspace, &emails).await?;
        }
        let id = if let Some(id) = target {
            let first = sqlx::query_scalar::<_, bool>(
                "UPDATE facai.contacts c SET updated_at = now()
                 WHERE workspace_id = $1 AND account_subject = $2 AND id = $3
                 RETURNING c.primary_contact IS NULL AND NOT EXISTS (
                   SELECT 1 FROM facai.contact_identities i WHERE i.workspace_id = $1 AND i.contact_id = $3
                 )",
            )
            .bind(workspace)
            .bind(subject)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CrmError::NotFound)?;
            links.identities[0].is_primary = Some(first);
            id
        } else {
            links.identities[0].is_primary = Some(true);
            sqlx::query_scalar::<_, Uuid>(
                "INSERT INTO facai.contacts (workspace_id, account_subject, name, is_channel_profile, status, source_id)
                 VALUES ($1, $2, $3, true, '联系人',
                    (SELECT id FROM facai.crm_sources WHERE workspace_id=$1 AND code=$4 AND is_preset AND archived_at IS NULL))
                 RETURNING id",
            )
            .bind(workspace)
            .bind(subject)
            .bind(&links.name)
            .bind(match links.identities[0].channel.as_str() {
                "web" => "site",
                channel => channel,
            })
            .fetch_one(&mut *tx)
            .await?
        };
        if !links.remove.is_empty() {
            let deleted = sqlx::query(
                "DELETE FROM facai.contact_identities WHERE workspace_id = $1 AND contact_id = $2
                   AND id = ANY($3) AND NOT is_primary AND channel IN ('email','instagram','facebook')",
            )
            .bind(workspace)
            .bind(id)
            .bind(&links.remove)
            .execute(&mut *tx)
            .await?;
            if deleted.rows_affected() != links.remove.len() as u64 {
                return Err(conflict());
            }
        }
        for (index, input) in links.identities.iter().enumerate() {
            if !existing.contains(&index) {
                insert_identity_tx(&mut tx, workspace, id, input).await?;
            }
        }
        tx.commit().await?;
        Ok(CrmLinkIdentitiesResponse {
            contact_id: id.to_string(),
        })
    }
}

async fn verify_mail_peers(
    tx: &mut Transaction<'_, Postgres>,
    workspace: Uuid,
    emails: &[&str],
) -> Result<(), CrmError> {
    let count = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM facai.crm_mail_participants($1,'','',51,$2)",
    )
    .bind(workspace)
    .bind(emails)
    .fetch_one(&mut **tx)
    .await?;
    if count != emails.len() as i64 {
        return Err(CrmError::NotFound);
    }
    Ok(())
}
