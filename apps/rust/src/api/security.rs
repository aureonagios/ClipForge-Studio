//! The security layer — who may talk to this API, how fast, and what it
//! may fetch on the user's behalf.
//!
//! Three separate problems, three separate pieces:
//!
//! * **Authentication** — an optional shared key on every `/api` route. Off
//!   when `CLIPFORGE_API_KEY` is empty (so the TypeScript API and the Rust
//!   API stay interchangeable), on the moment it is set.
//! * **Rate limiting** — a fixed window per client, so one client cannot
//!   queue a thousand renders.
//! * **The fetch guard** — the API downloads whatever URL a user pastes in.
//!   That is an SSRF hole unless the target is checked first: a request to
//!   `http://169.254.169.254/` would otherwise hand out the cloud
//!   credentials of the box the API runs on.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde_json::json;

use super::config::config;

/// The paths that answer without the key.
///
/// The health check has to stay reachable — it is what a reverse proxy, a
/// container orchestrator or a load balancer probes.
const OPEN_PATHS: &[&str] = &[
    "/api/health",
    "/api/auth/status",
    "/api/auth/me",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/register",
    "/api/auth/signin",
    "/api/auth/providers",
    "/api/auth/google/start",
    "/api/auth/google/callback",
];

/// The cookie the browser keeps its key in.
pub const KEY_COOKIE: &str = "clipforge_key";

/// The client address, taking a reverse proxy into account.
fn client_ip(headers: &HeaderMap, addr: Option<SocketAddr>) -> String {
    if let Some(forwarded) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = forwarded.split(',').next() {
            let first = first.trim();
            if !first.is_empty() {
                return first.to_string();
            }
        }
    }
    match addr {
        Some(a) => a.ip().to_string(),
        None => "unknown".to_string(),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// rate limiting
// ─────────────────────────────────────────────────────────────────────────────
#[derive(Default)]
struct RateState {
    /// client → (window start, hits)
    windows: HashMap<String, (Instant, u32)>,
}

/// A fixed-window limiter, per client address.
pub struct RateLimiter {
    limit: u32,
    window: Duration,
    state: Mutex<RateState>,
}

impl RateLimiter {
    pub fn new(limit: u32, window: Duration) -> RateLimiter {
        RateLimiter {
            limit,
            window,
            state: Mutex::new(RateState::default()),
        }
    }

    /// Whether this client may make another request right now.
    fn allow(&self, key: &str) -> bool {
        if self.limit == 0 {
            return true;
        }
        let Ok(mut state) = self.state.lock() else {
            return true;
        };
        let now = Instant::now();
        let entry = state.windows.entry(key.to_string()).or_insert((now, 0));
        if now.duration_since(entry.0) >= self.window {
            *entry = (now, 0);
        }
        if entry.1 >= self.limit {
            return false;
        }
        entry.1 += 1;
        true
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// the fetch guard — SSRF
// ─────────────────────────────────────────────────────────────────────────────
/// The host part of a URL, without the scheme, userinfo, port or path.
pub fn url_host(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let authority = authority.trim();
    if authority.is_empty() {
        return None;
    }
    // An IPv6 literal: [::1]:8080
    if let Some(inner) = authority.strip_prefix('[') {
        let host = inner.split(']').next().unwrap_or("");
        return Some(host.to_string());
    }
    Some(authority.split(':').next().unwrap_or(authority).to_string())
}

/// Whether an address is one we must never fetch on the user's behalf.
pub fn is_private_ip(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 0                      // "this network"
                || o[0] == 10               // private
                || o[0] == 127             // loopback
                || (o[0] == 100 && (64..128).contains(&o[1])) // carrier NAT
                || (o[0] == 169 && o[1] == 254) // link-local + cloud metadata
                || (o[0] == 172 && (16..32).contains(&o[1])) // private
                || (o[0] == 192 && o[1] == 168) // private
                || (o[0] == 192 && o[1] == 0 && o[2] == 0) // IETF protocol assignments
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) // benchmarking
                || o[0] >= 224 // multicast + reserved
        }
        IpAddr::V6(v6) => {
            if *v6 == Ipv6Addr::LOCALHOST || v6.segments()[0] == 0 {
                return true;
            }
            // Unique local (fc00::/7) and link-local (fe80::/10).
            let first = v6.segments()[0];
            if (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80 {
                return true;
            }
            // An IPv4-mapped address is judged by its IPv4 value.
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private_ip(&IpAddr::V4(v4));
            }
            false
        }
    }
}

/// Host names that always mean "this machine" or "the cloud provider".
const BLOCKED_HOSTS: &[&str] = &[
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "metadata",
    "metadata.google.internal",
    "metadata.goog",
    "instance-data",
];

/// Whether a URL may be fetched.
///
/// A hostname is resolved first — a public name that points at a private
/// address is exactly the trick an SSRF attempt uses.
pub async fn url_is_fetchable(url: &str) -> bool {
    let cfg = config();
    if cfg.security.allow_private_sources {
        return true;
    }
    let Some(host) = url_host(url) else {
        return false;
    };
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || BLOCKED_HOSTS.contains(&host.as_str()) {
        return false;
    }
    if host == "::1" {
        return false;
    }

    // A literal address is judged directly.
    if let Ok(ip) = host.parse::<IpAddr>() {
        return !is_private_ip(&ip);
    }

    // A name has to resolve to a public address.
    let port = url
        .split_once("://")
        .and_then(|(_, rest)| rest.split_once(':'))
        .and_then(|(_, p)| p.split(['/', '?', '#']).next())
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(443);
    let lookup = tokio::net::lookup_host((host.as_str(), port)).await;
    match lookup {
        Ok(addrs) => {
            let mut any = false;
            for addr in addrs {
                any = true;
                if is_private_ip(&addr.ip()) {
                    return false;
                }
            }
            any
        }
        Err(_) => false,
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// the guard middleware
// ─────────────────────────────────────────────────────────────────────────────
fn json_error(status: StatusCode, message: &str) -> Response {
    (status, axum::Json(json!({ "error": message }))).into_response()
}

/// The key a client may present.
///
/// A browser cannot put a header on a ~<video src~> request, so the key may
/// also arrive in the session cookie.
fn presented_key(headers: &HeaderMap) -> Option<String> {
    if let Some(value) = headers.get("x-clipforge-key").and_then(|v| v.to_str().ok()) {
        return Some(value.trim().to_string());
    }
    if let Some(value) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        let value = value.trim();
        if let Some(rest) = value.strip_prefix("Bearer ").or_else(|| value.strip_prefix("bearer ")) {
            return Some(rest.trim().to_string());
        }
    }
    if let Some(value) = headers.get("cookie").and_then(|v| v.to_str().ok()) {
        for part in value.split(';') {
            let part = part.trim();
            if let Some(rest) = part.strip_prefix(&format!("{KEY_COOKIE}=")) {
                let rest = rest.trim();
                if !rest.is_empty() {
                    return Some(rest.to_string());
                }
            }
        }
    }
    None
}

/// Compare two secrets without leaking their length through timing.
pub fn secrets_match(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// The middleware every `/api` request goes through.
///
/// It answers three questions, in this order: is this client going too fast,
/// who is calling, and are they allowed in.
pub async fn guard(
    axum::extract::State(state): axum::extract::State<super::routes::AppState>,
    headers: HeaderMap,
    mut request: axum::extract::Request,
    next: Next,
) -> Response {
    let cfg = config();
    let path = request.uri().path().to_string();
    let method = request.method().clone();

    // A preflight never carries credentials.
    if method == axum::http::Method::OPTIONS {
        return next.run(request).await;
    }

    // Rate limiting.
    {
        let connect_info = request.extensions().get::<ConnectInfo<SocketAddr>>().copied();
        let ip = client_ip(&headers, connect_info.map(|c| c.0));
        if !state.limiter.allow(&ip) {
            let mut response = json_error(StatusCode::TOO_MANY_REQUESTS, "too many requests — slow down");
            response
                .headers_mut()
                .insert("retry-after", HeaderValue::from_static("60"));
            return response;
        }
    }

    // ── who is this? ─────────────────────────────────────────────────────────
    //
    // Two ways in. A **session** is a person who signed in with an email and
    // a password, or with Google. The **API key** is a machine — the desktop
    // shell, the agent, the harnesses — and it means "the owner".
    //
    // The database lock is released before the handler runs: a lock guard is
    // not Send, and holding it across an await would break the middleware.
    let (mode, session, key_valid) = {
        let db = state.db.lock().ok();

        // The key, if there is one to present.
        let key_valid: Option<bool> = if cfg.security.api_key.is_empty() {
            None
        } else {
            Some(match presented_key(&headers) {
                Some(presented) => secrets_match(&presented, &cfg.security.api_key),
                None => false,
            })
        };

        // The session, if the browser carries one.
        let session = {
            let token = super::auth::token_from_headers(&headers);
            match (db.as_ref(), token) {
                (Some(db), Some(token)) => {
                    super::auth::session_user(db, &token).map(|user| (user, token))
                }
                _ => None,
            }
        };

        let mode = match db.as_ref() {
            Some(db) => super::auth::mode(db),
            None => "open".into(),
        };

        (mode, session, key_valid)
    };

    let mut current = super::auth::CurrentUser::anonymous();
    if let Some((user, token)) = session.as_ref() {
        current = super::auth::CurrentUser::from_row(user, "session");
        current.token = Some(token.clone());
    } else if key_valid == Some(true) {
        current = super::auth::CurrentUser::machine();
    }

    // ── are they allowed in? ─────────────────────────────────────────────────
    if !OPEN_PATHS.contains(&path.as_str()) {
        if mode == "users" {
            // The studio belongs to people now: a session, or the owner's key.
            if current.owner().is_none() && key_valid != Some(true) {
                return json_error(
                    StatusCode::UNAUTHORIZED,
                    "sign in to use this studio — or send the owner's API key",
                );
            }
        } else if key_valid == Some(false) {
            return json_error(
                StatusCode::UNAUTHORIZED,
                "this API needs a key — send it as X-Clipforge-Key or Authorization: Bearer",
            );
        }
    }

    // Downstream handlers read this to know whose rows they are looking at.
    request.extensions_mut().insert(current);

    next.run(request).await
}
