//! The workflow executor.
//!
//! A run walks the workflow graph in topological order. Each node receives the
//! items produced by the nodes that feed it and produces items per output
//! branch. A node with no incoming items is skipped, exactly as n8n does —
//! which is what makes an `if` node's unused branch harmless.

use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;

use crate::model::{Item, RunStatus, StepRecord, Workflow, WorkflowNode};
use crate::nodes::{run_node, NodeError, NodeOutput, PauseRequest, RunCtx};

/// Everything a run needs from its surroundings.
#[derive(Clone)]
pub struct Engine {
    pub env: HashMap<String, String>,
    pub vars: HashMap<String, Value>,
    pub http: reqwest::Client,
    /// Test hook: a `form` node merges this into the item instead of pausing.
    pub form_autofill: Option<Value>,
    /// Scales `wait` node durations (1.0 = real time).
    pub wait_scale: f64,
    /// Hard ceiling for a single wait, in milliseconds.
    pub max_wait_ms: u64,
}

impl Default for Engine {
    fn default() -> Self {
        Engine {
            env: std::env::vars().collect(),
            vars: HashMap::new(),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .unwrap_or_default(),
            form_autofill: None,
            wait_scale: 1.0,
            max_wait_ms: 300_000,
        }
    }
}

/// The outcome of a run.
#[derive(Debug, Default)]
pub struct RunResult {
    pub status: Option<RunStatus>,
    pub steps: Vec<StepRecord>,
    pub error: Option<String>,
    /// Set when the run is waiting for a form submission.
    pub pause: Option<PauseRequest>,
    /// The items that came out of the last node that ran.
    pub final_items: Vec<Item>,
}

impl RunResult {
    fn now() -> String {
        chrono::Utc::now().to_rfc3339()
    }
}

/// An incoming edge: `source` feeds this node through `source`'s branch.
#[derive(Debug, Clone)]
pub struct InEdge {
    source: String,
    branch: usize,
}

/// Run a workflow from its trigger node with the given seed items.
pub async fn execute(
    engine: &Engine,
    workflow: &Workflow,
    seed_items: Vec<Item>,
    run_index: usize,
) -> RunResult {
    let start = match workflow.trigger() {
        Some(n) => n.name.clone(),
        None => {
            return RunResult {
                status: Some(RunStatus::Error),
                error: Some("workflow has no nodes".into()),
                ..Default::default()
            }
        }
    };
    execute_from(engine, workflow, &start, seed_items, run_index, false).await
}

/// Run a workflow starting at `start_node`.
///
/// `passthrough` means the start node is *not* executed — its output is the
/// seed items. That is how a paused run resumes after a form is submitted.
pub async fn execute_from(
    engine: &Engine,
    workflow: &Workflow,
    start_node: &str,
    seed_items: Vec<Item>,
    run_index: usize,
    passthrough: bool,
) -> RunResult {
    let mut result = RunResult {
        status: Some(RunStatus::Running),
        ..Default::default()
    };

    let order = match topological_order(workflow) {
        Ok(o) => o,
        Err(e) => {
            result.status = Some(RunStatus::Error);
            result.error = Some(e);
            return result;
        }
    };
    let order = match order.iter().position(|n| n == start_node) {
        Some(i) => order[i..].to_vec(),
        None => {
            result.status = Some(RunStatus::Error);
            result.error = Some(format!("node `{start_node}` is not part of this workflow"));
            return result;
        }
    };

    let incoming = incoming_edges(workflow);
    let mut run = RunCtx {
        env: engine.env.clone(),
        vars: engine.vars.clone(),
        now: RunResult::now(),
        run_index,
        node_outputs: HashMap::new(),
        http: engine.http.clone(),
        form_autofill: engine.form_autofill.clone(),
        wait_scale: engine.wait_scale,
        max_wait_ms: engine.max_wait_ms,
    };

    // Items produced by each node, per branch.
    let mut produced: HashMap<String, Vec<Vec<Item>>> = HashMap::new();
    // Every item a node produced, flattened — this is what `$('Node')` reads.
    let mut flattened: HashMap<String, Vec<Item>> = HashMap::new();

    let mut skip_start = passthrough;
    // The first node of the run is fed by the seed items.
    let mut is_first = !passthrough;

    for name in order {
        let node = match workflow.node(&name) {
            Some(n) => n,
            None => continue,
        };

        // Collect the incoming items.
        let mut input: Vec<Item> = Vec::new();
        if is_first {
            // The start node is fed by the run itself.
            input = seed_items.clone();
            is_first = false;
        } else if let Some(edges) = incoming.get(&name) {
            for edge in edges {
                if let Some(branches) = produced.get(&edge.source) {
                    if let Some(items) = branches.get(edge.branch) {
                        input.extend(items.iter().cloned());
                    }
                }
            }
        }

        if skip_start {
            // The seed items are this node's output.
            skip_start = false;
            produced.insert(name.clone(), vec![seed_items.clone()]);
            flattened.insert(name.clone(), seed_items.clone());
            run.node_outputs.insert(name.clone(), seed_items.clone());
            continue;
        }

        if input.is_empty() {
            // Nothing reached this node — n8n skips it.
            result.steps.push(StepRecord {
                node: name.clone(),
                node_type: node.node_type.clone(),
                items_in: 0,
                items_out: 0,
                branch: 0,
                error: None,
                at: RunResult::now(),
            });
            continue;
        }

        let items_in = input.len();
        let outcome: Result<NodeOutput, NodeError> = run_node(node, input.clone(), &run).await;

        let output = match outcome {
            Ok(o) => o,
            Err(err) => {
                let on_error = node.on_error.clone().unwrap_or_default();
                match on_error.as_str() {
                    "continueRegularOutput" => {
                        // n8n keeps the workflow going and passes the input on.
                        result.steps.push(StepRecord {
                            node: name.clone(),
                            node_type: node.node_type.clone(),
                            items_in,
                            items_out: items_in,
                            branch: 0,
                            error: Some(err.message.clone()),
                            at: RunResult::now(),
                        });
                        produced.insert(name.clone(), vec![input.clone()]);
                        flattened.insert(name.clone(), input.clone());
                        run.node_outputs.insert(name.clone(), input.clone());
                        continue;
                    }
                    "continueErrorOutput" => {
                        result.steps.push(StepRecord {
                            node: name.clone(),
                            node_type: node.node_type.clone(),
                            items_in,
                            items_out: 1,
                            branch: 1,
                            error: Some(err.message.clone()),
                            at: RunResult::now(),
                        });
                        let mut payload = serde_json::Map::new();
                        payload.insert("error".into(), Value::String(err.message.clone()));
                        produced.insert(
                            name.clone(),
                            vec![Vec::new(), vec![Item { json: serde_json::json!({ "json": Value::Object(payload) }) }]],
                        );
                        continue;
                    }
                    _ => {
                        result.steps.push(StepRecord {
                            node: name.clone(),
                            node_type: node.node_type.clone(),
                            items_in,
                            items_out: 0,
                            branch: 0,
                            error: Some(err.message.clone()),
                            at: RunResult::now(),
                        });
                        result.status = Some(RunStatus::Error);
                        result.error = Some(format!("{}: {}", node.name, err.message));
                        return result;
                    }
                }
            }
        };

        if let Some(pause) = output.pause {
            result.steps.push(StepRecord {
                node: name.clone(),
                node_type: node.node_type.clone(),
                items_in,
                items_out: 0,
                branch: 0,
                error: None,
                at: RunResult::now(),
            });
            result.status = Some(RunStatus::Waiting);
            result.pause = Some(pause);
            return result;
        }

        let total_out: usize = output.branches.iter().map(|b| b.len()).sum();
        result.steps.push(StepRecord {
            node: name.clone(),
            node_type: node.node_type.clone(),
            items_in,
            items_out: total_out,
            branch: 0,
            error: None,
            at: RunResult::now(),
        });

        let mut flat = Vec::new();
        for branch in &output.branches {
            flat.extend(branch.iter().cloned());
        }
        if !flat.is_empty() {
            result.final_items = flat.clone();
        }
        flattened.insert(name.clone(), flat.clone());
        run.node_outputs.insert(name.clone(), flat.clone());
        produced.insert(name.clone(), output.branches);
    }

    if result.status == Some(RunStatus::Running) {
        result.status = Some(RunStatus::Success);
    }
    result
}

/// Merge a form submission into the items a paused run was holding.
pub fn apply_form_response(items: &[Item], fields: &Value) -> Vec<Item> {
    let mut out = Vec::new();
    for item in items {
        let mut payload = item.payload().clone();
        if let (Value::Object(map), Value::Object(fields)) = (&mut payload, fields) {
            for (k, v) in fields {
                map.insert(k.clone(), v.clone());
            }
        }
        out.push(Item {
            json: serde_json::json!({ "json": payload }),
        });
    }
    out
}

/// Order the nodes so every node comes after the nodes it depends on.
pub fn topological_order(workflow: &Workflow) -> Result<Vec<String>, String> {
    let names: Vec<String> = workflow.nodes.iter().map(|n| n.name.clone()).collect();
    let index: HashMap<&str, usize> = names
        .iter()
        .enumerate()
        .map(|(i, n)| (n.as_str(), i))
        .collect();

    let mut outgoing: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut indegree: HashMap<&str, usize> = names.iter().map(|n| (n.as_str(), 0)).collect();

    for (source, kinds) in &workflow.connections.map {
        if !index.contains_key(source.as_str()) {
            continue;
        }
        for outputs in kinds.values() {
            for branch in outputs {
                for edge in branch {
                    if let Some(&target) = index.get(edge.node.as_str()) {
                        let _ = target;
                        outgoing
                            .entry(source.as_str())
                            .or_default()
                            .push(edge.node.as_str());
                        *indegree.entry(edge.node.as_str()).or_insert(0) += 1;
                    }
                }
            }
        }
    }

    // Kahn's algorithm, ties broken by the workflow's own node order.
    let mut ready: Vec<&str> = names
        .iter()
        .filter(|n| indegree.get(n.as_str()).copied().unwrap_or(0) == 0)
        .map(|n| n.as_str())
        .collect();
    ready.sort_by_key(|n| index.get(n).copied().unwrap_or(usize::MAX));

    let mut order: Vec<String> = Vec::new();
    while let Some(name) = ready.first().copied() {
        ready.remove(0);
        order.push(name.to_string());
        let mut newly: Vec<&str> = Vec::new();
        for target in outgoing.get(name).cloned().unwrap_or_default() {
            let d = indegree.entry(target).or_insert(0);
            if *d > 0 {
                *d -= 1;
            }
            if *d == 0 {
                newly.push(target);
            }
        }
        newly.sort_by_key(|n| index.get(n).copied().unwrap_or(usize::MAX));
        for n in newly {
            if !ready.contains(&n) {
                ready.push(n);
            }
        }
        ready.sort_by_key(|n| index.get(n).copied().unwrap_or(usize::MAX));
    }

    if order.len() != names.len() {
        let missing: Vec<&str> = names
            .iter()
            .map(|s| s.as_str())
            .filter(|n| !order.iter().any(|o| o == n))
            .collect();
        return Err(format!(
            "workflow contains a cycle involving: {}",
            missing.join(", ")
        ));
    }
    Ok(order)
}

/// Incoming edges per node: which node feeds it, and through which branch.
pub fn incoming_edges(workflow: &Workflow) -> HashMap<String, Vec<InEdge>> {
    let mut incoming: HashMap<String, Vec<InEdge>> = HashMap::new();
    for (source, kinds) in &workflow.connections.map {
        for outputs in kinds.values() {
            for (branch_index, branch) in outputs.iter().enumerate() {
                for edge in branch {
                    incoming
                        .entry(edge.node.clone())
                        .or_default()
                        .push(InEdge {
                            source: source.clone(),
                            branch: branch_index,
                        });
                }
            }
        }
    }
    incoming
}

/// The webhook path a workflow listens on, if it has a webhook node.
pub fn webhook_paths(workflow: &Workflow) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for node in &workflow.nodes {
        if node.kind() == "webhook" {
            if let Some(path) = node
                .parameters
                .get("path")
                .and_then(|v| v.as_str())
                .map(|s| s.trim_start_matches('/').to_string())
            {
                let method = node
                    .parameters
                    .get("httpMethod")
                    .and_then(|v| v.as_str())
                    .unwrap_or("POST")
                    .to_ascii_uppercase();
                out.push((method, path));
            }
        }
    }
    out
}

/// The node a workflow starts at, preferring a webhook node.
pub fn start_node(workflow: &Workflow) -> Option<&WorkflowNode> {
    workflow
        .nodes
        .iter()
        .find(|n| n.kind() == "webhook")
        .or_else(|| workflow.trigger())
}
