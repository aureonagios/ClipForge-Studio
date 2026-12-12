//! The Conway Automaton, as a tool the ClipForge agent can call.
//!
//! Conway Research's automaton is a whole agent runtime of its own: a wallet,
//! a credit balance, a heartbeat daemon, self-replication and self-modification.
//! ClipForge borrows exactly one piece of it -- the **general harness**, the
//! worker loop with its own tool set (exec, read_file, write_file, task_done)
//! and its own policy rules (command safety, path protection, injection defence).
//!
//! The harness lives behind a small Node bridge
//! (`apps/automaton-bridge/src/run.mjs`). It is a separate process on purpose:
//! the automaton is third-party code, and it must not be able to take the API
//! down with it.
//!
//! The tools only exist when `CLIPFORGE_AUTOMATON_BRIDGE` points at that
//! script. Without it the model never sees them and nothing changes.

use serde_json::{json, Value};
use tokio::process::Command;
use tokio::time::{timeout, Duration};

use super::config::config;

/// Whether the automaton is wired in at all.
pub fn enabled() -> bool {
    !config().automaton.bridge.trim().is_empty()
}

/// The tools the model may call, when the automaton is wired in.
pub fn tool_definitions() -> Vec<Value> {
    if !enabled() {
        return Vec::new();
    }
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "automaton_status",
                "description": "Ask the Conway Automaton runtime how it is: its name, its state, how many turns it has taken, and how many tools and skills it has. Look here before handing it work.",
                "parameters": { "type": "object", "properties": {}, "required": [] }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "automaton_run",
                "description": "Hand one piece of work to the Conway Automaton runtime and get its answer back. It has its own shell, its own files and its own safety rules. Good for research and scratch work; it cannot touch the studio itself.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": { "type": "string", "description": "What the automaton should do" }
                    },
                    "required": ["prompt"]
                }
            }
        }),
    ]
}

/// Run one automaton tool.
pub async fn run(name: &str, args: &Value) -> Result<String, String> {
    let cfg = config();
    let bridge = cfg.automaton.bridge.trim().to_string();
    if bridge.is_empty() {
        return Err("the Conway Automaton is not configured".into());
    }

    let mut command = Command::new("node");
    command.arg(&bridge);
    match name {
        "automaton_status" => {
            command.arg("--status");
        }
        "automaton_run" => {
            let prompt = args
                .get("prompt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if prompt.is_empty() {
                return Err("the prompt was empty".into());
            }
            command.arg("--prompt").arg(prompt);
        }
        other => return Err(format!("there is no automaton tool called {other}")),
    }
    // The bridge inherits the API's environment, so AUTOMATON_ROOT,
    // AUTOMATON_LLM_BASE_URL and the rest are configured in one place.
    command.current_dir(&cfg.paths.repo_root);
    command.kill_on_drop(true);

    let timeout_ms = cfg.automaton.timeout_ms.max(1_000);
    let output = timeout(Duration::from_millis(timeout_ms), command.output())
        .await
        .map_err(|_| format!("the automaton did not answer within {timeout_ms} ms"))?
        .map_err(|e| format!("could not start the automaton bridge: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let last = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_string();
    if last.is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "the automaton said nothing{}{}",
            if stderr.trim().is_empty() { "" } else { ": " },
            stderr.trim().chars().take(300).collect::<String>()
        ));
    }

    let parsed: Value = serde_json::from_str(&last)
        .map_err(|e| format!("the automaton answered something unreadable: {e}"))?;

    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let message = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("the automaton did not do the job")
            .to_string();
        return Err(message);
    }

    Ok(answer_of(name, &parsed))
}

/// The text the model reads.
fn answer_of(name: &str, parsed: &Value) -> String {
    if name == "automaton_status" {
        return serde_json::to_string_pretty(parsed).unwrap_or_else(|_| parsed.to_string());
    }
    let output = parsed
        .get("output")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let turns = parsed.get("turns").and_then(|v| v.as_i64()).unwrap_or(0);
    let ms = parsed.get("durationMs").and_then(|v| v.as_i64()).unwrap_or(0);
    let artifacts = parsed
        .get("artifacts")
        .and_then(|v| v.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|item| item.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    let mut text = output;
    if !artifacts.is_empty() {
        text.push_str(&format!("\n\nFiles it left behind: {artifacts}"));
    }
    text.push_str(&format!("\n\n({turns} turn(s), {ms} ms)"));
    text
}
