//! Accounts, sessions and the login page behind them.
//!
//! ClipForge used to have exactly one kind of caller: a process that knew
//! the API key. That is fine for a desktop app and for the harnesses, but it
//! is not a product — a person needs an account, a password, and to see only
//! their own studio.
//!
//! So there are now two ways in:
//!
//!   * a **session** — a person signed in with an email and a password, or
//!     with Google. The session is a cookie, so the dashboard and the media
//!     files work without a header.
//!   * the **API key** — a machine. The desktop shell, the agent and the
//!     harnesses keep using it, and it still means "the owner".
//!
//! Every row a person creates is stamped with their id, so two people
//! sharing one ClipForge never see each other's clips.

use serde_json::{json, Value};

use super::config::config;
use super::db::Db;

/// The cookie the session lives in.
pub const SESSION_COOKIE: &str = "clipforge_session";

/// How long a session lasts.
const SESSION_DAYS: i64 = 30;

/// The password hashing cost. OWASP's floor for PBKDF2-HMAC-SHA256.
const PBKDF2_ITERATIONS: u32 = 600_000;

// ─────────────────────────────────────────────────────────────────────────────
// the tables
// ─────────────────────────────────────────────────────────────────────────────

/// The account tables — only the Rust API ever touches these.
pub const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  provider      TEXT NOT NULL DEFAULT 'email',
  provider_id   TEXT,
  avatar_url    TEXT,
  settings      TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_provider ON users(provider, provider_id);

CREATE TABLE IF NOT EXISTS sessions (
  token         TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  last_seen     TEXT,
  user_agent    TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state         TEXT PRIMARY KEY,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  redirect      TEXT
);

-- Which account owns which row. A row with no owner is shared -- it belongs
-- to the studio itself, and everybody sees it.
CREATE TABLE IF NOT EXISTS row_owners (
  kind          TEXT NOT NULL,
  row_id        TEXT NOT NULL,
  owner_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (kind, row_id)
);
CREATE INDEX IF NOT EXISTS idx_row_owners_owner ON row_owners(owner_id);
"#;

// ─────────────────────────────────────────────────────────────────────────────
// passwords
// ─────────────────────────────────────────────────────────────────────────────

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 2);
    let bytes = text.as_bytes();
    for pair in bytes.chunks(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
    }
    Some(out)
}

/// Hash a password with PBKDF2-HMAC-SHA256 and a fresh random salt.
///
/// The stored form is `pbkdf2-sha256$<iterations>$<salt>$<hash>`, so the
/// cost can be raised later without breaking the old hashes.
pub fn hash_password(password: &str) -> Result<String, String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let rng = SystemRandom::new();
    let mut salt = [0u8; 16];
    rng.fill(&mut salt).map_err(|_| "no randomness available".to_string())?;
    let hash = derive(password.as_bytes(), &salt, PBKDF2_ITERATIONS);
    Ok(format!("pbkdf2-sha256${PBKDF2_ITERATIONS}${}${}", hex(&salt), hex(&hash)))
}

fn derive(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut out = [0u8; 32];
    let rounds = std::num::NonZeroU32::new(iterations.max(1)).unwrap_or(std::num::NonZeroU32::new(1).unwrap());
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        rounds,
        salt,
        password,
        &mut out,
    );
    out
}

/// Check a password against a stored hash, in constant time.
pub fn verify_password(stored: &str, password: &str) -> bool {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 4 || parts[0] != "pbkdf2-sha256" {
        return false;
    }
    let Ok(iterations) = parts[1].parse::<u32>() else {
        return false;
    };
    let (Some(salt), Some(expected)) = (unhex(parts[2]), unhex(parts[3])) else {
        return false;
    };
    let actual = derive(password.as_bytes(), &salt, iterations);
    // Compare without an early exit.
    let mut diff = 0u8;
    for (a, b) in actual.iter().zip(expected.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

// ─────────────────────────────────────────────────────────────────────────────
// tokens
// ─────────────────────────────────────────────────────────────────────────────

/// A random, URL-safe token.
pub fn new_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

// ─────────────────────────────────────────────────────────────────────────────
// users
// ─────────────────────────────────────────────────────────────────────────────

/// What the client is allowed to see about a person.
pub fn public_user(row: &Value) -> Value {
    json!({
        "id": row.get("id").cloned().unwrap_or(Value::Null),
        "email": row.get("email").cloned().unwrap_or(Value::Null),
        "name": row.get("name").cloned().unwrap_or(Value::Null),
        "avatar": row.get("avatar_url").cloned().unwrap_or(Value::Null),
        "provider": row.get("provider").cloned().unwrap_or(Value::Null),
        "createdAt": row.get("created_at").cloned().unwrap_or(Value::Null),
    })
}

/// Find a person by their email address.
pub fn find_by_email(db: &Db, email: &str) -> Option<Value> {
    db.get("SELECT * FROM users WHERE email = ?1", &[&email])
}

/// Find a person by the id their Google account carries.
pub fn find_by_provider(db: &Db, provider: &str, provider_id: &str) -> Option<Value> {
    db.get(
        "SELECT * FROM users WHERE provider = ?1 AND provider_id = ?2",
        &[&provider, &provider_id],
    )
}

/// Create a person. Returns the row, or the reason it could not be created.
pub fn create_user(
    db: &Db,
    email: &str,
    name: &str,
    password: Option<&str>,
    provider: &str,
    provider_id: Option<&str>,
    avatar: Option<&str>,
) -> Result<Value, String> {
    let email = email.trim().to_lowercase();
    if !email.contains('@') || email.len() < 5 {
        return Err("that does not look like an email address".into());
    }
    if find_by_email(db, &email).is_some() {
        return Err("there is already an account with that email".into());
    }
    let hash = match password {
        Some(p) => {
            if p.chars().count() < 8 {
                return Err("the password needs at least 8 characters".into());
            }
            Some(hash_password(p)?)
        }
        None => None,
    };
    let id = format!("usr_{}", uuid::Uuid::new_v4().simple());
    let now = super::ids::now_iso();
    db.execute(
        "INSERT INTO users (id, email, name, password_hash, provider, provider_id, avatar_url, settings, created_at, last_login_at) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,'{}',?8,?8)",
        &[
            &id,
            &email,
            &name.trim(),
            &hash,
            &provider,
            &provider_id,
            &avatar,
            &now,
        ],
    );
    find_by_email(db, &email).ok_or_else(|| "the account did not save".to_string())
}

/// The owner of a row — or nothing, when the row is shared.
pub fn owner_of(db: &Db, kind: &str, row_id: &str) -> Option<String> {
    db.get(
        "SELECT owner_id FROM row_owners WHERE kind = ?1 AND row_id = ?2",
        &[&kind, &row_id],
    )
    .and_then(|row| row.get("owner_id").and_then(|v| v.as_str()).map(|s| s.to_string()))
}

/// Stamp a row with its owner.
pub fn claim(db: &Db, kind: &str, row_id: &str, owner_id: Option<&str>) {
    let Some(owner) = owner_id else { return };
    db.execute(
        "INSERT OR REPLACE INTO row_owners (kind, row_id, owner_id, created_at) VALUES (?1,?2,?3,?4)",
        &[&kind, &row_id, &owner, &super::ids::now_iso()],
    );
}

/// The SQL fragment that hides other people's rows.
///
/// A row nobody owns is shared and stays visible. A row owned by somebody
/// else is hidden. With no signed-in user -- the API-key mode -- nothing is
/// hidden at all, which is what keeps the desktop app and the harnesses
/// working exactly as before.
pub fn scope_clause(kind: &str, id_col: &str, owner: Option<&str>) -> Option<(String, Vec<String>)> {
    let owner = owner?;
    // A correlated NOT EXISTS, never "id NOT IN (SELECT row_id FROM ...)".
    // The IN form makes SQLite materialise every id the other people own --
    // sixteen thousand of them on a busy studio -- on every single request,
    // then probe that list once per candidate row. EXISTS asks the
    // row_owners primary key one indexed question per candidate row and stops
    // there. The id column is passed in because the row kinds ("clip",
    // "publish", "task") are not the table names ("clips", "publish_queue",
    // "agent_tasks").
    Some((
        format!(
            "NOT EXISTS (SELECT 1 FROM row_owners o \
             WHERE o.kind = '{kind}' AND o.row_id = {id_col} AND o.owner_id <> ?)"
        ),
        vec![owner.to_string()],
    ))
}

// ─────────────────────────────────────────────────────────────────────────────
// sessions
// ─────────────────────────────────────────────────────────────────────────────

/// Start a session and hand back its token.
pub fn create_session(db: &Db, user_id: &str, user_agent: &str) -> String {
    let token = new_token();
    let now = super::ids::now_iso();
    let expires = super::ids::now_iso_in(SESSION_DAYS * 24 * 3600);
    db.execute(
        "INSERT INTO sessions (token, user_id, created_at, expires_at, last_seen, user_agent) \
         VALUES (?1,?2,?3,?4,?3,?5)",
        &[&token, &user_id, &now, &expires, &user_agent],
    );
    token
}

/// The person a session belongs to, if the session is still good.
pub fn session_user(db: &Db, token: &str) -> Option<Value> {
    let row = db.get(
        "SELECT user_id, expires_at FROM sessions WHERE token = ?1",
        &[&token],
    )?;
    let expires = row.get("expires_at").and_then(|v| v.as_str()).unwrap_or("");
    if expires < super::ids::now_iso().as_str() {
        db.execute("DELETE FROM sessions WHERE token = ?1", &[&token]);
        return None;
    }
    let user_id = row.get("user_id").and_then(|v| v.as_str())?;
    db.get("SELECT * FROM users WHERE id = ?1", &[&user_id])
}

/// End a session.
pub fn destroy_session(db: &Db, token: &str) {
    db.execute("DELETE FROM sessions WHERE token = ?1", &[&token]);
}

/// The session token carried by a request, if any.
pub fn token_from_headers(headers: &axum::http::HeaderMap) -> Option<String> {
    for value in headers.get_all(axum::http::header::COOKIE) {
        let Ok(text) = value.to_str() else { continue };
        for part in text.split(';') {
            let part = part.trim();
            if let Some(rest) = part.strip_prefix(&format!("{SESSION_COOKIE}=")) {
                if !rest.is_empty() {
                    return Some(rest.to_string());
                }
            }
        }
    }
    None
}

/// The `Set-Cookie` header that starts a session.
pub fn session_cookie(token: &str) -> String {
    format!("{SESSION_COOKIE}={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={}", SESSION_DAYS * 24 * 3600)
}

/// The `Set-Cookie` header that ends a session.
pub fn clear_cookie() -> String {
    format!("{SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0")
}

// ─────────────────────────────────────────────────────────────────────────────
// the mode
// ─────────────────────────────────────────────────────────────────────────────

/// Whether the studio is open or belongs to signed-in people.
///
/// `auto` — the default — starts open and switches to `users` the moment
/// the first account is created. That way a fresh install shows the sign-up
/// page, and the harnesses, which never sign in, still see an open API.
pub fn mode(db: &Db) -> String {
    let cfg = config();
    let forced = cfg.auth.mode.clone();
    if forced == "users" || forced == "open" {
        return forced;
    }
    let row = db.get("SELECT value FROM settings WHERE key = 'auth.mode'", &[]);
    let stored = row
        .and_then(|r| r.get("value").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    if stored == "users" {
        return "users".into();
    }
    let count = db
        .get("SELECT COUNT(*) as n FROM users", &[])
        .and_then(|v| v.get("n").and_then(|n| n.as_i64()))
        .unwrap_or(0);
    if count > 0 {
        "users".into()
    } else {
        "open".into()
    }
}

/// Switch the studio to `users` mode for good.
pub fn lock_to_users(db: &Db) {
    db.execute(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('auth.mode','users',?1)",
        &[&super::ids::now_iso()],
    );
}

/// Whether new accounts can still be created.
pub fn signup_open(db: &Db) -> bool {
    let cfg = config();
    if cfg.auth.allow_signup {
        return true;
    }
    if mode(db) != "users" {
        return true;
    }
    let count = db
        .get("SELECT COUNT(*) as n FROM users", &[])
        .and_then(|v| v.get("n").and_then(|n| n.as_i64()))
        .unwrap_or(0);
    count == 0
}

// ─────────────────────────────────────────────────────────────────────────────
// Google
// ─────────────────────────────────────────────────────────────────────────────

/// Is Google sign-in configured?
pub fn google_ready() -> bool {
    let cfg = config();
    !cfg.auth.google_client_id.is_empty() && !cfg.auth.google_client_secret.is_empty()
}

/// The URL that starts Google's sign-in.
pub fn google_start_url(state: &str) -> String {
    let cfg = config();
    let mut url = String::from("https://accounts.google.com/o/oauth2/v2/auth?response_type=code");
    url.push_str(&format!("&client_id={}", urlencode(&cfg.auth.google_client_id)));
    url.push_str(&format!("&redirect_uri={}", urlencode(&cfg.auth.google_redirect_uri)));
    url.push_str("&scope=openid%20email%20profile");
    url.push_str(&format!("&state={}", urlencode(state)));
    url.push_str("&prompt=select_account");
    url
}

/// Exchange Google's code for the person behind it.
pub async fn google_exchange(
    client: &reqwest::Client,
    code: &str,
) -> Result<(String, String, String, String), String> {
    let cfg = config();
    let form = [
        ("code", code.to_string()),
        ("client_id", cfg.auth.google_client_id.clone()),
        ("client_secret", cfg.auth.google_client_secret.clone()),
        ("redirect_uri", cfg.auth.google_redirect_uri.clone()),
        ("grant_type", "authorization_code".to_string()),
    ];
    let res = client
        .post("https://oauth2.googleapis.com/token")
        .form(&form)
        .timeout(std::time::Duration::from_millis(cfg.postiz.timeout_ms))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let body: Value = res.json().await.map_err(|e| e.to_string())?;
    let access = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Google did not give us a token".to_string())?;
    let info: Value = client
        .get("https://openidconnect.googleapis.com/v1/userinfo")
        .bearer_auth(access)
        .timeout(std::time::Duration::from_millis(cfg.postiz.timeout_ms))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let email = info
        .get("email")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Google did not give us an email".to_string())?
        .to_string();
    let subject = info
        .get("sub")
        .and_then(|v| v.as_str())
        .unwrap_or(&email)
        .to_string();
    let name = info
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let avatar = info
        .get("picture")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Ok((email, subject, name, avatar))
}

/// A tiny URL encoder — enough for a client id and a redirect uri.
pub fn urlencode(text: &str) -> String {
    let mut out = String::new();
    for b in text.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
// ─────────────────────────────────────────────────────────────────────────────
// who is calling
// ─────────────────────────────────────────────────────────────────────────────

/// Who is making this request.
///
/// `id` is `None` for the machine that knows the API key — that one sees
/// everything, because it is the owner. It is `Some` for a person, and then
/// the rows they own and nobody else's.
#[derive(Clone, Debug)]
pub struct CurrentUser {
    pub id: Option<String>,
    pub email: Option<String>,
    pub name: Option<String>,
    pub via: String,
    /// The session this request came in on — so a sign-out can end exactly
    /// this one session and not the person's other devices.
    pub token: Option<String>,
}

impl CurrentUser {
    /// Nobody in particular — an open studio, before anybody signs in.
    pub fn anonymous() -> CurrentUser {
        CurrentUser {
            id: None,
            email: None,
            name: None,
            via: "open".into(),
            token: None,
        }
    }

    /// The machine that knows the API key.
    pub fn machine() -> CurrentUser {
        CurrentUser {
            id: None,
            email: None,
            name: None,
            via: "api-key".into(),
            token: None,
        }
    }

    /// A person, from their row in `users`.
    pub fn from_row(row: &Value, via: &str) -> CurrentUser {
        CurrentUser {
            id: row.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()),
            email: row.get("email").and_then(|v| v.as_str()).map(|s| s.to_string()),
            name: row.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()),
            via: via.into(),
            token: None,
        }
    }

    /// The account id, when there is a person behind the request.
    pub fn owner(&self) -> Option<&str> {
        self.id.as_deref()
    }
}

/// Remember that a person was here.
pub fn touch_login(db: &Db, user_id: &str) {
    db.execute(
        "UPDATE users SET last_login_at = ?1 WHERE id = ?2",
        &[&super::ids::now_iso(), &user_id],
    );
}

/// Drop the rows that belong to somebody else.
///
/// A row nobody owns is shared and stays visible. A row owned by another
/// person is hidden. With no signed-in person — the API-key mode — nothing is
/// hidden, which is what keeps the desktop app and the harnesses working
/// exactly as before.
pub fn visible(db: &Db, kind: &str, rows: Vec<Value>, user: &CurrentUser) -> Vec<Value> {
    let Some(owner) = user.owner() else {
        return rows;
    };
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let id = row.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() {
            out.push(row);
            continue;
        }
        match owner_of(db, kind, id) {
            Some(other) if other != owner => continue,
            _ => out.push(row),
        }
    }
    out
}

/// Whether this person may touch this row.
pub fn may_see(db: &Db, kind: &str, row_id: &str, user: &CurrentUser) -> bool {
    let Some(owner) = user.owner() else {
        return true;
    };
    match owner_of(db, kind, row_id) {
        Some(other) => other == owner,
        None => true,
    }
}
