//! A small structured logger — the Rust twin of `apps/api/src/lib/logger.ts`.

use std::sync::atomic::{AtomicU8, Ordering};

static LEVEL: AtomicU8 = AtomicU8::new(1); // 0 error · 1 warn · 2 info · 3 debug

pub fn set_level(name: &str) {
    let level = match name {
        "error" => 0,
        "warn" => 1,
        "info" => 2,
        "debug" => 3,
        _ => 2,
    };
    LEVEL.store(level, Ordering::Relaxed);
}

fn enabled(level: u8) -> bool {
    level <= LEVEL.load(Ordering::Relaxed)
}

fn stamp() -> String {
    chrono::Utc::now().format("%H:%M:%S%.3f").to_string()
}

pub fn error(scope: &str, message: &str) {
    if enabled(0) {
        eprintln!("{} ❌ [{scope}] {message}", stamp());
    }
}

pub fn warn(scope: &str, message: &str) {
    if enabled(1) {
        eprintln!("{} ⚠️  [{scope}] {message}", stamp());
    }
}

pub fn info(scope: &str, message: &str) {
    if enabled(2) {
        println!("{} ℹ️  [{scope}] {message}", stamp());
    }
}

pub fn debug(scope: &str, message: &str) {
    if enabled(3) {
        println!("{} 🐞 [{scope}] {message}", stamp());
    }
}
