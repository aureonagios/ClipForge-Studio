//! The social-publishing bridges — a port of
//! `apps/api/src/integrations/*`.
//!
//! The n8n bridge is the one the workflow engine talks to; the contract is
//! unchanged, so the Rust engine answers it exactly as n8n would.

use serde_json::{json, Value};

use super::config::config;

#[derive(Debug, Clone)]
pub struct PublishTarget {
    pub provider: String,
    pub integration_id: String,
    pub account: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PublishRequest {
    pub clip_id: String,
    pub file_url: String,
    pub title: String,
    pub caption: String,
    pub hashtags: Vec<String>,
    pub target: PublishTarget,
    pub publish_at: Option<String>,
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct PublishResult {
    pub ok: bool,
    pub remote_id: Option<String>,
    pub remote_url: Option<String>,
    pub error: Option<String>,
}

/// Normalise hashtags the way `buildHashtags` does.
pub fn build_hashtags(tags: &[String]) -> String {
    let cleaned: Vec<String> = tags
        .iter()
        .map(|t| {
            let stripped = t.trim_start_matches('#');
            stripped
                .chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || c.is_whitespace() || *c == '-')
                .collect::<String>()
        })
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .map(|t| format!("#{}", t.replace(char::is_whitespace, "")))
        .collect();
    cleaned.join(" ")
}

fn checked_at() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// The n8n workflow-automation bridge.
pub struct N8nIntegration;

impl N8nIntegration {
    fn headers() -> reqwest::header::HeaderMap {
        let cfg = config();
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            reqwest::header::HeaderValue::from_static("application/json"),
        );
        if !cfg.n8n.api_key.is_empty() {
            if let Ok(value) = reqwest::header::HeaderValue::from_str(&cfg.n8n.api_key) {
                headers.insert("X-N8N-API-KEY", value);
            }
        }
        headers
    }

    /// The health of the workflow engine.
    pub async fn check(client: &reqwest::Client) -> Value {
        let cfg = config();
        if cfg.n8n.api_key.is_empty() && cfg.n8n.webhook_url.is_empty() {
            return json!({
                "name": "n8n",
                "enabled": false,
                "status": "unconfigured",
                "detail": "set N8N_API_KEY and/or N8N_WEBHOOK_URL",
                "checkedAt": checked_at(),
            });
        }
        let url = format!(
            "{}/api/v1/workflows?limit=1",
            cfg.n8n.url.trim_end_matches('/')
        );
        match client
            .get(url)
            .headers(Self::headers())
            .timeout(std::time::Duration::from_millis(cfg.n8n.timeout_ms))
            .send()
            .await
        {
            Ok(res) if res.status().is_success() => {
                let body: Value = res.json().await.unwrap_or(Value::Null);
                let count = body
                    .get("data")
                    .and_then(|d| d.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                json!({
                    "name": "n8n",
                    "enabled": true,
                    "status": "ok",
                    "detail": format!("reachable — {count}+ workflow(s) visible"),
                    "checkedAt": checked_at(),
                })
            }
            Ok(res) if res.status() == 401 || res.status() == 403 => json!({
                "name": "n8n",
                "enabled": true,
                "status": "error",
                "detail": format!("n8n rejected the API key (HTTP {})", res.status().as_u16()),
                "checkedAt": checked_at(),
            }),
            Ok(res) => json!({
                "name": "n8n",
                "enabled": true,
                "status": "error",
                "detail": format!("HTTP {} from {}", res.status().as_u16(), cfg.n8n.url),
                "checkedAt": checked_at(),
            }),
            Err(err) => json!({
                "name": "n8n",
                "enabled": true,
                "status": "unreachable",
                "detail": err.to_string(),
                "checkedAt": checked_at(),
            }),
        }
    }

    /// List the workflows the API key can see.
    pub async fn list_workflows(client: &reqwest::Client) -> Result<Vec<Value>, String> {
        let cfg = config();
        if cfg.n8n.api_key.is_empty() {
            return Ok(Vec::new());
        }
        let url = format!(
            "{}/api/v1/workflows?limit=100",
            cfg.n8n.url.trim_end_matches('/')
        );
        let res = client
            .get(url)
            .headers(Self::headers())
            .timeout(std::time::Duration::from_millis(cfg.n8n.timeout_ms))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("n8n responded {}", res.status().as_u16()));
        }
        let body: Value = res.json().await.unwrap_or(Value::Null);
        Ok(body
            .get("data")
            .and_then(|d| d.as_array())
            .cloned()
            .unwrap_or_default())
    }

    /// Fire the configured production webhook with the clip payload.
    pub async fn publish(client: &reqwest::Client, req: &PublishRequest) -> PublishResult {
        let cfg = config();
        let url = cfg.n8n.webhook_url.clone();
        if url.is_empty() {
            return PublishResult {
                ok: false,
                error: Some("N8N_WEBHOOK_URL is not configured".into()),
                ..Default::default()
            };
        }

        let payload = json!({
            "event": "clipforge.clip.ready",
            "clip": {
                "id": req.clip_id,
                "title": req.title,
                "caption": req.caption,
                "hashtags": req.hashtags,
                "fileUrl": req.file_url,
                "kind": req.kind,
                "target": {
                    "provider": req.target.provider,
                    "integrationId": req.target.integration_id,
                    "account": req.target.account,
                },
            },
            "target": {
                "provider": req.target.provider,
                "integrationId": req.target.integration_id,
                "account": req.target.account,
            },
            "publishAt": req.publish_at,
            "source": "clipforge-studio",
        });

        let mut req = client.post(&url);
        req = req.header(reqwest::header::CONTENT_TYPE, "application/json");
        // The shared secret proves to the engine that this webhook came from
        // ClipForge and not from the open internet.
        if !cfg.security.webhook_secret.is_empty() {
            req = req.header(
                "X-Clipforge-Webhook-Secret",
                cfg.security.webhook_secret.as_str(),
            );
        }
        let res = req
            .json(&payload)
            .timeout(std::time::Duration::from_millis(cfg.n8n.timeout_ms))
            .send()
            .await;

        match res {
            Ok(res) => {
                let status = res.status();
                let text = res.text().await.unwrap_or_default();
                if !status.is_success() {
                    return PublishResult {
                        ok: false,
                        error: Some(format!(
                            "n8n webhook returned HTTP {}: {}",
                            status.as_u16(),
                            text.chars().take(300).collect::<String>()
                        )),
                        ..Default::default()
                    };
                }
                let remote_id = serde_json::from_str::<Value>(&text)
                    .ok()
                    .and_then(|v| v.get("executionId").and_then(|i| i.as_str()).map(|s| s.to_string()));
                PublishResult {
                    ok: true,
                    remote_id,
                    remote_url: Some(url),
                    error: None,
                }
            }
            Err(err) => PublishResult {
                ok: false,
                error: Some(err.to_string()),
                ..Default::default()
            },
        }
    }

    /// Notify the workflow that a clip is ready.
    pub async fn on_clip_ready(client: &reqwest::Client, payload: &Value) {
        let cfg = config();
        if cfg.n8n.webhook_url.is_empty() {
            return;
        }
        let clip = payload.get("clip").cloned().unwrap_or_else(|| {
            json!({
                "id": payload.get("clipId"),
                "title": payload.get("title"),
                "caption": payload.get("caption"),
                "fileUrl": payload.get("fileUrl"),
                "kind": payload.get("kind"),
            })
        });
        let mut body = payload.as_object().cloned().unwrap_or_default();
        body.insert("event".into(), json!("clipforge.clip.ready"));
        body.insert("clip".into(), clip);

        let mut req = client.post(&cfg.n8n.webhook_url);
        req = req.header(reqwest::header::CONTENT_TYPE, "application/json");
        if !cfg.security.webhook_secret.is_empty() {
            req = req.header(
                "X-Clipforge-Webhook-Secret",
                cfg.security.webhook_secret.as_str(),
            );
        }
        let _ = req
            .json(&Value::Object(body))
            .timeout(std::time::Duration::from_millis(cfg.n8n.timeout_ms))
            .send()
            .await;
    }
}

/// The Postiz social-publishing bridge.
pub struct PostizIntegration;

impl PostizIntegration {
    fn base() -> String {
        config().postiz.url.trim_end_matches('/').to_string()
    }

    pub async fn check(client: &reqwest::Client) -> Value {
        let cfg = config();
        if cfg.postiz.agent_api_key.is_empty() && cfg.postiz.api_key.is_empty() {
            return json!({
                "name": "postiz",
                "enabled": false,
                "status": "unconfigured",
                "detail": "set POSTIZ_AGENT_API_KEY (agent mode) or POSTIZ_API_KEY (full post mode)",
                "checkedAt": checked_at(),
            });
        }
        let url = format!("{}/api/integrations/", Self::base());
        match client
            .get(url)
            .timeout(std::time::Duration::from_millis(cfg.postiz.timeout_ms))
            .send()
            .await
        {
            Ok(res) => {
                let status = res.status();
                if !status.is_success() && status != 401 && status != 403 {
                    return json!({
                        "name": "postiz",
                        "enabled": true,
                        "status": "error",
                        "detail": format!("HTTP {} from {}", status.as_u16(), Self::base()),
                        "checkedAt": checked_at(),
                    });
                }
                let channels = if status.is_success() {
                    res.json::<Value>().await.ok().and_then(|b| b.as_array().map(|a| a.len())).unwrap_or(0)
                } else {
                    0
                };
                json!({
                    "name": "postiz",
                    "enabled": true,
                    "status": "ok",
                    "detail": format!("reachable — {channels} connected channel(s)"),
                    "checkedAt": checked_at(),
                })
            }
            Err(err) => json!({
                "name": "postiz",
                "enabled": true,
                "status": "unreachable",
                "detail": err.to_string(),
                "checkedAt": checked_at(),
            }),
        }
    }

    pub async fn publish(client: &reqwest::Client, req: &PublishRequest) -> PublishResult {
        let cfg = config();
        let tags = build_hashtags(&req.hashtags);

        // Transport A — the agent endpoint. Text-only, no media upload needed.
        if !cfg.postiz.agent_api_key.is_empty() {
            let text = [
                format!("Create a {} post.", req.target.provider),
                format!("Title: {}", req.title),
                format!("Caption: {}", req.caption),
                if tags.is_empty() { String::new() } else { format!("Hashtags: {tags}") },
                if req.file_url.is_empty() { String::new() } else { format!("Video: {}", req.file_url) },
                match req.publish_at.as_ref() {
                    Some(at) if !at.is_empty() => format!("Schedule for: {at}"),
                    _ => "Publish now.".to_string(),
                },
            ]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n");

            let url = format!("{}/api/public/agent", Self::base());
            let payload = json!({ "text": text, "apiKey": cfg.postiz.agent_api_key });
            match client
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .json(&payload)
                .timeout(std::time::Duration::from_millis(cfg.postiz.timeout_ms))
                .send()
                .await
            {
                Ok(res) if res.status().is_success() => {
                    let body: Value = res.json().await.unwrap_or(Value::Null);
                    return PublishResult {
                        ok: true,
                        remote_id: body.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        remote_url: None,
                        error: None,
                    };
                }
                Ok(res) => {
                    let status = res.status().as_u16();
                    let body = res.text().await.unwrap_or_default();
                    return PublishResult {
                        ok: false,
                        error: Some(format!(
                            "Postiz agent returned HTTP {}: {}",
                            status,
                            body.chars().take(300).collect::<String>()
                        )),
                        ..Default::default()
                    };
                }
                Err(err) => {
                    return PublishResult {
                        ok: false,
                        error: Some(err.to_string()),
                        ..Default::default()
                    }
                }
            }
        }

        // Transport B — the full post DTO, needs a bearer token.
        if !cfg.postiz.api_key.is_empty() {
            let url = format!("{}/api/posts", Self::base());
            let content = [req.title.clone(), req.caption.clone(), tags.clone()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            let post_type = if req.publish_at.as_ref().map(|v| !v.is_empty()).unwrap_or(false) {
                "schedule"
            } else {
                "now"
            };
            let payload = json!({
                "type": post_type,
                "shortLink": false,
                "date": req.publish_at,
                "tags": [],
                "posts": [{
                    "integration": { "id": req.target.integration_id },
                    "value": [{
                        "content": content,
                        "image": [],
                    }],
                    "settings": {},
                }],
            });
            match client
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .bearer_auth(&cfg.postiz.api_key)
                .json(&payload)
                .timeout(std::time::Duration::from_millis(cfg.postiz.timeout_ms))
                .send()
                .await
            {
                Ok(res) if res.status().is_success() => {
                    let body: Value = res.json().await.unwrap_or(Value::Null);
                    return PublishResult {
                        ok: true,
                        remote_id: body.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        remote_url: None,
                        error: None,
                    };
                }
                Ok(res) => {
                    let status = res.status().as_u16();
                    let body = res.text().await.unwrap_or_default();
                    return PublishResult {
                        ok: false,
                        error: Some(format!(
                            "Postiz posts API returned HTTP {}: {}",
                            status,
                            body.chars().take(300).collect::<String>()
                        )),
                        ..Default::default()
                    };
                }
                Err(err) => {
                    return PublishResult {
                        ok: false,
                        error: Some(err.to_string()),
                        ..Default::default()
                    }
                }
            }
        }

        PublishResult {
            ok: false,
            error: Some(
                "Postiz is not configured (no POSTIZ_AGENT_API_KEY / POSTIZ_API_KEY)".into(),
            ),
            ..Default::default()
        }
    }
}
