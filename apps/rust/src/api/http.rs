//! The HTTP application — a port of `apps/api/src/app.ts`.

use std::path::Path;

use axum::extract::Request;
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_CREDENTIALS, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, VARY,
};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::Router;
use tower_http::services::{ServeDir, ServeFile};

use super::config::config;
use super::routes::{self, AppState};
use super::security;

/// True when the Origin header points at the same host:port we serve on.
fn same_host(origin: &str, host: Option<&str>) -> bool {
    let Some(host) = host else {
        return false;
    };
    // Compare `scheme://host:port` with the request's own Host header.
    let origin_host = origin
        .split_once("://")
        .map(|(_, rest)| rest.split('/').next().unwrap_or(rest))
        .unwrap_or(origin);
    origin_host == host
}

/// CORS, handled explicitly so that same-origin requests always pass.
async fn cors(request: Request, next: Next) -> Response {
    let cfg = config();
    let origin = request
        .headers()
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let host = request
        .headers()
        .get("host")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let is_options = request.method() == Method::OPTIONS;
    // What the browser says it is about to send. It is echoed back, so a new
    // request header never has to be taught to the server — without this, a
    // cross-origin dashboard cannot send the API key at all, because the
    // preflight would not allow it.
    let requested_headers = request
        .headers()
        .get("access-control-request-headers")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let mut response = if is_options {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };

    if let Some(origin) = origin.as_ref() {
        let allowed = cfg
            .http
            .cors_origins
            .iter()
            .any(|o| o == "*" || o == origin)
            || same_host(origin, host.as_deref());

        if allowed {
            let headers = response.headers_mut();
            if let Ok(value) = HeaderValue::from_str(origin) {
                headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, value);
            }
            headers.insert(
                ACCESS_CONTROL_ALLOW_CREDENTIALS,
                HeaderValue::from_static("true"),
            );
            headers.insert(
                ACCESS_CONTROL_ALLOW_HEADERS,
                requested_headers
                    .as_deref()
                    .and_then(|h| HeaderValue::from_str(h).ok())
                    .unwrap_or_else(|| {
                        HeaderValue::from_static(
                            "Content-Type, Authorization, X-Clipforge-Key, X-Device-Token",
                        )
                    }),
            );
            headers.insert(
                ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST, PATCH, PUT, DELETE, OPTIONS"),
            );
            headers.insert(VARY, HeaderValue::from_static("Origin"));
        }
    }

    response
}

/// The HTTP client every outbound call shares.
pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .unwrap_or_default()
}

/// Build the application.
pub fn create_app(state: AppState) -> Router {
    let cfg = config();

    // The API half — every route here is behind the security guard.
    let api = Router::new()
        .route("/api/health", get(routes::health))
        .route("/api/auth/status", get(routes::auth_status))
        .route("/api/auth/login", post(routes::auth_login))
        .route("/api/auth/logout", post(routes::auth_logout))
        .route("/api/auth/me", get(routes::auth_me))
        .route("/api/auth/providers", get(routes::auth_providers))
        .route("/api/auth/register", post(routes::auth_register))
        .route("/api/auth/signin", post(routes::auth_signin))
        .route("/api/auth/google/start", get(routes::auth_google_start))
        .route("/api/auth/google/callback", get(routes::auth_google_callback))
        .route("/api/status", get(routes::status))
        .route(
            "/api/devices",
            get(routes::list_devices).post(routes::register_device),
        )
        .route("/api/devices/:id/heartbeat", post(routes::device_heartbeat))
        .route(
            "/api/clips",
            get(routes::list_clips),
        )
        .route(
            "/api/clips/:id",
            get(routes::get_clip)
                .patch(routes::patch_clip)
                .delete(routes::delete_clip),
        )
        .route("/api/jobs", get(routes::list_jobs).post(routes::create_job))
        .route("/api/jobs/:id", get(routes::get_job))
        .route("/api/jobs/:id/cancel", post(routes::cancel_job))
        .route(
            "/api/sources",
            get(routes::list_sources).post(routes::create_source),
        )
        .route("/api/sources/upload", post(routes::upload_source))
        .route("/api/sources/:id", get(routes::get_source).delete(routes::delete_source))
        .route(
            "/api/publish/queue",
            get(routes::list_publish_queue).post(routes::enqueue_publish),
        )
        .route("/api/publish/queue/:id/retry", post(routes::retry_publish))
        .route("/api/integrations", get(routes::list_integrations))
        .route(
            "/api/integrations/n8n/workflows",
            get(routes::list_n8n_workflows),
        )
        // The agent, and the whole system in one view.
        .route("/api/chat", post(routes::chat))
        .route(
            "/api/agent/tasks",
            get(routes::list_agent_tasks).post(routes::create_agent_task),
        )
        .route("/api/agent/tasks/:id/run", post(routes::run_agent_task))
        .route("/api/system", get(routes::system))
        // The channels a person publishes to, and the accounts behind them.
        .route("/api/social/providers", get(routes::social_providers))
        .route(
            "/api/social/accounts",
            get(routes::social_accounts).post(routes::social_add_account),
        )
        .route("/api/social/accounts/:id", delete(routes::social_delete_account))
        .route("/api/social/sync", post(routes::social_sync))
        .route("/api/social/connect/:provider", get(routes::social_connect))
        .route(
            "/api/social/reconnect/:provider/:account",
            get(routes::social_reconnect),
        )
        .route("/api/social/defaults", get(routes::social_defaults))
        // The guard runs only on the API routes: the dashboard and the media
        // files stay reachable, because a <video> tag cannot carry a header.
        .layer(axum::middleware::from_fn_with_state(state.clone(), security::guard));

    // Rendered media.
    let media_dir = cfg.paths.media.clone();
    let mut app = api.merge(Router::new());
    app = app.nest_service("/media", ServeDir::new(&media_dir));

    // Serve the built dashboard from the same origin when it exists — this is
    // what the desktop and Android shells load.
    let dashboard_dist = cfg.paths.repo_root.join("apps/dashboard/dist");
    if dashboard_dist.exists() {
        let index = dashboard_dist.join("index.html");
        app = app.fallback_service(
            ServeDir::new(&dashboard_dist).fallback(ServeFile::new(index)),
        );
    }

    app.layer(axum::middleware::from_fn(cors))
        .layer(axum::extract::DefaultBodyLimit::max(512 * 1024 * 1024))
        .with_state(state)
}

/// Whether a path exists on disk — used by the smoke tests.
pub fn exists(path: &Path) -> bool {
    path.exists()
}
