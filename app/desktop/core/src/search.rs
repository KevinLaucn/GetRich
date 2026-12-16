use crate::storage::{LocalDatabase, StorageError};
use rusqlite::params;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSearchItem {
    pub item_id: String,
    pub kind: String,
    pub account_id: String,
    pub title: String,
    pub body: String,
    pub participants: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSearchHit {
    pub item_id: String,
    pub kind: String,
    pub account_id: String,
    pub title: String,
    pub snippet: String,
}

pub fn upsert_search_item(db: &LocalDatabase, item: &LocalSearchItem) -> Result<(), StorageError> {
    let conn = db.conn();
    conn.execute(
        "DELETE FROM fts_items WHERE item_id = ?1 AND kind = ?2",
        params![item.item_id, item.kind],
    )?;
    conn.execute(
        "INSERT INTO fts_items (item_id, kind, account_id, title, body, participants)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            item.item_id,
            item.kind,
            item.account_id,
            item.title,
            item.body,
            item.participants
        ],
    )?;
    Ok(())
}

pub fn upsert_search_items_batch(
    db: &mut LocalDatabase,
    items: &[LocalSearchItem],
) -> Result<(), StorageError> {
    if items.is_empty() {
        return Ok(());
    }
    let tx = db.conn_mut().transaction()?;
    {
        let mut del = tx.prepare("DELETE FROM fts_items WHERE item_id = ?1 AND kind = ?2")?;
        let mut ins = tx.prepare(
            "INSERT INTO fts_items (item_id, kind, account_id, title, body, participants)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for item in items {
            del.execute(params![item.item_id, item.kind])?;
            ins.execute(params![
                item.item_id,
                item.kind,
                item.account_id,
                item.title,
                item.body,
                item.participants
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn search_local(
    db: &LocalDatabase,
    query: &str,
    kind_filter: Option<&str>,
    limit: usize,
) -> Result<Vec<LocalSearchHit>, StorageError> {
    let sanitized = sanitize_fts_query(query);
    if sanitized.is_empty() {
        return Ok(Vec::new());
    }
    let capped_limit = limit.clamp(1, 100) as i64;
    let conn = db.conn();
    if let Some(kind) = kind_filter {
        let mut stmt = conn.prepare(
            "SELECT item_id, kind, account_id, title,
                    snippet(fts_items, 4, '[', ']', '...', 16)
             FROM fts_items
             WHERE fts_items MATCH ?1 AND kind = ?2
             ORDER BY rank
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![sanitized, kind, capped_limit], map_hit)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    } else {
        let mut stmt = conn.prepare(
            "SELECT item_id, kind, account_id, title,
                    snippet(fts_items, 4, '[', ']', '...', 16)
             FROM fts_items
             WHERE fts_items MATCH ?1
             ORDER BY rank
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![sanitized, capped_limit], map_hit)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }
}

fn map_hit(row: &rusqlite::Row<'_>) -> rusqlite::Result<LocalSearchHit> {
    Ok(LocalSearchHit {
        item_id: row.get(0)?,
        kind: row.get(1)?,
        account_id: row.get(2)?,
        title: row.get(3)?,
        snippet: row.get(4)?,
    })
}

fn sanitize_fts_query(raw: &str) -> String {
    raw.split_whitespace()
        .map(|token| {
            let clean: String = token
                .chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '@')
                .collect();
            if clean.is_empty() {
                String::new()
            } else {
                format!("\"{clean}\"*")
            }
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn fts5_indexes_and_queries_mail_and_chat_items() {
        let temp = tempdir().unwrap();
        let db = LocalDatabase::open(&temp.path().join("cache.db")).unwrap();
        upsert_search_item(
            &db,
            &LocalSearchItem {
                item_id: "thread-1".into(),
                kind: "mail".into(),
                account_id: "acc-1".into(),
                title: "Order Invoice #9021".into(),
                body: "Please review the attached customs invoice for Shenzhen shipment.".into(),
                participants: "Alice <alice@example.com>".into(),
            },
        )
        .unwrap();
        let hits = search_local(&db, "customs invoice", Some("mail"), 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].item_id, "thread-1");
    }
}
