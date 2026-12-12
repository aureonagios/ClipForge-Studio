//! Id and timestamp helpers — a port of `apps/api/src/lib/ids.ts`.

use uuid::Uuid;

const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";

/// Short, sortable-ish, URL-safe id — `job_a1b2c3d4e5`.
pub fn new_id(prefix: &str) -> String {
    let bytes = Uuid::new_v4();
    let mut out = String::with_capacity(prefix.len() + 10);
    out.push_str(prefix);
    out.push('_');
    for b in bytes.as_bytes().iter().take(9) {
        out.push(ALPHABET[(*b as usize) % ALPHABET.len()] as char);
    }
    out
}

/// A device token — 48 hex characters.
pub fn new_token() -> String {
    let mut out = String::with_capacity(48);
    out.push_str(&Uuid::new_v4().simple().to_string());
    for b in Uuid::new_v4().as_bytes().iter().take(8) {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// The current time as an ISO-8601 string, millisecond precision.
pub fn now_iso() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// A timestamp `seconds` from now — used for session expiry and schedules.
pub fn now_iso_in(seconds: i64) -> String {
    let at = chrono::Utc::now() + chrono::Duration::seconds(seconds);
    at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}
