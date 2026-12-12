//! The HTTP routes — a port of `apps/api/src/routes/*`.
//!
//! Every response shape is reproduced exactly, so the dashboard cannot tell
//! the two runtimes apart.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};

use super::config::{clipforge_url, config};
use super::db::{parse_json, Db};
use super::engines;
use super::ffmpeg::probe;
use super::ids::{new_id, new_token, now_iso};
use super::integrations::{N8nIntegration, PostizIntegration, PublishRequest, PublishTarget};
use super::logger;
use super::orchestrator::{publish_request, run_job, RunEnv};
use super::security::RateLimiter;
use super::pipeline::ingest;
use super::queue::JobQueue;

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Mutex<Db>>,
    pub queue: Arc<JobQueue>,
    pub http: reqwest::Client,
    pub started_at: Instant,
    /// The per-client rate limiter the security middleware uses.
    pub limiter: Arc<RateLimiter>,
}

pub type ApiResult = Result<Json<Value>, (StatusCode, Json<Value>)>;

fn err(status: StatusCode, message: impl Into<String>) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": message.into() })))
}

fn invalid_body(field: &str, message: &str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "error": "invalid body",
            "detail": { "formErrors": [], "fieldErrors": { field: [message] } }
        })),
    )
        .into_response()
}

// ─────────────────────────────────────────────────────────────────────────────
// health
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// auth
// ─────────────────────────────────────────────────────────────────────────────

/// Whether this API needs a key, and whether the one presented is good.
///
/// Open, so a dashboard can find out whether it has to ask for a key.
pub async fn auth_status() -> Json<Value> {
    let cfg = config();
    Json(json!({
        "required": !cfg.security.api_key.is_empty(),
        "ok": true,
    }))
}

/// Exchange a key for a session cookie.
///
/// The dashboard keeps the key in localStorage and logs in once; after that
/// every request — including the ones a ~<video src~> makes, which cannot
/// carry a header — is authenticated by the cookie.
pub async fn auth_login(Json(body): Json<Value>) -> Response {
    let cfg = config();
    if cfg.security.api_key.is_empty() {
        return (StatusCode::OK, Json(json!({ "ok": true, "required": false }))).into_response();
    }
    let key = body.get("key").and_then(|v| v.as_str()).unwrap_or("");
    if !super::security::secrets_match(key, &cfg.security.api_key) {
        return err(StatusCode::UNAUTHORIZED, "that key is not valid").into_response();
    }
    let mut response = (StatusCode::OK, Json(json!({ "ok": true, "required": true }))).into_response();
    let secure = std::env::var("CLIPFORGE_PUBLIC_URL")
        .map(|u| u.starts_with("https://"))
        .unwrap_or(false);
    let cookie = format!(
        "{}={}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000{}",
        super::security::KEY_COOKIE,
        key,
        if secure { "; Secure" } else { "" }
    );
    if let Ok(value) = axum::http::HeaderValue::from_str(&cookie) {
        response.headers_mut().insert("set-cookie", value);
    }
    response
}

/// Forget the session cookie.
pub async fn auth_logout() -> Response {
    let mut response = (StatusCode::OK, Json(json!({ "ok": true }))).into_response();
    let cookie = format!(
        "{}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
        super::security::KEY_COOKIE
    );
    if let Ok(value) = axum::http::HeaderValue::from_str(&cookie) {
        response.headers_mut().insert("set-cookie", value);
    }
    response
}

// ─────────────────────────────────────────────────────────────────────────────
// the agent, and the whole system in one view
// ─────────────────────────────────────────────────────────────────────────────

/// Talk to the agent.
///
/// The conversation is the history; the agent looks at the real studio through
/// its tools, does the work, and answers.
pub async fn chat(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let messages: Vec<Value> = body
        .get("messages")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if messages.is_empty() {
        return invalid_body("messages", "Required").into_response();
    }
    let rounds = body
        .get("rounds")
        .and_then(|v| v.as_u64())
        .unwrap_or(8)
        .clamp(1, 24) as usize;

    match super::agent::run(&state, messages, rounds).await {
        Ok(result) => Json(result).into_response(),
        Err(e) => err(StatusCode::BAD_GATEWAY, e).into_response(),
    }
}

/// The agent's tasks — what it is running, and what it will run again.
pub async fn list_agent_tasks(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "items": super::agent::list_tasks(&state) }))
}

/// Give the agent a task to do on its own.
///
/// With a `schedule` (in seconds) the task repeats; without one it runs once.
pub async fn create_agent_task(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let prompt = body.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if prompt.is_empty() {
        return invalid_body("prompt", "Required").into_response();
    }
    let title = body
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let title = if title.is_empty() {
        prompt.chars().take(60).collect::<String>()
    } else {
        title
    };
    let schedule = body
        .get("schedule")
        .and_then(|v| v.as_u64())
        .filter(|s| *s > 0);
    match super::agent::create_task(&state, &title, &prompt, schedule, None) {
        Ok(task) => (StatusCode::ACCEPTED, Json(task)).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

/// Run a task right now.
pub async fn run_agent_task(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let task = match super::agent::get_task(&state, &id) {
        Ok(t) => t,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };
    if task.is_null() {
        return err(StatusCode::NOT_FOUND, "task not found").into_response();
    }
    let state2 = state.clone();
    let for_run = task.clone();
    tokio::spawn(async move {
        super::agent::run_task(&state2, &for_run).await;
    });
    (StatusCode::ACCEPTED, Json(task)).into_response()
}

/// Everything, in one place.
///
/// The dashboard shows this as the System view: the API, the database, the
/// render engines, the workflow engine, Postiz, the publish scheduler and the
/// agent — each one, and whether it is healthy right now.
/// The whole-system report — the payload `GET /api/system` returns.
///
/// It lives in its own function so the studio agent can ask for it through a
/// tool without going back out over HTTP.
pub async fn system_report(state: &AppState) -> Value {
    let cfg = config();

    let (jobs_by_status, clips, sources, queue_rows, devices) = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return json!({ "ok": false, "error": e.to_string() }),
        };
        (
            guard.all("SELECT status, COUNT(*) as n FROM jobs GROUP BY status", &[]),
            guard
                .get("SELECT COUNT(*) as n FROM clips", &[])
                .and_then(|v| v.get("n").and_then(|n| n.as_i64()))
                .unwrap_or(0),
            guard
                .get("SELECT COUNT(*) as n FROM sources", &[])
                .and_then(|v| v.get("n").and_then(|n| n.as_i64()))
                .unwrap_or(0),
            guard.all(
                "SELECT status, COUNT(*) as n FROM publish_queue GROUP BY status",
                &[],
            ),
            guard
                .get("SELECT COUNT(*) as n FROM devices", &[])
                .and_then(|v| v.get("n").and_then(|n| n.as_i64()))
                .unwrap_or(0),
        )
    };

    // The render engines.
    let engines = engines::list_engines().await;

    // The workflow engine, over the same /api/v1 contract n8n uses.
    let n8n_status = N8nIntegration::check(&state.http).await;
    let workflows = N8nIntegration::list_workflows(&state.http)
        .await
        .unwrap_or_default();

    // Postiz.
    let postiz_status = PostizIntegration::check(&state.http).await;

    // The publish scheduler.
    let scheduler = json!({
        "enabled": cfg.scheduler.enabled,
        "intervalMs": cfg.scheduler.interval_ms,
        "maxAttempts": cfg.scheduler.max_attempts,
        "queue": queue_rows,
    });

    // The agent.
    let tasks = super::agent::list_tasks(state);
    let mut tasks_by_status: HashMap<String, i64> = HashMap::new();
    for task in tasks.iter() {
        let status = task
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        *tasks_by_status.entry(status).or_insert(0) += 1;
    }
    let agent = json!({
        "llm": super::llm::describe(),
        "tasks": tasks_by_status,
        "tools": super::agent::tool_definitions().len(),
    });

    json!({
        "ok": true,
        "service": "clipforge-studio",
        "version": "1.0.0",
        "uptimeSec": state.started_at.elapsed().as_secs(),
        "database": {
            "clips": clips,
            "sources": sources,
            "devices": devices,
            "jobs": jobs_by_status,
        },
        "queue": state.queue.stats(),
        "engines": engines,
        "workflowEngine": {
            "status": n8n_status.get("status").cloned().unwrap_or(Value::Null),
            "detail": n8n_status.get("detail").cloned().unwrap_or(Value::Null),
            "workflows": workflows.len(),
        },
        "postiz": {
            "status": postiz_status.get("status").cloned().unwrap_or(Value::Null),
            "detail": postiz_status.get("detail").cloned().unwrap_or(Value::Null),
        },
        "scheduler": scheduler,
        "agent": agent,
        "security": {
            "keyRequired": !cfg.security.api_key.is_empty(),
            "rateLimitPerMinute": cfg.security.rate_limit_per_minute,
            "privateSourcesAllowed": cfg.security.allow_private_sources,
        },
    })
}

/// `GET /api/system` — the same payload the agent's `system_report` tool gets.
pub async fn system(State(state): State<AppState>) -> Response {
    Json(system_report(&state).await).into_response()
}

pub async fn health(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "service": "clipforge-studio",
        "version": "1.0.0",
        "uptimeSec": state.started_at.elapsed().as_secs(),
        "now": now_iso(),
    }))
}

pub async fn status(State(state): State<AppState>) -> ApiResult {
    let cfg = config();
    let engines_list = engines::list_engines().await;

    let (jobs, db_count) = {
        let guard = state.db.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let jobs = guard.all(
            "SELECT status, COUNT(*) as n FROM jobs GROUP BY status",
            &[],
        );
        let count = guard
            .get("SELECT COUNT(*) as n FROM clips", &[])
            .and_then(|v| v.get("n").and_then(|n| n.as_i64()))
            .unwrap_or(0);
        (jobs, count)
    };

    let mut job_counts = Map::new();
    for job in jobs {
        let status = job.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let n = job.get("n").and_then(|v| v.as_i64()).unwrap_or(0);
        job_counts.insert(status, json!(n));
    }

    Ok(Json(json!({
        "ok": true,
        "engines": engines_list,
        "queue": state.queue.stats(),
        "jobs": Value::Object(job_counts),
        "mediaDir": cfg.paths.media.to_string_lossy(),
        "db": db_count,
    })))
}

// ─────────────────────────────────────────────────────────────────────────────
// devices
// ─────────────────────────────────────────────────────────────────────────────

pub async fn list_devices(State(state): State<AppState>) -> ApiResult {
    let guard = state.db.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let rows = guard.all("SELECT * FROM devices ORDER BY created_at DESC", &[]);
    // The token is never echoed back to the browser.
    let items: Vec<Value> = rows
        .into_iter()
        .map(|mut row| {
            if let Some(map) = row.as_object_mut() {
                map.remove("token");
            }
            row
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

pub async fn register_device(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let platform = body.get("platform").and_then(|v| v.as_str()).unwrap_or("");
    if name.is_empty() || name.chars().count() > 80 {
        return invalid_body("name", "Required").into_response();
    }
    if !["windows", "android", "web", "macos", "linux"].contains(&platform) {
        return invalid_body("platform", "Invalid enum value").into_response();
    }

    let id = new_id("dev");
    let token = new_token();
    let now = now_iso();
    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute(
            "INSERT INTO devices (id, name, platform, token, last_seen, created_at) VALUES (?1,?2,?3,?4,?5,?6)",
            &[&id, &name, &platform, &token, &now, &now],
        );
    }

    (
        StatusCode::CREATED,
        Json(json!({ "id": id, "token": token, "name": name, "platform": platform })),
    )
        .into_response()
}

pub async fn device_heartbeat(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
) -> Response {
    // The device has to prove it is the device that registered — with the
    // token it was handed when it registered.
    let token = headers
        .get("x-device-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let known = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard
            .get(
                "SELECT id FROM devices WHERE id = ?1 AND token = ?2",
                &[&id.to_string(), &token.to_string()],
            )
            .is_some()
    };
    if !known {
        return err(StatusCode::UNAUTHORIZED, "unknown device or bad token").into_response();
    }
    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute(
            "UPDATE devices SET last_seen = ?1 WHERE id = ?2",
            &[&now_iso(), &id],
        );
    }
    Json(json!({ "ok": true })).into_response()
}

// ─────────────────────────────────────────────────────────────────────────────
// clips
// ─────────────────────────────────────────────────────────────────────────────

/// Turn a clip row into the shape the dashboard expects.
fn decorate_clip(c: &Value) -> Value {
    let mut map = c.as_object().cloned().unwrap_or_default();
    let hashtags = parse_json(
        c.get("hashtags").and_then(|v| v.as_str()),
        Vec::<String>::new(),
    );
    map.insert("hashtags".into(), json!(hashtags));

    let base = clipforge_url();
    let url = c
        .get("file_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|p| format!("{base}/media/{p}"));
    let thumbnail = c
        .get("thumb_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|p| format!("{base}/media/{p}"));
    let subtitle = c
        .get("srt_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|p| format!("{base}/media/{p}"));

    map.insert("url".into(), url.map(Value::String).unwrap_or(Value::Null));
    map.insert(
        "thumbnailUrl".into(),
        thumbnail.map(Value::String).unwrap_or(Value::Null),
    );
    map.insert(
        "subtitleUrl".into(),
        subtitle.map(Value::String).unwrap_or(Value::Null),
    );
    Value::Object(map)
}

pub async fn list_clips(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let mut where_parts: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();
    for (key, column) in [("jobId", "job_id"), ("sourceId", "source_id"), ("kind", "kind")] {
        if let Some(value) = query.get(key) {
            where_parts.push(format!("{column} = ?"));
            params.push(value.clone());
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

    let guard = state.db.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let refs: Vec<&dyn rusqlite::ToSql> = params.iter().map(|p| p as &dyn rusqlite::ToSql).collect();
    let rows = guard.all(&sql, &refs);
    let items: Vec<Value> = rows.iter().map(decorate_clip).collect();
    Ok(Json(json!({ "items": items })))
}

pub async fn get_clip(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let clip = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get("SELECT * FROM clips WHERE id = ?1", &[&id])
    };
    match clip {
        Some(clip) => Json(decorate_clip(&clip)).into_response(),
        None => err(StatusCode::NOT_FOUND, "clip not found").into_response(),
    }
}

pub async fn patch_clip(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let clip = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get("SELECT * FROM clips WHERE id = ?1", &[&id])
    };
    let Some(clip) = clip else {
        return err(StatusCode::NOT_FOUND, "clip not found").into_response();
    };

    let title = body
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            clip.get("title")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string()
        });
    let caption = body
        .get("caption")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            clip.get("caption")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string()
        });
    let hashtags = match body.get("hashtags").and_then(|v| v.as_array()) {
        Some(list) => json!(list),
        None => json!(parse_json(
            clip.get("hashtags").and_then(|v| v.as_str()),
            Vec::<String>::new()
        )),
    };

    let updated = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute(
            "UPDATE clips SET title = ?1, caption = ?2, hashtags = ?3 WHERE id = ?4",
            &[
                &title,
                &caption,
                &hashtags.to_string(),
                &id,
            ],
        );
        guard.get("SELECT * FROM clips WHERE id = ?1", &[&id])
    };

    match updated {
        Some(clip) => Json(decorate_clip(&clip)).into_response(),
        None => err(StatusCode::NOT_FOUND, "clip not found").into_response(),
    }
}

pub async fn delete_clip(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let cfg = config();
    let clip = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get("SELECT * FROM clips WHERE id = ?1", &[&id])
    };
    if let Some(file_path) = clip
        .as_ref()
        .and_then(|c| c.get("file_path"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        let abs = cfg.paths.media.join(file_path);
        let _ = std::fs::remove_file(abs);
    }
    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute("DELETE FROM clips WHERE id = ?1", &[&id]);
    }
    Json(json!({ "ok": true })).into_response()
}

// ─────────────────────────────────────────────────────────────────────────────
// jobs
// ─────────────────────────────────────────────────────────────────────────────

pub async fn list_jobs(State(state): State<AppState>) -> ApiResult {
    let guard = state.db.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let rows = guard.all("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 200", &[]);
    Ok(Json(json!({ "items": rows })))
}

pub async fn get_job(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let (job, clips) = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        (
            guard.get("SELECT * FROM jobs WHERE id = ?1", &[&id]),
            guard.all(
                "SELECT * FROM clips WHERE job_id = ?1 ORDER BY created_at",
                &[&id],
            ),
        )
    };
    let Some(job) = job else {
        return err(StatusCode::NOT_FOUND, "job not found").into_response();
    };
    let mut map = job.as_object().cloned().unwrap_or_default();
    map.insert("clips".into(), json!(clips));
    Json(Value::Object(map)).into_response()
}

pub async fn create_job(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let source_id = body.get("sourceId").and_then(|v| v.as_str()).unwrap_or("");
    if source_id.is_empty() {
        return invalid_body("sourceId", "Required").into_response();
    }
    let mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("clips");
    if !["clips", "long", "both"].contains(&mode) {
        return invalid_body("mode", "Invalid enum value").into_response();
    }

    let source = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get(
            "SELECT id, status FROM sources WHERE id = ?1",
            &[&source_id.to_string()],
        )
    };
    let Some(source) = source else {
        return err(StatusCode::NOT_FOUND, "source not found").into_response();
    };
    let source_status = source.get("status").and_then(|v| v.as_str()).unwrap_or("");
    if source_status != "ready" {
        return err(
            StatusCode::CONFLICT,
            format!("source is {source_status}, not ready"),
        )
        .into_response();
    }

    let id = new_id("job");
    let now = now_iso();
    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute(
            "INSERT INTO jobs (id, source_id, status, mode, params, progress, stage, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            &[
                &id,
                &source_id.to_string(),
                &"queued",
                &mode,
                &body.to_string(),
                &rusqlite::types::Value::Integer(0),
                &"queued",
                &now,
                &now,
            ],
        );
    }

    let env = RunEnv {
        db: state.db.clone(),
        http: state.http.clone(),
    };
    let job_id = id.clone();
    state.queue.enqueue(&id, async move { run_job(env, job_id).await });

    let job = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get("SELECT * FROM jobs WHERE id = ?1", &[&id])
    };
    match job {
        Some(job) => (StatusCode::ACCEPTED, Json(job)).into_response(),
        None => err(StatusCode::INTERNAL_SERVER_ERROR, "job vanished").into_response(),
    }
}

pub async fn cancel_job(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let job = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get("SELECT * FROM jobs WHERE id = ?1", &[&id])
    };
    let Some(job) = job else {
        return err(StatusCode::NOT_FOUND, "job not found").into_response();
    };
    let status = job.get("status").and_then(|v| v.as_str()).unwrap_or("");
    if status != "queued" && status != "running" {
        return err(StatusCode::CONFLICT, format!("job is {status}")).into_response();
    }
    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute(
            "UPDATE jobs SET status = 'cancelled', stage = 'cancelled', updated_at = ?1 WHERE id = ?2",
            &[&now_iso(), &id],
        );
    }
    Json(json!({ "ok": true })).into_response()
}

// ─────────────────────────────────────────────────────────────────────────────
// sources
// ─────────────────────────────────────────────────────────────────────────────

pub async fn list_sources(State(state): State<AppState>) -> ApiResult {
    let guard = state.db.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let rows = guard.all("SELECT * FROM sources ORDER BY created_at DESC", &[]);
    Ok(Json(json!({ "items": rows })))
}

pub async fn get_source(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let row = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get("SELECT * FROM sources WHERE id = ?1", &[&id])
    };
    match row {
        Some(row) => Json(row).into_response(),
        None => err(StatusCode::NOT_FOUND, "source not found").into_response(),
    }
}

pub async fn create_source(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let cfg = config();
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("");
    if url.is_empty() || !(url.starts_with("http://") || url.starts_with("https://")) {
        return invalid_body("url", "Invalid url").into_response();
    }
    // The server is about to fetch this URL. A URL that points at a private,
    // loopback or cloud-metadata address is an SSRF attempt.
    if !super::security::url_is_fetchable(&url).await {
        return err(
            StatusCode::BAD_REQUEST,
            "that URL points at a private or local address — refusing to fetch it",
        )
        .into_response();
    }

    let id = new_id("src");
    let dir = cfg.paths.uploads.join(&id);
    let title = body
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            ingest::detect_platform(url)
                .unwrap_or_else(|| "Untitled source".to_string())
        });
    let platform = ingest::detect_platform(url);

    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute(
            "INSERT INTO sources (id, kind, url, title, platform, status, meta, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            &[
                &id,
                &"url",
                &url,
                &title,
                &platform.clone().unwrap_or_default(),
                &"fetching",
                &"{}",
                &now_iso(),
            ],
        );
    }

    match ingest::ingest_url(url, &dir).await {
        Ok(ingested) => {
            let info = probe(&ingested.file).await.ok();
            let row = {
                let guard = match state.db.lock() {
                    Ok(g) => g,
                    Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
                };
                guard.execute(
                    "UPDATE sources SET title = ?1, platform = ?2, duration_sec = ?3, width = ?4, height = ?5, fps = ?6, has_audio = ?7, file_path = ?8, status = 'ready' WHERE id = ?9",
                    &[
                        &body.get("title").and_then(|v| v.as_str()).unwrap_or(&ingested.title),
                        &ingested.platform.clone().unwrap_or_default(),
                        &rusqlite::types::Value::Real(info.as_ref().map(|i| i.duration_sec).unwrap_or(0.0)),
                        &rusqlite::types::Value::Integer(info.as_ref().map(|i| i.width).unwrap_or(0)),
                        &rusqlite::types::Value::Integer(info.as_ref().map(|i| i.height).unwrap_or(0)),
                        &rusqlite::types::Value::Real(info.as_ref().map(|i| i.fps).unwrap_or(0.0)),
                        &rusqlite::types::Value::Integer(info.as_ref().map(|i| i.has_audio as i64).unwrap_or(0)),
                        &ingested.file,
                        &id,
                    ],
                );
                guard.get("SELECT * FROM sources WHERE id = ?1", &[&id])
            };
            match row {
                Some(row) => Json(row).into_response(),
                None => err(StatusCode::INTERNAL_SERVER_ERROR, "source vanished").into_response(),
            }
        }
        Err(message) => {
            logger::error("sources", &format!("source {id} failed: {message}"));
            {
                let guard = match state.db.lock() {
                    Ok(g) => g,
                    Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
                };
                guard.execute(
                    "UPDATE sources SET status = 'failed', error = ?1 WHERE id = ?2",
                    &[&message, &id],
                );
            }
            (StatusCode::BAD_GATEWAY, Json(json!({ "error": message, "id": id }))).into_response()
        }
    }
}

pub async fn upload_source(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    body: Body,
) -> Response {
    let cfg = config();
    let id = new_id("src");
    let dir = cfg.paths.uploads.join(&id);
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }
    let original_name = query
        .get("name")
        .cloned()
        .unwrap_or_else(|| "upload.mp4".to_string());
    let ext = std::path::Path::new(&original_name)
        .extension()
        .map(|e| e.to_string_lossy().to_string())
        .filter(|e| !e.is_empty())
        .unwrap_or_else(|| "mp4".to_string());
    let tmp = dir.join(format!("raw.{ext}"));

    let bytes = match axum::body::to_bytes(body, 1024 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    if let Err(e) = std::fs::write(&tmp, &bytes) {
        return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }

    let ingested = match ingest::ingest_upload(
        &tmp.to_string_lossy(),
        &dir,
        Some(&original_name),
    ) {
        Ok(result) => result,
        Err(e) => {
            return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
        }
    };
    let _ = std::fs::remove_file(&tmp);
    let info = probe(&ingested.file).await.ok();

    let row = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute(
            "INSERT INTO sources (id, kind, url, title, platform, duration_sec, width, height, fps, has_audio, file_path, status, meta, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
            &[
                &id,
                &"upload",
                &rusqlite::types::Value::Null,
                &ingested.title,
                &rusqlite::types::Value::Null,
                &rusqlite::types::Value::Real(info.as_ref().map(|i| i.duration_sec).unwrap_or(0.0)),
                &rusqlite::types::Value::Integer(info.as_ref().map(|i| i.width).unwrap_or(0)),
                &rusqlite::types::Value::Integer(info.as_ref().map(|i| i.height).unwrap_or(0)),
                &rusqlite::types::Value::Real(info.as_ref().map(|i| i.fps).unwrap_or(0.0)),
                &rusqlite::types::Value::Integer(info.as_ref().map(|i| i.has_audio as i64).unwrap_or(0)),
                &ingested.file,
                &"ready",
                &"{}",
                &now_iso(),
            ],
        );
        guard.get("SELECT * FROM sources WHERE id = ?1", &[&id])
    };

    match row {
        Some(row) => Json(row).into_response(),
        None => err(StatusCode::INTERNAL_SERVER_ERROR, "source vanished").into_response(),
    }
}

pub async fn delete_source(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute("DELETE FROM sources WHERE id = ?1", &[&id]);
    }
    Json(json!({ "ok": true })).into_response()
}

// ─────────────────────────────────────────────────────────────────────────────
// publish
// ─────────────────────────────────────────────────────────────────────────────

pub async fn list_publish_queue(State(state): State<AppState>) -> ApiResult {
    let guard = state.db.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let rows = guard.all("SELECT * FROM publish_queue ORDER BY created_at DESC LIMIT 300", &[]);
    Ok(Json(json!({ "items": rows })))
}

pub async fn enqueue_publish(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let clip_id = body.get("clipId").and_then(|v| v.as_str()).unwrap_or("");
    let provider = body.get("provider").and_then(|v| v.as_str()).unwrap_or("");
    let integration_id = body.get("integrationId").and_then(|v| v.as_str()).unwrap_or("");
    if clip_id.is_empty() {
        return invalid_body("clipId", "Required").into_response();
    }
    if provider.is_empty() {
        return invalid_body("provider", "Required").into_response();
    }
    if integration_id.is_empty() {
        return invalid_body("integrationId", "Required").into_response();
    }
    let account = body.get("account").and_then(|v| v.as_str()).map(|s| s.to_string());
    let publish_at = body.get("publishAt").and_then(|v| v.as_str()).map(|s| s.to_string());

    let clip = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get(
            "SELECT id, title, caption, hashtags, file_path, kind FROM clips WHERE id = ?1",
            &[&clip_id.to_string()],
        )
    };
    // The clip only has to exist — the queue entry carries the provider.
    let Some(_clip) = clip else {
        return err(StatusCode::NOT_FOUND, "clip not found").into_response();
    };

    let id = new_id("pub");
    let now = now_iso();
    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.execute(
            "INSERT INTO publish_queue (id, clip_id, provider, integration_id, account, status, scheduled_at, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            &[
                &id,
                &clip_id.to_string(),
                &provider,
                &integration_id,
                &account.clone().unwrap_or_default(),
                &"queued",
                &publish_at.clone().unwrap_or_default(),
                &now,
                &now,
            ],
        );
    }

    // Deliver straight away unless the user scheduled it for later.
    let scheduled = publish_at.as_ref().map(|s| !s.is_empty()).unwrap_or(false);
    if !scheduled {
        deliver(&state, &id).await;
    }

    let row = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard.get("SELECT * FROM publish_queue WHERE id = ?1", &[&id])
    };
    match row {
        Some(row) => (StatusCode::ACCEPTED, Json(row)).into_response(),
        None => err(StatusCode::INTERNAL_SERVER_ERROR, "queue entry vanished").into_response(),
    }
}

/// Push a queued item to Postiz, falling back to the n8n webhook.
pub async fn deliver(state: &AppState, publish_id: &str) -> Option<Value> {
    let row = {
        let guard = state.db.lock().ok()?;
        guard.get("SELECT * FROM publish_queue WHERE id = ?1", &[&publish_id.to_string()])?
    };
    let clip_id = row.get("clip_id").and_then(|v| v.as_str()).unwrap_or_default().to_string();

    let clip = {
        let guard = state.db.lock().ok()?;
        guard.get(
            "SELECT id, title, caption, hashtags, file_path, kind FROM clips WHERE id = ?1",
            &[&clip_id],
        )
    };
    let Some(clip) = clip else {
        {
            let guard = state.db.lock().ok()?;
            guard.execute(
                "UPDATE publish_queue SET status = 'failed', error = 'clip missing', updated_at = ?1 WHERE id = ?2",
                &[&now_iso(), &publish_id.to_string()],
            );
        }
        return None;
    };

    let provider = row.get("provider").and_then(|v| v.as_str()).unwrap_or_default();
    let integration_id = row.get("integration_id").and_then(|v| v.as_str()).unwrap_or_default();
    let account = row.get("account").and_then(|v| v.as_str());
    let scheduled_at = row.get("scheduled_at").and_then(|v| v.as_str());

    let request = publish_request(&clip, provider, integration_id, account, scheduled_at);

    {
        let guard = state.db.lock().ok()?;
        guard.execute(
            "UPDATE publish_queue SET status = 'sending', attempts = attempts + 1, updated_at = ?1 WHERE id = ?2",
            &[&now_iso(), &publish_id.to_string()],
        );
    }

    let postiz_status = PostizIntegration::check(&state.http).await;
    let mut result = if postiz_status
        .get("enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        PostizIntegration::publish(&state.http, &request).await
    } else {
        super::integrations::PublishResult {
            ok: false,
            error: postiz_status
                .get("detail")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            ..Default::default()
        }
    };

    if !result.ok {
        let n8n_status = N8nIntegration::check(&state.http).await;
        if n8n_status
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            let via_n8n = N8nIntegration::publish(&state.http, &request).await;
            if via_n8n.ok {
                result = via_n8n;
            } else {
                result.error = Some(format!(
                    "{} | n8n: {}",
                    result.error.unwrap_or_default(),
                    via_n8n.error.unwrap_or_default()
                ));
            }
        }
    }

    {
        let guard = state.db.lock().ok()?;
        if result.ok {
            guard.execute(
                "UPDATE publish_queue SET status = 'published', published_at = ?1, remote_id = ?2, remote_url = ?3, error = NULL, updated_at = ?4 WHERE id = ?5",
                &[
                    &now_iso(),
                    &result.remote_id.clone().unwrap_or_default(),
                    &result.remote_url.clone().unwrap_or_default(),
                    &now_iso(),
                    &publish_id.to_string(),
                ],
            );
            guard.execute(
                "UPDATE clips SET published = 1 WHERE id = ?1",
                &[&clip_id],
            );
            logger::info("publish", &format!("published clip {clip_id} to {provider}"));
        } else {
            guard.execute(
                "UPDATE publish_queue SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
                &[
                    &result.error.clone().unwrap_or_else(|| "unknown".into()),
                    &now_iso(),
                    &publish_id.to_string(),
                ],
            );
            logger::warn("publish", &format!("publish {publish_id} failed"));
        }
        guard.get("SELECT * FROM publish_queue WHERE id = ?1", &[&publish_id.to_string()])
    }
}

pub async fn retry_publish(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let exists = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        guard
            .get("SELECT id FROM publish_queue WHERE id = ?1", &[&id])
            .is_some()
    };
    if !exists {
        return err(StatusCode::NOT_FOUND, "publish entry not found").into_response();
    }
    match deliver(&state, &id).await {
        Some(row) => Json(row).into_response(),
        None => err(StatusCode::INTERNAL_SERVER_ERROR, "publish failed").into_response(),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// integrations
// ─────────────────────────────────────────────────────────────────────────────

pub async fn list_integrations(State(state): State<AppState>) -> ApiResult {
    let cfg = config();
    let (postiz, n8n, engines_list) = tokio::join!(
        PostizIntegration::check(&state.http),
        N8nIntegration::check(&state.http),
        engines::list_engines()
    );

    let mut postiz_map = postiz.as_object().cloned().unwrap_or_default();
    postiz_map.insert(
        "configured".into(),
        json!(!cfg.postiz.agent_api_key.is_empty() || !cfg.postiz.api_key.is_empty()),
    );
    postiz_map.insert("url".into(), json!(cfg.postiz.url));

    let mut n8n_map = n8n.as_object().cloned().unwrap_or_default();
    n8n_map.insert(
        "configured".into(),
        json!(!cfg.n8n.api_key.is_empty() || !cfg.n8n.webhook_url.is_empty()),
    );
    n8n_map.insert("url".into(), json!(cfg.n8n.url));
    n8n_map.insert("hasWebhook".into(), json!(!cfg.n8n.webhook_url.is_empty()));

    Ok(Json(json!({
        "integrations": [Value::Object(postiz_map), Value::Object(n8n_map)],
        "engines": engines_list,
    })))
}

pub async fn list_n8n_workflows(State(state): State<AppState>) -> Response {
    match N8nIntegration::list_workflows(&state.http).await {
        Ok(items) => Json(json!({ "items": items })).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
}

/// The publish request shape, used by the tests.
pub fn publish_request_stub() -> PublishRequest {
    PublishRequest {
        clip_id: "clip_test".into(),
        file_url: "http://localhost:4318/media/x.mp4".into(),
        title: "t".into(),
        caption: "c".into(),
        hashtags: vec!["a".into()],
        target: PublishTarget {
            provider: "tiktok".into(),
            integration_id: "x".into(),
            account: None,
        },
        publish_at: None,
        kind: None,
    }
}
