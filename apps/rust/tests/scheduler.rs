//! The publishing scheduler — the pure logic and the claim.

use std::sync::{Arc, Mutex};
use std::time::Instant;

use clipforge_wf::api::db::Db;
use clipforge_wf::api::http::client;
use clipforge_wf::api::queue::JobQueue;
use clipforge_wf::api::routes::AppState;
use clipforge_wf::api::scheduler;
use clipforge_wf::api::security::RateLimiter;

fn ms(ts: &str) -> i64 {
    scheduler::parse_iso_ms(ts).expect("the timestamp should parse")
}

#[test]
fn both_timestamp_formats_parse_to_the_same_moment() {
    assert_eq!(
        ms("2026-12-12T22:51:41.123Z") / 1000,
        ms("2026-12-12T22:51:41Z") / 1000
    );
    assert!(scheduler::parse_iso_ms("not a timestamp").is_none());
}

#[test]
fn a_row_is_due_once_its_schedule_has_passed() {
    let now = ms("2026-12-12T22:00:00Z");
    assert!(scheduler::is_due(
        "queued",
        Some("2026-12-12T21:59:00Z"),
        Some("2026-12-12T21:00:00Z"),
        now
    ));
    assert!(!scheduler::is_due(
        "queued",
        Some("2026-12-12T22:00:01Z"),
        Some("2026-12-12T21:00:00Z"),
        now
    ));
}

#[test]
fn a_row_without_a_schedule_is_due() {
    let now = ms("2026-12-12T22:00:00Z");
    assert!(scheduler::is_due("queued", None, Some("2026-12-12T21:00:00Z"), now));
    assert!(scheduler::is_due("queued", None, None, now));
}

#[test]
fn a_row_that_is_not_queued_is_never_due() {
    let now = ms("2026-12-12T22:00:00Z");
    for status in ["sending", "published", "failed"] {
        assert!(
            !scheduler::is_due(status, None, None, now),
            "{status} should not be due"
        );
    }
}

#[test]
fn a_waiting_retry_is_not_due_until_its_backoff_has_passed() {
    let now = ms("2026-12-12T22:00:00Z");
    assert!(!scheduler::is_due(
        "queued",
        Some("2026-12-12T21:00:00Z"),
        Some("2026-12-12T22:05:00Z"),
        now
    ));
    assert!(scheduler::is_due(
        "queued",
        Some("2026-12-12T21:00:00Z"),
        Some("2026-12-12T21:55:00Z"),
        now
    ));
}

#[test]
fn the_backoff_doubles_and_stops_at_the_cap() {
    assert_eq!(scheduler::backoff_ms(1, 60_000, 3_600_000), 60_000);
    assert_eq!(scheduler::backoff_ms(2, 60_000, 3_600_000), 120_000);
    assert_eq!(scheduler::backoff_ms(3, 60_000, 3_600_000), 240_000);
    assert_eq!(scheduler::backoff_ms(10, 60_000, 3_600_000), 3_600_000);
    assert_eq!(scheduler::backoff_ms(99, 60_000, 3_600_000), 3_600_000);
}

#[tokio::test]
async fn a_due_row_is_claimed_exactly_once() {
    let dir = std::env::temp_dir().join(format!(
        "clipforge-scheduler-test-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("clipforge.db");
    let _ = std::fs::remove_file(&path);

    let db = Arc::new(Mutex::new(Db::open_at(&path).unwrap()));
    {
        let guard = db.lock().unwrap();
        // The queue references the clips table, so the clip has to exist first.
        guard.execute(
            "INSERT INTO clips (id, created_at) VALUES ('clip_x', '2020-01-01T00:00:00Z')",
            &[],
        );
        guard.execute(
            "INSERT INTO publish_queue (id, clip_id, provider, integration_id, status, scheduled_at, created_at, updated_at) \
             VALUES ('pub_due', 'clip_x', 'instagram', 'int_1', 'queued', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')",
            &[],
        );
        guard.execute(
            "INSERT INTO publish_queue (id, clip_id, provider, integration_id, status, scheduled_at, created_at, updated_at) \
             VALUES ('pub_later', 'clip_x', 'instagram', 'int_1', 'queued', '2099-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')",
            &[],
        );
    }

    let state = AppState {
        db,
        queue: JobQueue::new(1),
        http: client(),
        started_at: Instant::now(),
        // The scheduler never goes near the rate limiter, but AppState carries
        // it, so the test has to fill it in. 0 means "no limit".
        limiter: Arc::new(RateLimiter::new(0, std::time::Duration::from_secs(60))),
    };

    let now = scheduler::now_ms();
    let due = scheduler::due_rows(&state, now, 20);
    assert_eq!(
        due.len(),
        1,
        "only the row whose time has come is due, got {due:?}"
    );
    assert_eq!(due[0].id, "pub_due");

    assert!(scheduler::claim(&state, "pub_due", &scheduler::iso_from_ms(now)));
    assert!(
        !scheduler::claim(&state, "pub_due", &scheduler::iso_from_ms(now)),
        "a claimed row cannot be claimed twice"
    );

    let row = {
        let guard = state.db.lock().unwrap();
        guard
            .get("SELECT status, attempts FROM publish_queue WHERE id = 'pub_due'", &[])
            .unwrap()
    };
    assert_eq!(row.get("status").and_then(|v| v.as_str()), Some("sending"));
    assert_eq!(row.get("attempts").and_then(|v| v.as_i64()), Some(1));

    let _ = std::fs::remove_dir_all(&dir);
}
