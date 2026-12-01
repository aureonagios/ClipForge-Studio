//! The workflow model — a faithful subset of n8n's JSON format.
//!
//! The point of matching n8n's format exactly is compatibility: a workflow
//! exported from n8n (or the ones in `integrations/n8n/workflows/`) must load
//! and run here without a conversion step.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;

/// One item flowing between nodes. n8n wraps every payload in `{json: …}`;
/// we keep the same shape so expressions like `$json.clip.kind` work.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Item {
    pub json: Value,
}

impl Item {
    pub fn new(json: Value) -> Self {
        // n8n always wraps: a bare object becomes `{json: {…}}`.
        let json = if json.get("json").is_some() {
            json
        } else {
            let mut m = Map::new();
            m.insert("json".into(), json);
            Value::Object(m)
        };
        Item { json }
    }

    /// The inner payload of an item (the part `$json` refers to).
    pub fn payload(&self) -> &Value {
        self.json.get("json").unwrap_or(&self.json)
    }

    pub fn payload_mut(&mut self) -> &mut Value {
        let key = if self.json.get("json").is_some() { "json" } else { "" };
        if key.is_empty() {
            &mut self.json
        } else {
            self.json.get_mut(key).unwrap()
        }
    }
}

/// A node in the workflow graph.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowNode {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub node_type: String,
    #[serde(rename = "typeVersion", default)]
    pub type_version: Value,
    #[serde(default)]
    pub parameters: Value,
    #[serde(default)]
    pub position: Vec<f64>,
    /// `onError: continueRegularOutput` — keep going when the node fails.
    #[serde(rename = "onError", default)]
    pub on_error: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    /// The webhook path, for `n8n-nodes-base.webhook` nodes.
    #[serde(rename = "webhookId", default)]
    pub webhook_id: Option<String>,
}

impl WorkflowNode {
    /// The last segment of the type — `n8n-nodes-base.if` → `if`.
    pub fn kind(&self) -> &str {
        self.node_type.rsplit('.').next().unwrap_or(&self.node_type)
    }

    pub fn param(&self, path: &str) -> Option<&Value> {
        self.parameters.get(path)
    }
}

/// A connection from one node's output to another node's input.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeRef {
    #[serde(rename = "node")]
    pub node: String,
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub index: usize,
}

/// Connections: node name → output kind → output index → edges.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Connections {
    #[serde(flatten)]
    pub map: HashMap<String, HashMap<String, Vec<Vec<EdgeRef>>>>,
}

impl Connections {
    /// The edges leaving `node` on output `index` of output kind `kind`
    /// (n8n calls the normal output kind `main`).
    pub fn edges(&self, node: &str, kind: &str, index: usize) -> Vec<&EdgeRef> {
        self.map
            .get(node)
            .and_then(|kinds| {
                kinds.get(kind).or_else(|| {
                    // Fall back to `main` when a node only declares one kind.
                    if kind != "main" {
                        kinds.get("main")
                    } else {
                        None
                    }
                })
            })
            .and_then(|outputs| outputs.get(index))
            .map(|v| v.iter().collect())
            .unwrap_or_default()
    }

    /// Every node that has at least one incoming edge.
    pub fn targets(&self) -> Vec<&str> {
        let mut out = Vec::new();
        for kinds in self.map.values() {
            for outputs in kinds.values() {
                for branch in outputs {
                    for edge in branch {
                        out.push(edge.node.as_str());
                    }
                }
            }
        }
        out
    }
}

/// A whole workflow.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workflow {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub nodes: Vec<WorkflowNode>,
    #[serde(default)]
    pub connections: Connections,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub settings: Value,
    #[serde(default)]
    pub tags: Vec<Value>,
}

impl Workflow {
    pub fn node(&self, name: &str) -> Option<&WorkflowNode> {
        self.nodes.iter().find(|n| n.name == name)
    }

    /// The node an execution starts at: the one nothing points to.
    pub fn trigger(&self) -> Option<&WorkflowNode> {
        let incoming = self.connections.targets();
        self.nodes
            .iter()
            .find(|n| !incoming.contains(&n.name.as_str()))
            .or_else(|| self.nodes.first())
    }

    /// Load from n8n's own JSON.
    pub fn from_json(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }
}

/// The status of a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Running,
    Success,
    Error,
    Waiting,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunRecord {
    pub id: String,
    pub workflow_id: String,
    pub workflow_name: String,
    pub status: RunStatus,
    pub mode: String,
    pub started_at: String,
    pub stopped_at: Option<String>,
    pub error: Option<String>,
    /// Per-node item log, in execution order.
    pub steps: Vec<StepRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StepRecord {
    pub node: String,
    pub node_type: String,
    pub items_in: usize,
    pub items_out: usize,
    pub branch: usize,
    pub error: Option<String>,
    pub at: String,
}
