//! The node library.
//!
//! Each node kind is a small function that takes the items arriving at it and
//! returns the items it produces, one list per output branch. Branch 0 is the
//! "true"/first output — the same convention n8n uses, so `connections` maps
//! across unchanged.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::time::Duration;

use crate::expr::{eval_bool, eval_param, eval_string, EvalCtx};
use crate::model::{Item, WorkflowNode};

/// The run-wide context a node can see.
#[derive(Clone)]
pub struct RunCtx {
    pub env: HashMap<String, String>,
    pub vars: HashMap<String, Value>,
    pub now: String,
    pub run_index: usize,
    /// Items produced by each node so far — `$('Node Name')` reads from here.
    pub node_outputs: HashMap<String, Vec<Item>>,
    pub http: reqwest::Client,
    /// Test hook: when set, a `form` node merges this into the item instead
    /// of pausing the run.
    pub form_autofill: Option<Value>,
    /// Scales `wait` node durations (1.0 = real time).
    pub wait_scale: f64,
    /// Hard ceiling for a single wait, in milliseconds.
    pub max_wait_ms: u64,
}

/// What a node produced.
#[derive(Debug, Default)]
pub struct NodeOutput {
    /// One list of items per output branch.
    pub branches: Vec<Vec<Item>>,
    /// Set when the node wants the run to pause and wait for a human.
    pub pause: Option<PauseRequest>,
}

impl NodeOutput {
    pub fn single(items: Vec<Item>) -> Self {
        NodeOutput {
            branches: vec![items],
            pause: None,
        }
    }
}

/// A run that is waiting for a form submission.
#[derive(Debug, Clone)]
pub struct PauseRequest {
    pub node: String,
    pub form_id: String,
    /// The items as they were when the node paused.
    pub items: Vec<Item>,
}

/// A node failure.
#[derive(Debug, Clone)]
pub struct NodeError {
    pub message: String,
}

impl std::fmt::Display for NodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl NodeError {
    pub fn new(message: impl Into<String>) -> Self {
        NodeError {
            message: message.into(),
        }
    }
}

/// Build the per-item evaluation context.
pub fn item_ctx(run: &RunCtx, item: &Item, index: usize) -> EvalCtx {
    EvalCtx {
        json: item.payload().clone(),
        now: run.now.clone(),
        item_index: index,
        run_index: run.run_index,
        vars: run.vars.clone(),
        env: run.env.clone(),
        node_outputs: run.node_outputs.clone(),
    }
}

/// Dispatch a node by type.
pub async fn run_node(
    node: &WorkflowNode,
    items: Vec<Item>,
    run: &RunCtx,
) -> Result<NodeOutput, NodeError> {
    let full = node.node_type.as_str();
    let kind = node.kind();

    match full {
        "clipforge.postiz" => return postiz_node(node, items, run),
        "clipforge.clip" => return clip_node(node, items, run),
        _ => {}
    }

    match kind {
        "webhook" => Ok(NodeOutput::single(items)),
        "manualTrigger" | "manual" => Ok(NodeOutput::single(items)),
        "scheduleTrigger" | "cron" => Ok(NodeOutput::single(items)),
        "noOp" | "noop" => Ok(NodeOutput::single(items)),
        "if" => if_node(node, items, run),
        "switch" => switch_node(node, items, run),
        "httpRequest" => http_request_node(node, items, run).await,
        "wait" => wait_node(node, items, run).await,
        "form" => form_node(node, items, run),
        "merge" => merge_node(node, items, run),
        "postiz" => postiz_node(node, items, run),
        other => Err(NodeError::new(format!(
            "unsupported node type `{other}` ({})",
            node.node_type
        ))),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// conditions
// ─────────────────────────────────────────────────────────────────────────────

/// Evaluate a whole `conditions` block (the v2 shape).
pub fn eval_condition_set(conditions: &Value, ctx: &EvalCtx) -> bool {
    let case_sensitive = conditions
        .get("options")
        .and_then(|o| o.get("caseSensitive"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let combinator = conditions
        .get("combinator")
        .and_then(|v| v.as_str())
        .unwrap_or("and")
        .to_ascii_lowercase();
    let list = match conditions.get("conditions") {
        Some(Value::Array(a)) => a.clone(),
        _ => return true,
    };
    if list.is_empty() {
        return true;
    }
    let results: Vec<bool> = list.iter().map(|c| eval_condition(c, case_sensitive, ctx)).collect();
    if combinator == "or" {
        results.iter().any(|r| *r)
    } else {
        results.iter().all(|r| *r)
    }
}

/// Evaluate one condition.
pub fn eval_condition(cond: &Value, case_sensitive: bool, ctx: &EvalCtx) -> bool {
    let left = eval_param(cond.get("leftValue").unwrap_or(&Value::Null), ctx);
    let right = eval_param(cond.get("rightValue").unwrap_or(&Value::Null), ctx);
    let operator = cond.get("operator").cloned().unwrap_or(Value::Null);
    let kind = operator
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("string")
        .to_ascii_lowercase();
    let action = operator
        .get("operation")
        .and_then(|v| v.as_str())
        .unwrap_or("equals")
        .to_ascii_lowercase();

    match kind.as_str() {
        "boolean" => match action.as_str() {
            "true" => truthy(&left),
            "false" => !truthy(&left),
            "exists" => !left.is_null(),
            "notExists" => left.is_null(),
            _ => false,
        },
        "number" => {
            let l = as_f64(&left);
            let r = as_f64(&right);
            match action.as_str() {
                "equals" => l.is_some() && r.is_some() && l == r,
                "notEquals" => !(l.is_some() && r.is_some() && l == r),
                "gt" => l.is_some() && r.is_some() && l > r,
                "gte" => l.is_some() && r.is_some() && l >= r,
                "lt" => l.is_some() && r.is_some() && l < r,
                "lte" => l.is_some() && r.is_some() && l <= r,
                "isEmpty" => left.is_null() || as_f64(&left) == Some(0.0),
                "isNotEmpty" => !(left.is_null() || as_f64(&left) == Some(0.0)),
                "exists" => !left.is_null(),
                "notExists" => left.is_null(),
                _ => false,
            }
        }
        "date" => {
            let l = left.as_str().unwrap_or_default().to_string();
            let r = right.as_str().unwrap_or_default().to_string();
            match action.as_str() {
                "equals" => l == r,
                "notEquals" => l != r,
                "gt" => l > r,
                "gte" => l >= r,
                "lt" => l < r,
                "lte" => l <= r,
                "exists" => !left.is_null(),
                "notExists" => left.is_null(),
                _ => false,
            }
        }
        _ => {
            // string (the default)
            let mut l = stringify(&left);
            let mut r = stringify(&right);
            if !case_sensitive {
                l = l.to_lowercase();
                r = r.to_lowercase();
            }
            match action.as_str() {
                "equals" => l == r,
                "notEquals" => l != r,
                "contains" => l.contains(&r),
                "notContains" => !l.contains(&r),
                "startsWith" => l.starts_with(&r),
                "endsWith" => l.ends_with(&r),
                "isEmpty" => l.is_empty(),
                "isNotEmpty" => !l.is_empty(),
                "exists" => !left.is_null(),
                "notExists" => left.is_null(),
                _ => false,
            }
        }
    }
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Null => false,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

fn stringify(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn as_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// nodes
// ─────────────────────────────────────────────────────────────────────────────

/// `n8n-nodes-base.if` — branch 0 is true, branch 1 is false.
fn if_node(node: &WorkflowNode, items: Vec<Item>, run: &RunCtx) -> Result<NodeOutput, NodeError> {
    let mut yes = Vec::new();
    let mut no = Vec::new();

    for (index, item) in items.iter().enumerate() {
        let ctx = item_ctx(run, item, index);
        let matched = match eval_if_rules(node, &ctx) {
            Some(v) => v,
            None => false,
        };
        if matched {
            yes.push(item.clone());
        } else {
            no.push(item.clone());
        }
    }
    Ok(NodeOutput {
        branches: vec![yes, no],
        pause: None,
    })
}

/// Evaluate an `if` node's rules. `None` means "no rule matched" (v2 `if`
/// nodes have no implicit fall-through — every item must match a rule).
fn eval_if_rules(node: &WorkflowNode, ctx: &EvalCtx) -> Option<bool> {
    let params = &node.parameters;

    // v2 shape: parameters.rules.values[].conditions
    if let Some(values) = params
        .get("rules")
        .and_then(|r| r.get("values"))
        .and_then(|v| v.as_array())
    {
        for rule in values {
            if let Some(conditions) = rule.get("conditions") {
                if eval_condition_set(conditions, &ctx) {
                    return Some(true);
                }
            }
        }
        return Some(false);
    }

    // v1 shape: parameters.conditions
    if let Some(conditions) = params.get("conditions") {
        return Some(eval_condition_set(conditions, ctx));
    }
    None
}

/// `n8n-nodes-base.switch` — output index is the index of the matching rule.
fn switch_node(node: &WorkflowNode, items: Vec<Item>, run: &RunCtx) -> Result<NodeOutput, NodeError> {
    let rules: Vec<Value> = node
        .parameters
        .get("rules")
        .and_then(|r| r.get("values"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let fallback = node
        .parameters
        .get("options")
        .and_then(|o| o.get("fallbackOutput"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize;

    let mut branches: Vec<Vec<Item>> = vec![Vec::new(); rules.len().max(1)];
    for (index, item) in items.iter().enumerate() {
        let ctx = item_ctx(run, item, index);
        let mut target = fallback;
        for (rule_index, rule) in rules.iter().enumerate() {
            if let Some(conditions) = rule.get("conditions") {
                if eval_condition_set(conditions, &ctx) {
                    target = rule_index;
                    break;
                }
            }
        }
        while branches.len() <= target {
            branches.push(Vec::new());
        }
        branches[target].push(item.clone());
    }
    Ok(NodeOutput {
        branches,
        pause: None,
    })
}

/// `n8n-nodes-base.httpRequest`.
async fn http_request_node(
    node: &WorkflowNode,
    items: Vec<Item>,
    run: &RunCtx,
) -> Result<NodeOutput, NodeError> {
    let params = &node.parameters;
    let method = params
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("GET")
        .to_ascii_uppercase();

    let mut outputs = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let ctx = item_ctx(run, item, index);
        let url = eval_string(params.get("url").unwrap_or(&Value::Null), &ctx);
        if url.trim().is_empty() {
            return Err(NodeError::new(format!("`{}` has no URL", node.name)));
        }

        let mut request = run.http.request(
            reqwest::Method::from_bytes(method.as_bytes())
                .unwrap_or(reqwest::Method::GET),
            &url,
        );

        // Headers
        if let Some(headers) = params.get("headerParameters").and_then(|v| v.get("parameters")) {
            if let Some(list) = headers.as_array() {
                for h in list {
                    let name = h.get("name").and_then(|v| v.as_str()).unwrap_or_default();
                    if name.is_empty() {
                        continue;
                    }
                    let value = eval_string(h.get("value").unwrap_or(&Value::Null), &ctx);
                    request = request.header(name, value);
                }
            }
        }

        // Body
        let send_body = params
            .get("sendBody")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let specify = params
            .get("specifyBody")
            .and_then(|v| v.as_str())
            .unwrap_or("json");
        if send_body {
            if specify == "json" {
                let raw = eval_string(params.get("jsonBody").unwrap_or(&Value::Null), &ctx);
                let parsed: Value = serde_json::from_str(&raw).unwrap_or(Value::String(raw.clone()));
                request = request.json(&parsed);
            } else {
                let raw = eval_string(params.get("body").unwrap_or(&Value::Null), &ctx);
                let content_type = params
                    .get("contentType")
                    .and_then(|v| v.as_str())
                    .unwrap_or("text/plain");
                request = request
                    .header(reqwest::header::CONTENT_TYPE, content_type)
                    .body(raw);
            }
        }

        let timeout_ms = params
            .get("options")
            .and_then(|o| o.get("timeout"))
            .and_then(|v| v.as_u64())
            .unwrap_or(30_000);
        let response = request
            .timeout(Duration::from_millis(timeout_ms))
            .send()
            .await
            .map_err(|e| NodeError::new(format!("HTTP request failed: {e}")))?;

        let status = response.status().as_u16();
        let mut header_map = Map::new();
        for (k, v) in response.headers().iter() {
            header_map.insert(
                k.as_str().to_string(),
                Value::String(v.to_str().unwrap_or_default().to_string()),
            );
        }
        let body = response
            .text()
            .await
            .map_err(|e| NodeError::new(format!("could not read response body: {e}")))?;

        let mut payload = Map::new();
        payload.insert("statusCode".into(), json!(status));
        payload.insert("headers".into(), Value::Object(header_map));
        payload.insert("body".into(), json!(body));

        if !(200..300).contains(&status) {
            return Err(NodeError::new(format!(
                "HTTP {status} from {url}: {}",
                payload
                    .get("body")
                    .and_then(|b| b.as_str())
                    .unwrap_or_default()
                    .chars()
                    .take(200)
                    .collect::<String>()
            )));
        }

        let mut out = Map::new();
        out.insert("json".into(), Value::Object(payload));
        outputs.push(Item {
            json: Value::Object(out),
        });
    }

    Ok(NodeOutput::single(outputs))
}

/// `n8n-nodes-base.wait` — pause the run for a fixed time.
async fn wait_node(
    node: &WorkflowNode,
    items: Vec<Item>,
    run: &RunCtx,
) -> Result<NodeOutput, NodeError> {
    let params = &node.parameters;
    let amount = params.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let unit = params.get("unit").and_then(|v| v.as_str()).unwrap_or("seconds");
    let unit_ms = match unit {
        "milliseconds" => 1.0,
        "minutes" => 60_000.0,
        "hours" => 3_600_000.0,
        "days" => 86_400_000.0,
        _ => 1_000.0,
    };
    let mut delay = amount * unit_ms * run.wait_scale;
    if delay < 0.0 {
        delay = 0.0;
    }
    if delay > run.max_wait_ms as f64 {
        delay = run.max_wait_ms as f64;
    }
    if delay > 0.0 {
        tokio::time::sleep(Duration::from_millis(delay as u64)).await;
    }
    Ok(NodeOutput::single(items))
}

/// `n8n-nodes-base.form` — wait for a human to fill in a form.
fn form_node(node: &WorkflowNode, items: Vec<Item>, run: &RunCtx) -> Result<NodeOutput, NodeError> {
    // Test hook: auto-fill the form and carry on.
    if let Some(Value::Object(fields)) = run.form_autofill.clone() {
        let mut out = Vec::new();
        for item in items {
            let mut payload = item.payload().clone();
            if let Value::Object(map) = &mut payload {
                for (k, v) in &fields {
                    map.insert(k.clone(), v.clone());
                }
            }
            out.push(Item {
                json: json!({ "json": payload }),
            });
        }
        return Ok(NodeOutput::single(out));
    }

    let form_id = format!("form_{}", uuid::Uuid::new_v4().simple());
    Ok(NodeOutput {
        branches: vec![Vec::new()],
        pause: Some(PauseRequest {
            node: node.name.clone(),
            form_id,
            items,
        }),
    })
}

/// `n8n-nodes-base.merge` — join two branches.
fn merge_node(node: &WorkflowNode, items: Vec<Item>, _run: &RunCtx) -> Result<NodeOutput, NodeError> {
    let mode = node
        .parameters
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("append")
        .to_ascii_lowercase();
    match mode.as_str() {
        "combine" => {
            // Zip the items of each branch by position.
            let half = items.len() / 2;
            let mut out = Vec::new();
            for i in 0..half {
                let mut payload = items[i].payload().clone();
                if let (Value::Object(map), Some(other)) = (&mut payload, items.get(i + half)) {
                    if let Value::Object(extra) = other.payload() {
                        for (k, v) in extra {
                            map.insert(k.clone(), v.clone());
                        }
                    }
                }
                out.push(Item {
                    json: json!({ "json": payload }),
                });
            }
            Ok(NodeOutput::single(out))
        }
        _ => Ok(NodeOutput::single(items)),
    }
}

/// `clipforge.postiz` — hand a clip to Postiz's public agent endpoint.
fn postiz_node(node: &WorkflowNode, items: Vec<Item>, run: &RunCtx) -> Result<NodeOutput, NodeError> {
    let params = &node.parameters;
    let base = params
        .get("url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_end_matches('/').to_string())
        .unwrap_or_else(|| {
            run.env
                .get("POSTIZ_URL")
                .cloned()
                .unwrap_or_else(|| "http://localhost:3000".into())
        });
    let url = format!("{base}/api/public/agent");
    let api_key = params
        .get("apiKey")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| run.env.get("POSTIZ_AGENT_API_KEY").cloned())
        .unwrap_or_default();

    let mut out = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let ctx = item_ctx(run, item, index);
        let text = eval_string(params.get("text").unwrap_or(&Value::Null), &ctx);
        let payload = json!({ "text": text, "apiKey": api_key });
        out.push(Item {
            json: json!({
                "json": {
                    "request": payload,
                    "url": url,
                }
            }),
        });
    }
    Ok(NodeOutput::single(out))
}

/// `clipforge.clip` — pass the clip payload through, adding any fields the
/// node asks for.
fn clip_node(node: &WorkflowNode, items: Vec<Item>, run: &RunCtx) -> Result<NodeOutput, NodeError> {
    let params = &node.parameters;
    let mut out = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let ctx = item_ctx(run, item, index);
        let mut payload = item.payload().clone();
        if let Some(fields) = params.get("fields").and_then(|v| v.as_object()) {
            if let Value::Object(map) = &mut payload {
                for (k, v) in fields {
                    map.insert(k.clone(), eval_param(v, &ctx));
                }
            }
        }
        out.push(Item {
            json: json!({ "json": payload }),
        });
    }
    Ok(NodeOutput::single(out))
}

/// Evaluate a boolean parameter of a node, defaulting to `false`.
pub fn node_flag(node: &WorkflowNode, key: &str, ctx: &EvalCtx) -> bool {
    match node.parameters.get(key) {
        Some(v) => eval_bool(v, ctx),
        None => false,
    }
}
