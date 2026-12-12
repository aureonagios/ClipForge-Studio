//! The workflow engine's HTTP server.
//!
//! It listens on port 5678 — n8n's own port — and answers the same
//! `/api/v1` endpoints the dashboard's n8n integration already calls, plus
//! `/webhook/<path>` for production webhooks. That is what lets the existing
//! TypeScript `N8nIntegration` adapter talk to this server unchanged.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use clipforge_wf::engine::{self, Engine};
use clipforge_wf::model::{Item, RunStatus, Workflow};
use clipforge_wf::nodes::PauseRequest;
use clipforge_wf::store::Store;

#[derive(Clone)]
struct AppState {
    store: Arc<Mutex<Store>>,
    engine: Engine,
    api_key: Option<String>,
    /// When set, `/webhook/<path>` only answers callers that present it.
    webhook_secret: Option<String>,
}

type ApiResult = Result<Json<Value>, (StatusCode, Json<Value>)>;

fn err(status: StatusCode, message: impl Into<String>) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": message.into() })))
}

/// Reject requests that do not carry the configured API key.
///
/// n8n protects `/api/v1` with `X-N8N-API-KEY`; the dashboard's integration
/// already sends that header, so the same check works here.
async fn require_api_key(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    if let Some(expected) = state.api_key.as_ref() {
        let provided = headers
            .get("X-N8N-API-KEY")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        if provided != expected {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid api key" })),
            )
                .into_response();
        }
    }
    next.run(request).await
}

/// Reject webhook calls that do not carry the shared secret.
///
/// n8n leaves production webhooks public, and so do we by default — a
/// workflow you published on purpose has to stay reachable. But ClipForge's
/// own clip-ready webhook only ever needs to be reachable by ClipForge, so
/// when `CLIPFORGE_WF_WEBHOOK_SECRET` is set the header has to match. The
/// secret is compared in constant time.
async fn require_webhook_secret(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    if let Some(expected) = state.webhook_secret.as_ref() {
        let provided = headers
            .get("X-Clipforge-Webhook-Secret")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        if !clipforge_wf::api::security::secrets_match(provided, expected) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid webhook secret" })),
            )
                .into_response();
        }
    }
    next.run(request).await
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let port: u16 = std::env::var("CLIPFORGE_WF_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(5678);
    let db_path = std::env::var("CLIPFORGE_WF_DB")
        .unwrap_or_else(|_| default_db_path().to_string_lossy().to_string());
    if let Some(parent) = FsPath::new(&db_path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let mut engine = Engine::default();
    engine.wait_scale = std::env::var("CLIPFORGE_WF_WAIT_SCALE")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(1.0);
    engine.max_wait_ms = std::env::var("CLIPFORGE_WF_MAX_WAIT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(300_000);
    engine.form_autofill = std::env::var("CLIPFORGE_WF_FORM_AUTOFILL")
        .ok()
        .and_then(|v| serde_json::from_str::<Value>(&v).ok());

    let store = Store::open(&db_path)?;
    let state = AppState {
        store: Arc::new(Mutex::new(store)),
        engine,
        api_key: std::env::var("CLIPFORGE_WF_API_KEY")
            .ok()
            .filter(|v| !v.is_empty()),
        webhook_secret: std::env::var("CLIPFORGE_WF_WEBHOOK_SECRET")
            .ok()
            .filter(|v| !v.is_empty()),
    };

    seed_workflows(&state);

    // The API-key guard covers `/api/v1` only — n8n's webhooks are public,
    // and `/healthz` has to answer a liveness probe without a key.
    let api = Router::new()
        .route("/api/v1/workflows", get(list_workflows).post(create_workflow))
        .route(
            "/api/v1/workflows/:id",
            get(get_workflow).put(update_workflow).patch(update_workflow).delete(delete_workflow),
        )
        .route("/api/v1/workflows/:id/activate", post(activate_workflow))
        .route("/api/v1/workflows/:id/deactivate", post(deactivate_workflow))
        .route("/api/v1/workflows/:id/execute", post(execute_workflow))
        .route("/api/v1/executions", get(list_executions))
        .route("/api/v1/executions/:id", get(get_execution))
        .route("/api/v1/forms/:form_id/submit", post(submit_form))
        .layer(middleware::from_fn_with_state(state.clone(), require_api_key));

    let public = Router::new().route("/healthz", get(healthz));

    // The webhook keeps n8n's public semantics unless a secret is configured.
    let webhook = Router::new()
        .route("/webhook/:path", post(webhook_post).get(webhook_get))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_webhook_secret,
        ));

    let app = api.merge(public).merge(webhook).with_state(state);

    let addr = format!("0.0.0.0:{port}");
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("clipforge workflow engine listening on http://{addr}");
    axum::serve(listener, app).await?;
    Ok(())
}

fn default_db_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../data")
        .join("clipforge-wf.db")
}

/// Load the workflows that ship with ClipForge, once, on an empty database.
fn seed_workflows(state: &AppState) {
    let dir = std::env::var("CLIPFORGE_WF_WORKFLOWS_DIR").map(PathBuf::from).unwrap_or_else(|_| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../integrations/n8n/workflows")
    });

    let mut guard = match state.store.lock() {
        Ok(g) => g,
        Err(e) => {
            tracing::error!("store lock poisoned: {e}");
            return;
        }
    };
    if !guard.is_empty().unwrap_or(false) {
        return;
    }
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) => {
            tracing::warn!("no workflow directory at {}: {e}", dir.display());
            return;
        }
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let raw = match std::fs::read_to_string(&path) {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("could not read {}: {e}", path.display());
                continue;
            }
        };
        let mut workflow: Workflow = match serde_json::from_str(&raw) {
            Ok(w) => w,
            Err(e) => {
                tracing::warn!("could not parse {}: {e}", path.display());
                continue;
            }
        };
        // The shipped workflows are inactive in n8n's own format; activating
        // them here is what makes their webhooks answer.
        workflow.active = true;
        match guard.save_workflow(&workflow) {
            Ok(id) => {
                sync_webhooks(&mut guard, &workflow, &id);
                tracing::info!("seeded workflow `{}` ({id})", workflow.name);
            }
            Err(e) => tracing::error!("could not save workflow: {e}"),
        }
    }
}

/// Register or remove a workflow's webhooks, matching its active state.
fn sync_webhooks(store: &mut Store, workflow: &Workflow, id: &str) {
    for (method, path) in engine::webhook_paths(workflow) {
        let _ = store.register_webhook(&method, &path, id);
    }
}

async fn healthz() -> Json<Value> {
    Json(json!({ "status": "ok", "service": "clipforge-workflow-engine" }))
}

async fn list_workflows(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(100);
    let guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let data = guard
        .list_workflows(limit)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!({ "data": data, "nextCursor": Value::Null })))
}

async fn create_workflow(State(state): State<AppState>, Json(body): Json<Value>) -> ApiResult {
    let mut workflow: Workflow = serde_json::from_value(body)
        .map_err(|e| err(StatusCode::BAD_REQUEST, format!("invalid workflow: {e}")))?;
    if workflow.name.trim().is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "workflow needs a name"));
    }
    workflow.id = String::new();
    let mut guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let id = guard
        .save_workflow(&workflow)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    sync_webhooks(&mut guard, &workflow, &id);
    let stored = guard
        .get_workflow(&id)
        .ok()
        .flatten()
        .unwrap_or(workflow);
    Ok(Json(json!(stored)))
}

async fn get_workflow(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
    let guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let workflow = guard
        .get_workflow(&id)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "workflow not found"))?;
    Ok(Json(json!(workflow)))
}

async fn update_workflow(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult {
    let mut workflow: Workflow = serde_json::from_value(body)
        .map_err(|e| err(StatusCode::BAD_REQUEST, format!("invalid workflow: {e}")))?;
    workflow.id = id.clone();
    let mut guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let id = guard
        .save_workflow(&workflow)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    sync_webhooks(&mut guard, &workflow, &id);
    let stored = guard
        .get_workflow(&id)
        .ok()
        .flatten()
        .unwrap_or(workflow);
    Ok(Json(json!(stored)))
}

async fn delete_workflow(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
    let guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let removed = guard
        .delete_workflow(&id)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if removed {
        Ok(Json(json!({ "success": true })))
    } else {
        Err(err(StatusCode::NOT_FOUND, "workflow not found"))
    }
}

async fn activate_workflow(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
    let mut guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let workflow = guard
        .get_workflow(&id)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "workflow not found"))?;
    guard
        .set_active(&id, true)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    sync_webhooks(&mut guard, &workflow, &id);
    Ok(Json(json!({ "id": id, "active": true })))
}

async fn deactivate_workflow(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
    let guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    guard
        .set_active(&id, false)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!({ "id": id, "active": false })))
}

async fn list_executions(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(100);
    let guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let data = guard
        .list_executions(limit)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!({ "data": data, "nextCursor": Value::Null })))
}

async fn get_execution(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
    let guard = state.store.lock().map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let execution = guard
        .get_execution(&id)
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "execution not found"))?;
    Ok(Json(execution))
}

/// Run a workflow on demand.
async fn execute_workflow(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let workflow = {
        let guard = state
            .store
            .lock()
            .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        guard
            .get_workflow(&id)
            .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
            .ok_or_else(|| err(StatusCode::NOT_FOUND, "workflow not found"))?
    };
    let payload = body.map(|Json(b)| b).unwrap_or_else(|| json!({}));
    let execution = run_workflow(&state, &workflow, payload, "manual").await?;
    Ok(Json(json!(execution)))
}

/// `POST /webhook/<path>` — the production webhook the dashboard posts clips to.
async fn webhook_post(
    State(state): State<AppState>,
    Path(path): Path<String>,
    Json(payload): Json<Value>,
) -> Response {
    let workflow = {
        let guard = match state.store.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        let workflow_id = match guard.find_webhook("POST", &path) {
            Ok(Some(id)) => id,
            Ok(None) => return err(StatusCode::NOT_FOUND, format!("no webhook for `{path}`")).into_response(),
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        match guard.get_workflow(&workflow_id) {
            Ok(Some(w)) => w,
            Ok(None) => return err(StatusCode::NOT_FOUND, "workflow not found").into_response(),
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        }
    };

    match run_workflow(&state, &workflow, payload, "webhook").await {
        Ok(execution) => {
            // n8n answers a production webhook with `{ executionId }`.
            (StatusCode::OK, Json(json!({ "executionId": execution["id"], "workflowId": execution["workflowId"] })))
                .into_response()
        }
        Err(e) => e.into_response(),
    }
}

async fn webhook_get(
    State(state): State<AppState>,
    Path(path): Path<String>,
) -> Response {
    let workflow = {
        let guard = match state.store.lock() {
            Ok(g) => g,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        let workflow_id = match guard.find_webhook("GET", &path) {
            Ok(Some(id)) => id,
            Ok(None) => return err(StatusCode::NOT_FOUND, format!("no webhook for `{path}`")).into_response(),
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        match guard.get_workflow(&workflow_id) {
            Ok(Some(w)) => w,
            Ok(None) => return err(StatusCode::NOT_FOUND, "workflow not found").into_response(),
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        }
    };
    match run_workflow(&state, &workflow, json!({}), "webhook").await {
        Ok(execution) => {
            (StatusCode::OK, Json(json!({ "executionId": execution["id"] }))).into_response()
        }
        Err(e) => e.into_response(),
    }
}

/// Submit a form and resume the run that is waiting for it.
async fn submit_form(
    State(state): State<AppState>,
    Path(form_id): Path<String>,
    Json(fields): Json<Value>,
) -> ApiResult {
    // Find the execution that is waiting for this form.
    let (execution, workflow) = {
        let guard = state
            .store
            .lock()
            .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let executions = guard
            .list_executions(200)
            .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let mut found = None;
        for candidate in executions {
            let paused = candidate
                .get("data")
                .and_then(|d| d.get("pause"))
                .and_then(|p| p.get("formId"))
                .and_then(|v| v.as_str());
            if paused == Some(form_id.as_str()) {
                let workflow_id = candidate
                    .get("workflowId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let workflow = guard
                    .get_workflow(&workflow_id)
                    .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                found = Some((candidate, workflow));
                break;
            }
        }
        found.ok_or_else(|| err(StatusCode::NOT_FOUND, "no run is waiting for that form"))?
    };

    let workflow = workflow.ok_or_else(|| err(StatusCode::NOT_FOUND, "workflow not found"))?;
    let pause = execution
        .get("data")
        .and_then(|d| d.get("pause"))
        .cloned()
        .ok_or_else(|| err(StatusCode::CONFLICT, "execution is not waiting"))?;
    let node = pause
        .get("node")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let items: Vec<Item> = pause
        .get("items")
        .and_then(|v| v.as_array())
        .map(|list| {
            list.iter()
                .map(|raw| Item {
                    json: raw.clone(),
                })
                .collect()
        })
        .unwrap_or_default();

    let merged = engine::apply_form_response(&items, &fields);
    let result = engine::execute_from(&state.engine, &workflow, &node, merged, 0, true).await;
    let execution_id = execution
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    persist(&state, &execution_id, &workflow, &result, "manual").await;
    Ok(Json(json!({
        "executionId": execution_id,
        "status": result.status.map(|s| serde_json::to_string(&s).unwrap_or_default().trim_matches('"').to_string()),
        "steps": result.steps,
    })))
}

/// Execute a workflow and record the run.
async fn run_workflow(
    state: &AppState,
    workflow: &Workflow,
    payload: Value,
    mode: &str,
) -> Result<Value, (StatusCode, Json<Value>)> {
    let workflow_id = {
        let guard = state
            .store
            .lock()
            .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        // The stored copy is the source of truth (it has the id).
        guard
            .get_workflow_by_name(&workflow.name)
            .ok()
            .flatten()
            .map(|w| w.id.clone())
            .unwrap_or_else(|| workflow.id.clone())
    };

    let seed = vec![Item::new(payload)];
    let started_at = chrono::Utc::now().to_rfc3339();
    let result = engine::execute(&state.engine, workflow, seed, 0).await;
    let execution_id = format!("exec_{}", uuid::Uuid::new_v4().simple());
    let payload = persist(&state, &execution_id, workflow, &result, mode).await;
    Ok(json!({
        "id": execution_id,
        "workflowId": workflow_id,
        "workflowName": workflow.name,
        "mode": mode,
        "startedAt": started_at,
        "status": result.status.map(|s| serde_json::to_string(&s).unwrap_or_default().trim_matches('"').to_string()),
        "data": payload,
    }))
}

/// Write the run to the database.
async fn persist(
    state: &AppState,
    execution_id: &str,
    workflow: &Workflow,
    result: &engine::RunResult,
    mode: &str,
) -> Value {
    let steps = serde_json::to_value(&result.steps).unwrap_or_else(|_| json!([]));
    let pause_value = result.pause.as_ref().map(pause_to_value);
    let data = json!({
        "steps": steps,
        "pause": pause_value,
        "finalItems": result.final_items.iter().map(|i| i.json.clone()).collect::<Vec<_>>(),
    });
    let status = result.status.unwrap_or(RunStatus::Error);
    let stopped_at = chrono::Utc::now().to_rfc3339();
    if let Ok(mut guard) = state.store.lock() {
        let _ = guard.save_execution(
            execution_id,
            &workflow.id,
            &workflow.name,
            status,
            mode,
            &stopped_at,
            Some(&stopped_at),
            result.error.as_deref(),
            &data,
        );
    }
    data
}

fn pause_to_value(pause: &PauseRequest) -> Value {
    json!({
        "node": pause.node,
        "formId": pause.form_id,
        "items": pause.items.iter().map(|i| i.json.clone()).collect::<Vec<_>>(),
    })
}

/// A tiny helper so the binary can be used as a library in the tests.
#[allow(dead_code)]
fn timeout(ms: u64) -> Duration {
    Duration::from_millis(ms)
}
