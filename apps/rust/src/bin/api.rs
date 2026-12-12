//! The ClipForge API server — the Rust twin of `apps/api/src/index.ts`.

use std::sync::{Arc, Mutex};
use std::time::Instant;

use clipforge_wf::api::config::config;
use clipforge_wf::api::db::Db;
use clipforge_wf::api::http::{client, create_app};
use clipforge_wf::api::logger;
use clipforge_wf::api::queue::JobQueue;
use clipforge_wf::api::routes::AppState;
use clipforge_wf::api::scheduler;
use clipforge_wf::api::security::RateLimiter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    logger::set_level(&std::env::var("CLIPFORGE_LOG_LEVEL").unwrap_or_else(|_| "info".into()));

    let cfg = config();
    for dir in [
        &cfg.paths.data,
        &cfg.paths.media,
        &cfg.paths.jobs,
        &cfg.paths.uploads,
    ] {
        let _ = std::fs::create_dir_all(dir);
    }

    let db = Arc::new(Mutex::new(Db::open()?));
    let queue = JobQueue::new(cfg.concurrency);
    let limiter = Arc::new(RateLimiter::new(
        cfg.security.rate_limit_per_minute,
        std::time::Duration::from_secs(60),
    ));
    let state = AppState {
        db,
        queue,
        http: client(),
        started_at: Instant::now(),
        limiter,
    };
    let app = create_app(state.clone());

    // The publishing scheduler — the backend behind a scheduled post.
    scheduler::spawn(state.clone());

    // The agent's own runner — it picks up the tasks that are due.
    clipforge_wf::api::agent::spawn_task_runner(state.clone());

    // The social sync — it pulls every person's connected channels back in.
    clipforge_wf::api::social::spawn(state.clone());

    let addr = format!("{}:{}", cfg.host, cfg.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    logger::info(
        "clipforge",
        &format!("ClipForge Studio API listening on http://{addr}"),
    );
    logger::info(
        "clipforge",
        &format!("data directory: {}", cfg.paths.data.display()),
    );

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    logger::info("clipforge", "shutdown signal received — closing");
}
