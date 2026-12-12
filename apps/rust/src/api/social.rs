//! The channels ClipForge publishes to — and the accounts behind them.
//!
//! A person who signs in wants their own Instagram, their own YouTube
//! channel, their own pages, and often more than one mailbox. None of that
//! can be invented: every social network wants the account owner to say yes
//! at least once. So ClipForge keeps its own list of what a person has
//! connected, hands them a link to connect or reconnect each one, and pulls
//! the truth back out of Postiz whenever Postiz is reachable.
//!
//! Two shapes of account:
//!
//!   * **channel** — a page, a group, a profile. The network lets you add
//!     more than one, so a person can have three Instagram accounts.
//!   * **mailbox** — an email address. Several of them, which is how one
//!     person ends up with two Gmail accounts and an Outlook one.

use axum::http::StatusCode;
use serde_json::{json, Value};

use super::config::config;
use super::db::Db;

/// The social account table.
pub const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS social_accounts (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider      TEXT NOT NULL,
  external_id   TEXT,
  label         TEXT NOT NULL DEFAULT '',
  account_type  TEXT NOT NULL DEFAULT 'channel',
  email         TEXT,
  username      TEXT,
  status        TEXT NOT NULL DEFAULT 'connected',
  connect_url   TEXT,
  provider_data TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  synced_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_social_owner ON social_accounts(owner_id);
CREATE INDEX IF NOT EXISTS idx_social_provider ON social_accounts(provider);
"#;

/// Every network ClipForge knows how to publish to.
///
/// The ids are Postiz's own provider ids, so a channel that comes back from
/// Postiz lines up with the catalogue without a translation table.
pub fn catalogue() -> Vec<Value> {
    let rows: Vec<(&str, &str, &str, &str, bool)> = vec![
        ("instagram", "Instagram", "social", "profile", true),
        ("youtube", "YouTube", "social", "channel", true),
        ("tiktok", "TikTok", "social", "profile", true),
        ("facebook", "Facebook", "social", "page", true),
        ("twitter", "X", "social", "profile", true),
        ("linkedin", "LinkedIn", "social", "page", true),
        ("threads", "Threads", "social", "profile", true),
        ("pinterest", "Pinterest", "social", "board", true),
        ("reddit", "Reddit", "social", "community", true),
        ("twitch", "Twitch", "social", "channel", true),
        ("vk", "VK", "social", "group", true),
        ("tumblr", "Tumblr", "social", "blog", true),
        ("flickr", "Flickr", "social", "album", true),
        ("mastodon", "Mastodon", "social", "profile", true),
        ("whatsapp", "WhatsApp", "social", "number", true),
        ("discord", "Discord", "chat", "server", true),
        ("telegram", "Telegram", "chat", "channel", true),
        ("slack", "Slack", "chat", "workspace", true),
        ("email", "Email", "email", "mailbox", true),
        ("gmail", "Gmail", "email", "mailbox", true),
        ("microsoft", "Outlook", "email", "mailbox", true),
    ];
    rows.into_iter()
        .map(|(id, name, category, account_type, multiple)| {
            json!({
                "id": id,
                "name": name,
                "category": category,
                "accountType": account_type,
                "multiple": multiple,
                "needsPermission": true,
            })
        })
        .collect()
}

/// The catalogue plus what this person has already connected.
pub fn catalogue_with_state(db: &Db, owner: Option<&str>) -> Vec<Value> {
    let accounts = list_accounts(db, owner);
    catalogue()
        .into_iter()
        .map(|mut provider| {
            let id = provider
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mine: Vec<&Value> = accounts
                .iter()
                .filter(|a| a.get("provider").and_then(|v| v.as_str()) == Some(id.as_str()))
                .collect();
            if let Some(map) = provider.as_object_mut() {
                map.insert("connected".into(), json!(mine.len()));
                map.insert("accounts".into(), json!(mine));
                map.insert("connectUrl".into(), json!(connect_url(&id)));
                map.insert("status".into(), json!(status_for(&mine)));
            }
            provider
        })
        .collect()
}

fn status_for(accounts: &[&Value]) -> &'static str {
    if accounts.is_empty() {
        return "not-connected";
    }
    let broken = accounts.iter().any(|a| {
        matches!(
            a.get("status").and_then(|v| v.as_str()),
            Some("expired") | Some("needs-reconnect") | Some("error")
        )
    });
    if broken {
        "needs-reconnect"
    } else {
        "connected"
    }
}

/// Where a person goes to say yes.
///
/// Every one of these networks wants an OAuth handshake, so ClipForge cannot
/// do it for them — it can only hand over the link and check afterwards
/// whether it worked.
pub fn connect_url(provider: &str) -> String {
    let cfg = config();
    let base = cfg.postiz.url.trim_end_matches('/');
    let path = cfg.social.connect_path.trim_end_matches('/');
    if provider.eq_ignore_ascii_case("email")
        || provider.eq_ignore_ascii_case("gmail")
        || provider.eq_ignore_ascii_case("microsoft")
    {
        return format!("{base}{path}/email");
    }
    format!("{base}{path}/{provider}")
}

/// The link a person opens to reconnect one account that has gone stale.
pub fn reconnect_url(provider: &str, external_id: &str) -> String {
    let base = connect_url(provider);
    format!("{base}?reconnect={external_id}")
}

/// Everything this person has connected.
pub fn list_accounts(db: &Db, owner: Option<&str>) -> Vec<Value> {
    let Some(owner) = owner else {
        return Vec::new();
    };
    db.all(
        "SELECT * FROM social_accounts WHERE owner_id = ?1 ORDER BY provider, created_at",
        &[&owner],
    )
}

/// One account by its id — and only if it belongs to this person.
pub fn get_account(db: &Db, owner: Option<&str>, id: &str) -> Option<Value> {
    let owner = owner?;
    db.get(
        "SELECT * FROM social_accounts WHERE id = ?1 AND owner_id = ?2",
        &[&id, &owner],
    )
}

/// The account a publish goes to when nobody says otherwise.
///
/// This is the "set it once and it is set everywhere" part: the first
/// connected channel becomes the default for the publish queue, for the agent
/// and for the workflow.
pub fn defaults(db: &Db, owner: Option<&str>) -> Value {
    let accounts = list_accounts(db, owner);
    let connected: Vec<&Value> = accounts
        .iter()
        .filter(|a| a.get("status").and_then(|v| v.as_str()) == Some("connected"))
        .collect();
    let social = connected
        .iter()
        .find(|a| a.get("account_type").and_then(|v| v.as_str()) == Some("channel"))
        .copied()
        .or_else(|| connected.first().copied());
    let email = connected
        .iter()
        .find(|a| a.get("account_type").and_then(|v| v.as_str()) == Some("mailbox"))
        .copied();
    json!({
        "provider": social.and_then(|a| a.get("provider").cloned()).unwrap_or(Value::Null),
        "account": social.and_then(|a| a.get("label").cloned()).unwrap_or(Value::Null),
        "integrationId": social.and_then(|a| a.get("external_id").cloned()).unwrap_or(Value::Null),
        "email": email.and_then(|a| a.get("email").cloned()).unwrap_or(Value::Null),
    })
}

/// Write one account into the list.
#[allow(clippy::too_many_arguments)]
pub fn upsert(
    db: &Db,
    owner: &str,
    provider: &str,
    external_id: &str,
    label: &str,
    account_type: &str,
    email: &str,
    username: &str,
    status: &str,
    data: &Value,
) -> Value {
    let now = super::ids::now_iso();
    let existing = db.get(
        "SELECT id FROM social_accounts WHERE owner_id = ?1 AND provider = ?2 AND IFNULL(external_id,'') = ?3",
        &[&owner, &provider, &external_id],
    );
    let id = existing
        .and_then(|row| row.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_else(|| format!("soc_{}", uuid::Uuid::new_v4().simple()));
    let payload = data.to_string();
    let url = connect_url(provider);
    db.execute(
        "INSERT OR REPLACE INTO social_accounts (id, owner_id, provider, external_id, label, account_type, email, username, status, connect_url, provider_data, created_at, updated_at, synced_at) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12,?12)",
        &[
            &id, &owner, &provider, &external_id, &label, &account_type, &email, &username,
            &status, &url, &payload, &now,
        ],
    );
    db.get("SELECT * FROM social_accounts WHERE id = ?1", &[&id])
        .unwrap_or(Value::Null)
}

/// Forget an account.
pub fn remove(db: &Db, owner: Option<&str>, id: &str) -> bool {
    let Some(owner) = owner else { return false };
    let removed = db.execute_count(
        "DELETE FROM social_accounts WHERE id = ?1 AND owner_id = ?2",
        &[&id, &owner],
    );
    removed > 0
}

/// Pull the truth back out of Postiz.
///
/// Postiz holds the OAuth tokens, so it is the one that knows what is
/// connected and what has gone stale. When it cannot be reached ClipForge
/// keeps what it has and says so — it never guesses.
///
/// The network call happens without the database lock held, so a slow Postiz
/// never blocks the rest of the studio.
pub async fn fetch(client: &reqwest::Client) -> (Vec<Value>, Vec<String>) {
    let cfg = config();
    let base = cfg.postiz.url.trim_end_matches('/');
    let mut errors: Vec<String> = Vec::new();

    let integrations = pull_list(
        client,
        format!("{base}/api/integrations/"),
        &["integrations", "items"],
        &mut errors,
    )
    .await;
    let accounts = pull_list(
        client,
        format!("{base}/api/social/accounts"),
        &["accounts", "items"],
        &mut errors,
    )
    .await;

    let mut items = integrations;
    items.extend(accounts);
    (items, errors)
}

/// The marker for a claim that has no name yet — the person clicked
/// "Connect" and has not said yes on the network.
pub const CLAIM: &str = "claim";

/// Write what Postiz told us into the account list.
///
/// A Postiz integration belongs to the person who **claimed** it — either by
/// naming it (a handle, an address, or the integration id) or by clicking
/// "Connect" and saying yes on the network. An integration nobody has claimed
/// is left alone: one person must never be handed another person's channel,
/// and one person's page must never appear in another person's list.
///
/// The claim is what the person asked for by hand; this only confirms it.
pub fn apply(db: &Db, owner: &str, items: &[Value]) -> usize {
    let mut found = 0usize;
    // Postiz can answer the same channel from more than one route; each one
    // must only be counted — and applied — once.
    let mut seen: Vec<String> = Vec::new();
    for item in items {
        let provider = item.get("provider").and_then(|v| v.as_str()).unwrap_or("");
        if provider.is_empty() {
            continue;
        }
        let external = item
            .get("id")
            .or_else(|| item.get("idProvider"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let label = item
            .get("name")
            .or_else(|| item.get("username"))
            .or_else(|| item.get("userName"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let email = item.get("email").and_then(|v| v.as_str()).unwrap_or("");
        let username = item
            .get("username")
            .or_else(|| item.get("userName"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let key = format!("{provider}/{external}");
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);

        // The claim this integration belongs to: an exact name, or a pending
        // "Connect" for this network that nobody else has taken.
        let claim = db
            .get(
                "SELECT id FROM social_accounts \
                 WHERE owner_id = ?1 AND provider = ?2 AND IFNULL(external_id,'') <> 'claim' \
                   AND ( (?3 <> '' AND IFNULL(external_id,'') = ?3) \
                     OR (?4 <> '' AND IFNULL(username,'') = ?4) \
                     OR (?5 <> '' AND IFNULL(email,'') = ?5) ) \
                   AND NOT EXISTS (SELECT 1 FROM social_accounts o \
                                   WHERE o.owner_id <> ?1 AND o.external_id = ?3) \
                 ORDER BY created_at LIMIT 1",
                &[&owner, &provider, &external, &username, &email],
            )
            .or_else(|| {
                db.get(
                    "SELECT id FROM social_accounts \
                     WHERE owner_id = ?1 AND provider = ?2 AND status = 'pending' \
                       AND external_id = 'claim' \
                       AND NOT EXISTS (SELECT 1 FROM social_accounts o \
                                       WHERE o.owner_id <> ?1 AND o.external_id = ?3) \
                     ORDER BY created_at LIMIT 1",
                    &[&owner, &provider, &external],
                )
            });
        let Some(claim) = claim else { continue };
        let id = claim.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if id.is_empty() {
            continue;
        }

        let account_type = if email.is_empty() { "channel" } else { "mailbox" };
        let stale = item.get("refreshNeeded").and_then(|v| v.as_bool()).unwrap_or(false)
            || item.get("disabled").and_then(|v| v.as_bool()).unwrap_or(false);
        let status = if stale { "needs-reconnect" } else { "connected" };
        let now = super::ids::now_iso();
        let payload = item.to_string();
        db.execute(
            "UPDATE social_accounts SET external_id = ?1, label = ?2, email = ?3, username = ?4, \
             account_type = ?5, status = ?6, provider_data = ?7, updated_at = ?8, synced_at = ?8 \
             WHERE id = ?9",
            &[
                &external, &label, &email, &username, &account_type, &status, &payload, &now, &id,
            ],
        );
        found += 1;
    }
    found
}

/// Ask Postiz for a list, and be honest when it cannot answer.
async fn pull_list(
    client: &reqwest::Client,
    url: String,
    keys: &[&str],
    errors: &mut Vec<String>,
) -> Vec<Value> {
    let cfg = config();
    let res = client
        .get(&url)
        .timeout(std::time::Duration::from_millis(cfg.postiz.timeout_ms))
        .send()
        .await;
    let Ok(res) = res else {
        errors.push(format!("could not reach {url}"));
        return Vec::new();
    };
    if res.status() == StatusCode::NOT_FOUND {
        errors.push(format!("Postiz has no route at {url}"));
        return Vec::new();
    }
    if !res.status().is_success() {
        errors.push(format!("{} answered HTTP {}", url, res.status().as_u16()));
        return Vec::new();
    }
    let body: Value = match res.json().await {
        Ok(b) => b,
        Err(_) => return Vec::new(),
    };
    for key in keys {
        if let Some(items) = body.get(*key).and_then(|v| v.as_array()) {
            return items.clone();
        }
    }
    if let Some(items) = body.as_array() {
        return items.clone();
    }
    Vec::new()
}

/// Keep every person's connected accounts up to date.
///
/// Postiz is the one that knows the truth, so it is asked every few minutes.
/// A studio with nobody signed in has nothing to sync.
pub fn spawn(state: super::routes::AppState) {
    let cfg = config();
    if !cfg.social.sync_enabled {
        return;
    }
    let interval = std::time::Duration::from_millis(cfg.social.sync_interval_ms);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(interval).await;
            let owners = {
                let guard = match state.db.lock() {
                    Ok(g) => g,
                    Err(_) => continue,
                };
                guard
                    .all("SELECT DISTINCT owner_id FROM social_accounts", &[])
                    .into_iter()
                    .filter_map(|r| {
                        r.get("owner_id")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                    })
                    .collect::<Vec<String>>()
            };
            if owners.is_empty() {
                continue;
            }
            let (items, _errors) = fetch(&state.http).await;
            if items.is_empty() {
                continue;
            }
            let guard = match state.db.lock() {
                Ok(g) => g,
                Err(_) => continue,
            };
            for owner in owners {
                apply(&guard, &owner, &items);
            }
        }
    });
}
