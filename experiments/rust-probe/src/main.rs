// ClipForge probe — a Rust stand-in for the ClipForge API's read path.
//
// It serves exactly the same routes over exactly the same SQLite database as
// the Node API, so the two can be benchmarked side by side on one machine.
// Nothing here is a mock: the SQL, the JSON shape and the static file
// serving are the same work the Node API does.

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};
use tower_http::compression::CompressionLayer;
use tower_http::services::ServeDir;
use tower_http::trace::TraceLayer;

struct AppState {
    // rusqlite's Connection is Send but not Sync, so it lives behind a mutex.
    // The lock is only ever held for the duration of one query.
    db: Mutex<Connection>,
    media_root: PathBuf,
    public_root: PathBuf,
    public_url: String,
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "clipforge_probe=info".into()),
        )
        .init();

    let db_path = std::env::var("PROBE_DB").unwrap_or_else(|_| "/tmp/probe.db".into());
    let media_root =
        PathBuf::from(std::env::var("PROBE_MEDIA").unwrap_or_else(|_| "/tmp/media".into()));
    let public_root =
        PathBuf::from(std::env::var("PROBE_PUBLIC").unwrap_or_else(|_| "/tmp/public".into()));
    let public_url =
        std::env::var("PROBE_PUBLIC_URL").unwrap_or_else(|_| "http://127.0.0.1:4319".into());
    let port: u16 = std::env::var("PROBE_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4319);

    let db = Connection::open(&db_path).expect("open database");
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;").ok();
    db.busy_timeout(std::time::Duration::from_secs(5)).ok();

    let state = Arc::new(AppState {
        db: Mutex::new(db),
        media_root,
        public_root: public_root.clone(),
        public_url,
    });

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/clips", get(clips))
        .route("/api/clips/:id", get(clip_one))
        .route("/api/sources", get(sources))
        .route("/api/jobs", get(jobs))
        .route("/api/devices", get(devices))
        .route("/media/*path", get(media))
        .fallback_service(ServeDir::new(public_root).append_index_html_on_directories(true))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await.expect("bind");
    tracing::info!("clipforge-probe listening on http://0.0.0.0:{}", port);
    axum::serve(listener, app).await.expect("serve");
}

async fn health(State(st): State<Arc<AppState>>) -> Json<Value> {
    // A trivial write so the database is actually touched, like the Node one.
    let ok = st
        .db
        .lock()
        .map(|db| db.query_row("SELECT 1", [], |r| r.get::<_, i64>(0)).is_ok())
        .unwrap_or(false);
    Json(json!({
        "status": if ok { "ok" } else { "degraded" },
        "service": "clipforge-probe",
        "version": "0.1.0",
    }))
}

/// Turn one row into a JSON object, the same way the Node API's
/// `SELECT *` + spread does.
fn row_to_json(row: &rusqlite::Row<'_>) -> Value {
    let names: Vec<String> = row.as_ref().column_names().iter().map(|s| s.to_string()).collect();
    let mut obj = serde_json::Map::new();
    for (i, name) in names.iter().enumerate() {
        let v = match row.get_ref(i) {
            Ok(rusqlite::types::ValueRef::Null) => Value::Null,
            Ok(rusqlite::types::ValueRef::Integer(n)) => json!(n),
            Ok(rusqlite::types::ValueRef::Real(f)) => json!(f),
            Ok(rusqlite::types::ValueRef::Text(t)) => json!(String::from_utf8_lossy(t)),
            Ok(rusqlite::types::ValueRef::Blob(_)) => Value::Null,
            Err(_) => Value::Null,
        };
        obj.insert(name.clone(), v);
    }
    Value::Object(obj)
}

fn query(st: &AppState, sql: &str, params: &[&dyn rusqlite::ToSql]) -> Vec<Value> {
    let db = st.db.lock().expect("db lock");
    let mut stmt = match db.prepare(sql) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let mapped = stmt.query_map(params, |row| Ok(row_to_json(row)));
    match mapped {
        Ok(it) => it.filter_map(|r| r.ok()).collect(),
        Err(_) => Vec::new(),
    }
}

fn decorate(st: &AppState, mut clip: Value) -> Value {
    let file_path = clip.get("file_path").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let thumb_path = clip.get("thumb_path").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let srt_path = clip.get("srt_path").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let hashtags = clip
        .get("hashtags")
        .and_then(|v| v.as_str())
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(json!([]));
    if let Some(o) = clip.as_object_mut() {
        o.insert("hashtags".into(), hashtags);
        o.insert(
            "url".into(),
            if file_path.is_empty() {
                Value::Null
            } else {
                json!(format!("{}/media/{}", st.public_url, file_path))
            },
        );
        o.insert(
            "thumbnailUrl".into(),
            if thumb_path.is_empty() {
                Value::Null
            } else {
                json!(format!("{}/media/{}", st.public_url, thumb_path))
            },
        );
        o.insert(
            "subtitleUrl".into(),
            if srt_path.is_empty() {
                Value::Null
            } else {
                json!(format!("{}/media/{}", st.public_url, srt_path))
            },
        );
    }
    clip
}

async fn clips(
    State(st): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Json<Value> {
    let mut where_parts: Vec<String> = Vec::new();
    let mut binds: Vec<&dyn rusqlite::ToSql> = Vec::new();
    for key in ["jobId", "sourceId", "kind"] {
        if let Some(v) = params.get(key) {
            let column = match key {
                "jobId" => "job_id",
                "sourceId" => "source_id",
                _ => "kind",
            };
            where_parts.push(format!("{} = ?", column));
            binds.push(v);
        }
    }
    let sql = format!(
        "SELECT * FROM clips {} ORDER BY created_at DESC LIMIT 300",
        if where_parts.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_parts.join(" AND "))
        }
    );
    let items: Vec<Value> = query(&st, &sql, &binds).iter().map(|c| decorate(&st, c.clone())).collect();
    Json(json!({ "items": items }))
}

async fn clip_one(State(st): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let rows = query(&st, "SELECT * FROM clips WHERE id = ?", &[&id]);
    match rows.first() {
        Some(c) => Json(decorate(&st, c.clone())).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "clip not found" }))).into_response(),
    }
}

async fn sources(State(st): State<Arc<AppState>>) -> Json<Value> {
    let rows = query(&st, "SELECT * FROM sources ORDER BY created_at DESC LIMIT 300", &[]);
    Json(json!({ "items": rows }))
}

async fn jobs(State(st): State<Arc<AppState>>) -> Json<Value> {
    let rows = query(&st, "SELECT * FROM jobs ORDER BY created_at DESC LIMIT 100", &[]);
    Json(json!({ "items": rows }))
}

async fn devices(State(st): State<Arc<AppState>>) -> Json<Value> {
    let rows = query(&st, "SELECT * FROM devices ORDER BY last_seen DESC LIMIT 100", &[]);
    Json(json!({ "items": rows }))
}

async fn media(State(st): State<Arc<AppState>>, Path(rel): Path<String>) -> Response {
    let full: PathBuf = st.media_root.join(&rel);
    let safe = full.starts_with(&st.media_root);
    if !safe || !full.exists() {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    match tokio::fs::read(&full).await {
        Ok(bytes) => ([(axum::http::header::CONTENT_TYPE, "video/mp4")], bytes).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

#[allow(dead_code)]
fn unused(_: &FsPath) {}
