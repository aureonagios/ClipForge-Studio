//! SQLite persistence for workflows, executions and webhook registrations.
//!
//! The schema is deliberately small — the whole workflow definition is stored
//! as the original n8n JSON so nothing is lost in translation, with the
//! searchable fields (name, active) kept alongside it.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::model::{RunStatus, Workflow};

/// The database handle. `rusqlite::Connection` is not `Sync`, so the API
/// shares it behind a mutex.
pub struct Store {
    conn: Connection,
}

impl Store {
    /// Open (and migrate) the database.
    pub fn open(path: &str) -> rusqlite::Result<Store> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let mut store = Store { conn };
        store.migrate()?;
        Ok(store)
    }

    /// An in-memory database — used by the tests.
    pub fn memory() -> rusqlite::Result<Store> {
        let conn = Connection::open_in_memory()?;
        let mut store = Store { conn };
        store.migrate()?;
        Ok(store)
    }

    fn migrate(&mut self) -> rusqlite::Result<()> {
        self.conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS workflows (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                active      INTEGER NOT NULL DEFAULT 0,
                definition  TEXT NOT NULL,
                created_at  TEXT NOT NULL,
                updated_at  TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS executions (
                id            TEXT PRIMARY KEY,
                workflow_id   TEXT NOT NULL,
                workflow_name TEXT NOT NULL,
                status        TEXT NOT NULL,
                mode          TEXT NOT NULL DEFAULT 'manual',
                started_at    TEXT NOT NULL,
                stopped_at    TEXT,
                error         TEXT,
                data          TEXT NOT NULL DEFAULT '{}'
            );

            CREATE INDEX IF NOT EXISTS executions_started_at ON executions (started_at DESC);

            CREATE TABLE IF NOT EXISTS webhooks (
                method      TEXT NOT NULL,
                path        TEXT NOT NULL,
                workflow_id TEXT NOT NULL,
                created_at  TEXT NOT NULL,
                PRIMARY KEY (method, path)
            );
            "#,
        )
    }

    // ── workflows ────────────────────────────────────────────────────────────

    /// Insert or update a workflow. Returns its id.
    pub fn save_workflow(&mut self, workflow: &Workflow) -> rusqlite::Result<String> {
        let id = if workflow.id.is_empty() {
            format!("wf_{}", uuid::Uuid::new_v4().simple())
        } else {
            workflow.id.clone()
        };
        let now = chrono::Utc::now().to_rfc3339();
        let definition = serde_json::to_string(workflow).unwrap_or_else(|_| "{}".into());
        let active = if workflow.active { 1 } else { 0 };
        let existing: Option<String> = self
            .conn
            .query_row(
                "SELECT created_at FROM workflows WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        let created_at = existing.unwrap_or_else(|| now.clone());
        self.conn.execute(
            r#"INSERT INTO workflows (id, name, active, definition, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6)
               ON CONFLICT(id) DO UPDATE SET
                 name = excluded.name,
                 active = excluded.active,
                 definition = excluded.definition,
                 updated_at = excluded.updated_at"#,
            params![id, workflow.name, active, definition, created_at, now],
        )?;
        Ok(id)
    }

    pub fn get_workflow(&self, id: &str) -> rusqlite::Result<Option<Workflow>> {
        let definition: Option<String> = self
            .conn
            .query_row(
                "SELECT definition FROM workflows WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(definition.and_then(|d| serde_json::from_str(&d).ok()))
    }

    /// Look a workflow up by name — the seeded workflows keep their names.
    pub fn get_workflow_by_name(&self, name: &str) -> rusqlite::Result<Option<Workflow>> {
        let definition: Option<String> = self
            .conn
            .query_row(
                "SELECT definition FROM workflows WHERE name = ?1 ORDER BY updated_at DESC LIMIT 1",
                params![name],
                |r| r.get(0),
            )
            .optional()?;
        Ok(definition.and_then(|d| serde_json::from_str(&d).ok()))
    }

    pub fn list_workflows(&self, limit: usize) -> rusqlite::Result<Vec<Value>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, active, created_at, updated_at FROM workflows ORDER BY updated_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "active": r.get::<_, i64>(2)? != 0,
                "createdAt": r.get::<_, String>(3)?,
                "updatedAt": r.get::<_, String>(4)?,
                "tags": [],
            }))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn workflow_count(&self) -> rusqlite::Result<i64> {
        self.conn
            .query_row("SELECT COUNT(*) FROM workflows", [], |r| r.get(0))
    }

    pub fn set_active(&self, id: &str, active: bool) -> rusqlite::Result<bool> {
        let changed = self.conn.execute(
            "UPDATE workflows SET active = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, active as i64, chrono::Utc::now().to_rfc3339()],
        )?;
        Ok(changed > 0)
    }

    pub fn delete_workflow(&self, id: &str) -> rusqlite::Result<bool> {
        let changed = self
            .conn
            .execute("DELETE FROM workflows WHERE id = ?1", params![id])?;
        self.conn
            .execute("DELETE FROM webhooks WHERE workflow_id = ?1", params![id])?;
        Ok(changed > 0)
    }

    // ── webhooks ─────────────────────────────────────────────────────────────

    pub fn register_webhook(
        &mut self,
        method: &str,
        path: &str,
        workflow_id: &str,
    ) -> rusqlite::Result<()> {
        self.conn.execute(
            r#"INSERT INTO webhooks (method, path, workflow_id, created_at) VALUES (?1, ?2, ?3, ?4)
               ON CONFLICT(method, path) DO UPDATE SET workflow_id = excluded.workflow_id"#,
            params![
                method.to_ascii_uppercase(),
                path,
                workflow_id,
                chrono::Utc::now().to_rfc3339()
            ],
        )?;
        Ok(())
    }

    pub fn find_webhook(&self, method: &str, path: &str) -> rusqlite::Result<Option<String>> {
        self.conn
            .query_row(
                "SELECT workflow_id FROM webhooks WHERE method = ?1 AND path = ?2",
                params![method.to_ascii_uppercase(), path],
                |r| r.get(0),
            )
            .optional()
    }

    pub fn webhook_paths_for(&self, workflow_id: &str) -> rusqlite::Result<Vec<(String, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT method, path FROM webhooks WHERE workflow_id = ?1 ORDER BY path",
        )?;
        let rows = stmt.query_map(params![workflow_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    // ── executions ───────────────────────────────────────────────────────────

    /// Record a finished run.
    pub fn save_execution(
        &mut self,
        id: &str,
        workflow_id: &str,
        workflow_name: &str,
        status: RunStatus,
        mode: &str,
        started_at: &str,
        stopped_at: Option<&str>,
        error: Option<&str>,
        data: &Value,
    ) -> rusqlite::Result<()> {
        let status_text = serde_json::to_string(&status)
            .unwrap_or_default()
            .trim_matches('"')
            .to_string();
        self.conn.execute(
            r#"INSERT INTO executions (id, workflow_id, workflow_name, status, mode, started_at, stopped_at, error, data)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
               ON CONFLICT(id) DO UPDATE SET
                 status = excluded.status,
                 stopped_at = excluded.stopped_at,
                 error = excluded.error,
                 data = excluded.data"#,
            params![
                id,
                workflow_id,
                workflow_name,
                status_text,
                mode,
                started_at,
                stopped_at,
                error,
                serde_json::to_string(data).unwrap_or_else(|_| "{}".into())
            ],
        )?;
        Ok(())
    }

    pub fn get_execution(&self, id: &str) -> rusqlite::Result<Option<Value>> {
        let row: Option<(String, String, String, String, String, Option<String>, Option<String>, String)> = self
            .conn
            .query_row(
                r#"SELECT id, workflow_id, workflow_name, status, mode, started_at, stopped_at, data
                   FROM executions WHERE id = ?1"#,
                params![id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )
            .optional()?;
        Ok(row.map(
            |(id, workflow_id, workflow_name, status, mode, started_at, stopped_at, data)| {
                json!({
                    "id": id,
                    "workflowId": workflow_id,
                    "workflowName": workflow_name,
                    "status": status,
                    "mode": mode,
                    "startedAt": started_at,
                    "stoppedAt": stopped_at,
                    "error": Value::Null,
                    "data": serde_json::from_str::<Value>(&data).unwrap_or_else(|_| json!({})),
                })
            },
        ))
    }

    pub fn list_executions(&self, limit: usize) -> rusqlite::Result<Vec<Value>> {
        let mut stmt = self.conn.prepare(
            r#"SELECT id, workflow_id, workflow_name, status, mode, started_at, stopped_at, data
               FROM executions ORDER BY started_at DESC LIMIT ?1"#,
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            let data: String = r.get(7)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "workflowId": r.get::<_, String>(1)?,
                "workflowName": r.get::<_, String>(2)?,
                "status": r.get::<_, String>(3)?,
                "mode": r.get::<_, String>(4)?,
                "startedAt": r.get::<_, String>(5)?,
                "stoppedAt": r.get::<_, Option<String>>(6)?,
                "data": serde_json::from_str::<Value>(&data).unwrap_or_else(|_| json!({})),
            }))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Workflows that have no webhook registered yet — used when seeding.
    pub fn is_empty(&self) -> rusqlite::Result<bool> {
        Ok(self.workflow_count()? == 0)
    }
}
