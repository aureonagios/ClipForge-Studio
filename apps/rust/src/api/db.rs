//! SQLite access — a port of `apps/api/src/db/index.ts`.
//!
//! The schema is byte-for-byte the SQL the TypeScript API uses, so the same
//! `clipforge.db` file works with either runtime.

use rusqlite::types::ValueRef;
use rusqlite::{Connection, ToSql};
use serde_json::{Map, Value};

use super::config::config;

/// The schema — identical to `apps/api/src/db/schema.ts`.
pub const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS sources (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  url           TEXT,
  title         TEXT NOT NULL DEFAULT '',
  platform      TEXT,
  duration_sec  REAL,
  width         INTEGER,
  height        INTEGER,
  fps           REAL,
  has_audio     INTEGER NOT NULL DEFAULT 0,
  file_path     TEXT,
  poster_path   TEXT,
  status        TEXT NOT NULL DEFAULT 'ready',
  error         TEXT,
  meta          TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id            TEXT PRIMARY KEY,
  source_id     TEXT REFERENCES sources(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'queued',
  mode          TEXT NOT NULL DEFAULT 'clips',
  params        TEXT NOT NULL DEFAULT '{}',
  progress      REAL NOT NULL DEFAULT 0,
  stage         TEXT NOT NULL DEFAULT '',
  error         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_source ON jobs(source_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_sources_created ON sources(created_at DESC, id);

CREATE TABLE IF NOT EXISTS clips (
  id            TEXT PRIMARY KEY,
  job_id        TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  source_id     TEXT REFERENCES sources(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL DEFAULT 'short',
  aspect        TEXT NOT NULL DEFAULT '9:16',
  start_sec     REAL NOT NULL DEFAULT 0,
  end_sec       REAL NOT NULL DEFAULT 0,
  duration_sec  REAL NOT NULL DEFAULT 0,
  score         REAL NOT NULL DEFAULT 0,
  hook          TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL DEFAULT '',
  caption       TEXT NOT NULL DEFAULT '',
  hashtags      TEXT NOT NULL DEFAULT '[]',
  file_path     TEXT,
  thumb_path    TEXT,
  srt_path      TEXT,
  engine        TEXT NOT NULL DEFAULT 'ffmpeg',
  published     INTEGER NOT NULL DEFAULT 0,
  meta          TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clips_job ON clips(job_id);
CREATE INDEX IF NOT EXISTS idx_clips_source ON clips(source_id);
CREATE INDEX IF NOT EXISTS idx_clips_created ON clips(created_at DESC, id);

CREATE TABLE IF NOT EXISTS publish_queue (
  id              TEXT PRIMARY KEY,
  clip_id         TEXT REFERENCES clips(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL,
  integration_id  TEXT,
  account         TEXT,
  status          TEXT NOT NULL DEFAULT 'queued',
  scheduled_at    TEXT,
  published_at    TEXT,
  remote_id       TEXT,
  remote_url      TEXT,
  error           TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pq_status ON publish_queue(status);
CREATE INDEX IF NOT EXISTS idx_pq_created ON publish_queue(created_at DESC, id);

CREATE TABLE IF NOT EXISTS integrations (
  name          TEXT PRIMARY KEY,
  enabled       INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'unknown',
  config        TEXT NOT NULL DEFAULT '{}',
  last_checked  TEXT,
  last_error    TEXT
);

CREATE TABLE IF NOT EXISTS devices (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  platform      TEXT NOT NULL,
  token         TEXT NOT NULL,
  last_seen     TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- The agent's own table: the tasks it is running, and the ones it will run
-- again later. The TypeScript API has no agent, so it never touches this.
CREATE TABLE IF NOT EXISTS agent_tasks (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL DEFAULT '',
  prompt        TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'queued',
  schedule      TEXT,
  parent_id     TEXT,
  result        TEXT,
  error         TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_run_at   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON agent_tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON agent_tasks(created_at DESC, id);
"#;

/// The database handle. `rusqlite::Connection` is not `Sync`, so the API
/// shares it behind a mutex.
pub struct Db {
    conn: Connection,
}

impl Db {
    pub fn open() -> rusqlite::Result<Db> {
        let cfg = config();
        if let Some(parent) = cfg.paths.db.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(&cfg.paths.db)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(SCHEMA_SQL)?;
        conn.execute_batch(super::auth::SCHEMA_SQL)?;
        conn.execute_batch(super::social::SCHEMA_SQL)?;
        Ok(Db { conn })
    }

    /// Open a database at an explicit path — used by the parity harness.
    pub fn open_at(path: &std::path::Path) -> rusqlite::Result<Db> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(SCHEMA_SQL)?;
        conn.execute_batch(super::auth::SCHEMA_SQL)?;
        conn.execute_batch(super::social::SCHEMA_SQL)?;
        Ok(Db { conn })
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    /// `SELECT …` → every row as a JSON object.
    pub fn all(&self, sql: &str, params: &[&dyn ToSql]) -> Vec<Value> {
        let Ok(mut stmt) = self.conn.prepare(sql) else {
            return Vec::new();
        };
        let names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
        let rows = stmt.query_map(params, |row| {
            let mut map = Map::new();
            for (i, name) in names.iter().enumerate() {
                map.insert(name.clone(), row_value(row.get_ref(i).unwrap_or(ValueRef::Null)));
            }
            Ok(Value::Object(map))
        });
        match rows {
            Ok(iter) => iter.filter_map(|r| r.ok()).collect(),
            Err(_) => Vec::new(),
        }
    }

    /// `SELECT …` → the first row, if any.
    pub fn get(&self, sql: &str, params: &[&dyn ToSql]) -> Option<Value> {
        self.all(sql, params).into_iter().next()
    }

    /// Run a statement that changes nothing.
    pub fn execute(&self, sql: &str, params: &[&dyn ToSql]) {
        let _ = self.conn.execute(sql, params);
    }

    /// Run a statement and report how many rows it changed.
    ///
    /// The scheduler uses this to claim a row exactly once: the UPDATE is
    /// guarded by the row's current status, so only the caller that changes
    /// it from 'queued' gets a non-zero count.
    pub fn execute_count(&self, sql: &str, params: &[&dyn ToSql]) -> usize {
        self.conn.execute(sql, params).unwrap_or(0)
    }
}

/// Convert a SQLite value into JSON the way the TypeScript API does.
///
/// A REAL column holding a whole number comes out as an integer, because
/// JavaScript has one number type — `JSON.stringify(12.0)` is `12`.
fn row_value(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => {
            if f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15 {
                Value::from(f as i64)
            } else {
                serde_json::Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            }
        }
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).to_string()),
        ValueRef::Blob(b) => Value::String(hex(b)),
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Parse a JSON column that may be absent or malformed.
pub fn parse_json<T: serde::de::DeserializeOwned>(raw: Option<&str>, fallback: T) -> T {
    let Some(text) = raw else {
        return fallback;
    };
    if text.is_empty() {
        return fallback;
    }
    serde_json::from_str(text).unwrap_or(fallback)
}
