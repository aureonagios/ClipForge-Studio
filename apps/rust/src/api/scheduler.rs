//! The publishing scheduler — ClipForge's own backend for scheduled posts.
//!
//! ~POST /api/publish/queue~ with a ~publishAt~ in the future inserts a row and
//! stops there. Without a scheduler behind it, that row would sit in the
//! queue forever and the post would never go out. This module is that
//! missing piece: a background task inside the API that claims the rows that
//! are due and delivers them.
//!
//! It deliberately uses only the columns the TypeScript API already has, so
//! the SQLite schema stays byte-for-byte identical:
//!
//! * ~status~       — 'queued' → 'sending' → 'published' | 'failed'
//! * ~scheduled_at~ — when the user asked for it; never overwritten
//! * ~updated_at~   — on a failure this holds *when the next attempt is due*,
//!                   which is how the backoff is kept without a new column
//! * ~attempts~     — how many times we have tried

use std::time::Duration;

use super::config::config;
use super::logger;
use super::routes::{self, AppState};

/// Parse an ISO-8601 timestamp into epoch milliseconds.
pub fn parse_iso_ms(ts: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// Now, in epoch milliseconds.
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// A timestamp in the API's own format — ~2026-01-01T00:00:00.000Z~.
pub fn iso_from_ms(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(|| chrono::Utc::now())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// How long to wait before the next attempt.
///
/// The first retry waits ~base~; every attempt after that doubles it, up to
/// the cap.
pub fn backoff_ms(attempts: u32, base_ms: u64, cap_ms: u64) -> u64 {
    let base = base_ms.max(1);
    let cap = cap_ms.max(base);
    let shift = attempts.saturating_sub(1).min(20);
    base.saturating_mul(1u64 << shift).min(cap)
}

/// Whether a queue row is due right now.
///
/// * only 'queued' rows are due — anything else is in flight or finished
/// * a ~scheduled_at~ in the future means the user asked for later
/// * an ~updated_at~ in the future means a retry is still waiting out its
///   backoff
pub fn is_due(
    status: &str,
    scheduled_at: Option<&str>,
    updated_at: Option<&str>,
    now: i64,
) -> bool {
    if status != "queued" {
        return false;
    }
    if let Some(at) = scheduled_at.and_then(parse_iso_ms) {
        if at > now {
            return false;
        }
    }
    if let Some(at) = updated_at.and_then(parse_iso_ms) {
        if at > now {
            return false;
        }
    }
    true
}

/// A row in the publish queue, as the scheduler sees it.
#[derive(Debug, Clone)]
pub struct QueueRow {
    pub id: String,
    pub status: String,
    pub scheduled_at: Option<String>,
    pub updated_at: Option<String>,
    pub attempts: u32,
}

/// The rows that are due, oldest schedule first.
pub fn due_rows(state: &AppState, now: i64, batch: usize) -> Vec<QueueRow> {
    let rows = {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        guard.all(
            "SELECT id, status, scheduled_at, updated_at, attempts FROM publish_queue \
             WHERE status = 'queued' ORDER BY COALESCE(scheduled_at, created_at) ASC LIMIT 300",
            &[],
        )
    };

    rows.into_iter()
        .filter_map(|row| {
            let id = row.get("id")?.as_str()?.to_string();
            let status = row.get("status")?.as_str()?.to_string();
            let scheduled_at = row
                .get("scheduled_at")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let updated_at = row
                .get("updated_at")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let attempts = row.get("attempts").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            if !is_due(
                &status,
                scheduled_at.as_deref(),
                updated_at.as_deref(),
                now,
            ) {
                return None;
            }
            Some(QueueRow {
                id,
                status,
                scheduled_at,
                updated_at,
                attempts,
            })
        })
        .take(batch)
        .collect()
}

/// Take ownership of a row so that no two workers deliver it.
///
/// The UPDATE is guarded by the row's current status, so only the caller
/// that actually moves it out of 'queued' wins.
pub fn claim(state: &AppState, id: &str, now_iso: &str) -> bool {
    let guard = match state.db.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    let id = id.to_string();
    let changed = guard.execute_count(
        "UPDATE publish_queue SET status = 'sending', attempts = attempts + 1, updated_at = ?1 \
         WHERE id = ?2 AND status = 'queued'",
        &[&now_iso.to_string(), &id],
    );
    changed == 1
}

/// Deliver every row that is due, right now. Returns how many went out.
pub async fn tick(state: &AppState) -> usize {
    let cfg = config();
    let now = now_ms();
    let rows = due_rows(state, now, cfg.scheduler.batch);
    let mut delivered = 0usize;

    for row in rows {
        if !claim(state, &row.id, &iso_from_ms(now)) {
            // Another worker got there first.
            continue;
        }

        let Some(result) = routes::deliver(state, &row.id).await else {
            logger::warn("scheduler", &format!("publish {} vanished", row.id));
            continue;
        };

        let status = result
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        if status == "failed" {
            let attempts = result.get("attempts").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            let error = result
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown")
                .to_string();
            if attempts < cfg.scheduler.max_attempts {
                let delay = backoff_ms(
                    attempts,
                    cfg.scheduler.backoff_base_ms,
                    cfg.scheduler.backoff_cap_ms,
                );
                let next = iso_from_ms(now_ms() + delay as i64);
                // 'updated_at' becomes the moment the next attempt is due.
                if let Ok(guard) = state.db.lock() {
                    let id = row.id.clone();
                    guard.execute(
                        "UPDATE publish_queue SET status = 'queued', error = ?1, updated_at = ?2 \
                         WHERE id = ?3",
                        &[&error, &next, &id],
                    );
                }
                logger::warn(
                    "scheduler",
                    &format!("publish {} failed ({error}) — retrying in {delay} ms", row.id),
                );
            } else {
                logger::warn(
                    "scheduler",
                    &format!(
                        "publish {} failed after {attempts} attempt(s) — giving up",
                        row.id
                    ),
                );
            }
            continue;
        }

        delivered += 1;
        logger::info("scheduler", &format!("published {}", row.id));
    }

    delivered
}

/// Start the scheduler loop.
pub fn spawn(state: AppState) {
    let cfg = config();
    if !cfg.scheduler.enabled {
        logger::info(
            "scheduler",
            "disabled (CLIPFORGE_SCHEDULER_ENABLED=false)",
        );
        return;
    }
    let interval = Duration::from_millis(cfg.scheduler.interval_ms);
    logger::info(
        "scheduler",
        &format!(
            "publishing scheduler running — checking every {} ms",
            cfg.scheduler.interval_ms
        ),
    );

    tokio::spawn(async move {
        loop {
            tokio::time::sleep(interval).await;
            let n = tick(&state).await;
            if n > 0 {
                logger::info("scheduler", &format!("delivered {n} scheduled post(s)"));
            }
        }
    });
}
