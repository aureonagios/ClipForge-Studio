//! The ClipForge agent.
//!
//! One loop: the model is handed the conversation and the list of things it
//! may do; it asks for one or more of them; they run for real; the results go
//! back; the model decides what to do next.
//!
//! Two ideas make it more than a chatbot:
//!
//! * **Sub-agents** — the model can call `spawn_subtask` to hand a piece of
//!   work to a child agent, which runs in the background with its own
//!   conversation. The parent can wait for it and use what it found.
//! * **Scheduled tasks** — a task can carry a schedule. The runner inside the
//!   API picks it up when it is due, over and over, so "do this every day" is
//!   a thing the product does by itself.

use serde_json::{json, Value};

use super::ids::{new_id, now_iso};
use super::llm::Llm;
use super::logger;
use super::routes::{self, AppState};
use super::scheduler::iso_from_ms;

// ─────────────────────────────────────────────────────────────────────────────
// the tools the model may call
// ─────────────────────────────────────────────────────────────────────────────
fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": properties,
                "required": required,
            }
        }
    })
}

/// Every tool, with the schema the model sees.
pub fn tool_definitions() -> Vec<Value> {
    let mut tools = vec![
        tool(
            "list_sources",
            "List every source video that has been brought into the studio.",
            json!({}),
            &[],
        ),
        tool(
            "list_clips",
            "List the rendered clips. Optionally filter by kind (short or long) or by source.",
            json!({
                "kind": { "type": "string", "enum": ["short", "long"] },
                "sourceId": { "type": "string" },
            }),
            &[],
        ),
        tool(
            "list_jobs",
            "List the render jobs and how far along they are.",
            json!({}),
            &[],
        ),
        tool(
            "get_status",
            "The studio status: the queue, the jobs, the engines and the integrations.",
            json!({}),
            &[],
        ),
        tool(
            "system_report",
            "The health of the whole studio: the database, the render engines, the workflow engine, Postiz, the publish scheduler, the agent and the security settings. Look here first.",
            json!({}),
            &[],
        ),
        tool(
            "add_source",
            "Bring a new video in from a URL (YouTube, TikTok, Instagram, a direct .mp4 link …).",
            json!({
                "url": { "type": "string", "description": "The video URL" },
                "title": { "type": "string", "description": "An optional title" },
            }),
            &["url"],
        ),
        tool(
            "forge_clips",
            "Start a render job: cut a source into shorts (and optionally a long cut).",
            json!({
                "sourceId": { "type": "string" },
                "mode": { "type": "string", "enum": ["clips", "long", "both"] },
                "count": { "type": "number", "description": "How many shorts" },
                "targetSec": { "type": "number", "description": "Target length of a short, in seconds" },
                "engine": { "type": "string", "enum": ["auto", "ffmpeg", "digiclip"] },
                "headline": { "type": "string", "description": "Optional text burned into the clip" },
            }),
            &["sourceId"],
        ),
        tool(
            "cancel_job",
            "Cancel a queued or running render job.",
            json!({ "jobId": { "type": "string" } }),
            &["jobId"],
        ),
        tool(
            "queue_publish",
            "Put a clip on the publish queue — now, or at a given time.",
            json!({
                "clipId": { "type": "string" },
                "provider": { "type": "string", "description": "instagram, youtube, tiktok …" },
                "integrationId": { "type": "string" },
                "account": { "type": "string" },
                "publishAt": { "type": "string", "description": "ISO time; omit to publish now" },
            }),
            &["clipId", "provider", "integrationId"],
        ),
        tool(
            "list_queue",
            "List the publish queue: what is waiting, what went out, what failed.",
            json!({}),
            &[],
        ),
        tool(
            "retry_publish",
            "Try a failed publish again.",
            json!({ "publishId": { "type": "string" } }),
            &["publishId"],
        ),
        tool(
            "spawn_subtask",
            "Hand a piece of work to a sub-agent. It runs on its own and reports back.",
            json!({
                "title": { "type": "string" },
                "prompt": { "type": "string", "description": "What the sub-agent should do" },
                "wait": { "type": "boolean", "description": "Wait for it and read the answer" },
            }),
            &["prompt"],
        ),
        tool(
            "check_subtask",
            "Read what a sub-agent found.",
            json!({ "taskId": { "type": "string" } }),
            &["taskId"],
        ),
        tool(
            "finish",
            "Answer the user. Call this when the work is done.",
            json!({ "summary": { "type": "string" } }),
            &["summary"],
        ),
    ];
    // The Conway Automaton, when it is wired in.
    tools.extend(super::automaton::tool_definitions());
    tools
}

/// The system prompt — what the model is, and what it may do.
pub fn system_prompt() -> String {
    [
        "You are the ClipForge Studio agent. You run a video studio: long videos come in,",
        "the studio cuts them into short vertical clips and long cuts, and the clips go",
        "out to social channels through Postiz or through a workflow.",
        "",
        "Rules:",
        "- Use the tools to look at the real state. Never invent clips, jobs or numbers.",
        "- Start with system_report: it tells you what is up and what is broken.",
        "- When the user asks for clips, find a source first (list_sources), then forge them",
        "  (forge_clips), then check the queue.",
        "- When the user asks to publish, queue_publish with the provider and the account.",
        "- Break big work into pieces with spawn_subtask when it helps, then check_subtask.",
        "- When everything is done, call finish with a short, concrete summary.",
        "- Be brief. The user is looking at a dashboard.",
    ]
    .join("\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// running the tools
// ─────────────────────────────────────────────────────────────────────────────
fn arg_str(args: &Value, key: &str) -> String {
    args.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string()
}

fn arg_f64(args: &Value, key: &str, fallback: f64) -> f64 {
    args.get(key)
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .unwrap_or(fallback)
}

async fn run_tool(state: &AppState, name: &str, args: Value) -> Result<String, String> {
    match name {
        "list_sources" => {
            let guard = state.db.lock().map_err(|e| e.to_string())?;
            let rows = guard.all(
                "SELECT id, title, platform, duration_sec, status, created_at FROM sources ORDER BY created_at DESC",
                &[],
            );
            Ok(rows_text(rows))
        }
        "list_clips" => {
            let kind = arg_str(&args, "kind");
            let source = arg_str(&args, "sourceId");
            let mut sql = String::from(
                "SELECT id, job_id, kind, title, caption, start_sec, end_sec, duration_sec, score, published, file_path FROM clips",
            );
            let mut params: Vec<String> = Vec::new();
            let mut where_parts: Vec<String> = Vec::new();
            if !kind.is_empty() {
                where_parts.push("kind = ?".to_string());
                params.push(kind);
            }
            if !source.is_empty() {
                where_parts.push("source_id = ?".to_string());
                params.push(source);
            }
            if !where_parts.is_empty() {
                sql.push_str(" WHERE ");
                sql.push_str(&where_parts.join(" AND "));
            }
            sql.push_str(" ORDER BY created_at DESC LIMIT 100");
            let guard = state.db.lock().map_err(|e| e.to_string())?;
            let refs: Vec<&dyn rusqlite::ToSql> =
                params.iter().map(|p| p as &dyn rusqlite::ToSql).collect();
            let rows = guard.all(&sql, &refs);
            Ok(rows_text(rows))
        }
        "list_jobs" => {
            let guard = state.db.lock().map_err(|e| e.to_string())?;
            let rows = guard.all(
                "SELECT id, source_id, status, mode, progress, stage, error, created_at FROM jobs ORDER BY created_at DESC LIMIT 50",
                &[],
            );
            Ok(rows_text(rows))
        }
        "get_status" => {
            let guard = state.db.lock().map_err(|e| e.to_string())?;
            let jobs = guard.all(
                "SELECT status, COUNT(*) as n FROM jobs GROUP BY status",
                &[],
            );
            let clips = guard
                .get("SELECT COUNT(*) as n FROM clips", &[])
                .and_then(|v| v.get("n").and_then(|n| n.as_i64()))
                .unwrap_or(0);
            drop(guard);
            Ok(json!({
                "ok": true,
                "jobs": jobs,
                "clips": clips,
                "queue": state.queue.stats(),
            })
            .to_string())
        }
        "system_report" => {
            let report = routes::system_report(state).await;
            Ok(report.to_string())
        }
        "add_source" => {
            let url = arg_str(&args, "url");
            let title = arg_str(&args, "title");
            let response = routes::create_source(
                axum::extract::State(state.clone()),
                axum::extract::Extension(super::auth::CurrentUser::machine()),
                axum::Json(json!({ "url": url, "title": title })),
            )
            .await;
            Ok(format!("HTTP {} — {}", response.status(), body_of(response).await))
        }
        "forge_clips" => {
            let source_id = arg_str(&args, "sourceId");
            let mode = {
                let m = arg_str(&args, "mode");
                if m.is_empty() { "clips".to_string() } else { m }
            };
            let count = arg_f64(&args, "count", 3.0);
            let target = arg_f64(&args, "targetSec", 30.0);
            let engine = {
                let e = arg_str(&args, "engine");
                if e.is_empty() { "auto".to_string() } else { e }
            };
            let headline = arg_str(&args, "headline");
            let payload = json!({
                "sourceId": source_id,
                "mode": mode,
                "count": count,
                "targetSec": target,
                "minSec": (target * 0.5).round().max(8.0),
                "maxSec": (target * 1.8).round(),
                "engine": engine,
                "headline": headline,
                "progressBar": true,
                "fit": "blur",
            });
            let response = routes::create_job(
                axum::extract::State(state.clone()),
                axum::extract::Extension(super::auth::CurrentUser::machine()),
                axum::Json(payload),
            )
            .await;
            Ok(format!("HTTP {} — {}", response.status(), body_of(response).await))
        }
        "cancel_job" => {
            let job_id = arg_str(&args, "jobId");
            let response = routes::cancel_job(
                axum::extract::State(state.clone()),
                axum::extract::Path(job_id),
            )
            .await;
            Ok(format!("HTTP {} — {}", response.status(), body_of(response).await))
        }
        "queue_publish" => {
            let payload = json!({
                "clipId": arg_str(&args, "clipId"),
                "provider": arg_str(&args, "provider"),
                "integrationId": arg_str(&args, "integrationId"),
                "account": arg_str(&args, "account"),
                "publishAt": arg_str(&args, "publishAt"),
            });
            let response = routes::enqueue_publish(
                axum::extract::State(state.clone()),
                axum::extract::Extension(super::auth::CurrentUser::machine()),
                axum::Json(payload),
            )
            .await;
            Ok(format!("HTTP {} — {}", response.status(), body_of(response).await))
        }
        "list_queue" => {
            let guard = state.db.lock().map_err(|e| e.to_string())?;
            let rows = guard.all(
                "SELECT id, clip_id, provider, status, scheduled_at, published_at, attempts, error FROM publish_queue ORDER BY created_at DESC LIMIT 100",
                &[],
            );
            Ok(rows_text(rows))
        }
        "retry_publish" => {
            let publish_id = arg_str(&args, "publishId");
            let response = routes::retry_publish(
                axum::extract::State(state.clone()),
                axum::extract::Path(publish_id),
            )
            .await;
            Ok(format!("HTTP {} — {}", response.status(), body_of(response).await))
        }
        "spawn_subtask" => {
            let title = arg_str(&args, "title");
            let prompt = arg_str(&args, "prompt");
            let wait = args
                .get("wait")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let task = create_task(state, &title, &prompt, None, None)?;
            let id = task["id"].as_str().unwrap_or("").to_string();
            if wait {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);
                loop {
                    let current = get_task(state, &id)?;
                    let status = current["status"].as_str().unwrap_or("");
                    if status == "done" || status == "failed" {
                        return Ok(current.to_string());
                    }
                    if std::time::Instant::now() >= deadline {
                        return Ok(format!(
                            "{}",
                            json!({ "id": id, "status": "still running", "note": "carry on and check_subtask later" })
                        ));
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                }
            }
            Ok(json!({ "id": id, "status": "started" }).to_string())
        }
        "check_subtask" => {
            let task_id = arg_str(&args, "taskId");
            Ok(get_task(state, &task_id)?.to_string())
        }
        "finish" => {
            let summary = arg_str(&args, "summary");
            Ok(json!({ "done": true, "summary": summary }).to_string())
        }
        "automaton_status" | "automaton_run" => super::automaton::run(name, &args).await,
        other => Err(format!("there is no tool called {}", other)),
    }
}

/// A list of rows, as the text the model reads.
fn rows_text(rows: Vec<Value>) -> String {
    Value::Array(rows).to_string()
}

/// The body of a response, as text.
async fn body_of(response: axum::response::Response) -> String {
    let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
        .await
        .unwrap_or_default();
    String::from_utf8_lossy(&bytes).to_string()
}

// ─────────────────────────────────────────────────────────────────────────────
// the agent loop
// ─────────────────────────────────────────────────────────────────────────────
/// Run the agent until it answers.
pub async fn run(state: &AppState, mut messages: Vec<Value>, max_rounds: usize) -> Result<Value, String> {
    let llm = Llm::from_config();
    if !llm.configured() {
        return Err(
            "no language model is configured — set CLIPFORGE_LLM_API_KEY, or point CLIPFORGE_LLM_BASE_URL at a local model (Ollama, LM Studio …)"
                .to_string(),
        );
    }
    if !messages
        .iter()
        .any(|m| m.get("role").and_then(|r| r.as_str()) == Some("system"))
    {
        messages.insert(0, json!({ "role": "system", "content": system_prompt() }));
    }

    let tools = tool_definitions();
    let mut steps: Vec<Value> = Vec::new();
    let mut calls_made: Vec<Value> = Vec::new();

    for _ in 0..max_rounds.max(1) {
        let assistant = llm.complete(&messages, &tools).await?;
        messages.push(assistant.clone());

        let calls = assistant
            .get("tool_calls")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        if calls.is_empty() {
            let reply = assistant
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            return Ok(json!({
                "reply": reply,
                "steps": steps,
                "toolCalls": calls_made,
                "messages": messages,
            }));
        }

        for call in calls {
            let id = call
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let name = call["function"]["name"].as_str().unwrap_or("").to_string();
            let arguments = call["function"]["arguments"].as_str().unwrap_or("{}");
            let args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
            let outcome = run_tool(state, &name, args.clone()).await;
            let content = match outcome {
                Ok(text) => text,
                Err(e) => format!("that tool failed: {}", e),
            };
            steps.push(json!({ "tool": name, "args": args, "result": content }));
            calls_made.push(json!({ "tool": name, "args": args }));
            messages.push(json!({
                "role": "tool",
                "tool_call_id": id,
                "name": name,
                "content": content,
            }));
        }
    }

    Err("the agent did not finish — too many rounds".to_string())
}

// ─────────────────────────────────────────────────────────────────────────────
// tasks — the autonomous part
// ─────────────────────────────────────────────────────────────────────────────
/// Create a task.
pub fn create_task(
    state: &AppState,
    title: &str,
    prompt: &str,
    schedule: Option<u64>,
    parent_id: Option<&str>,
) -> Result<Value, String> {
    let id = new_id("task");
    let now = now_iso();
    let schedule_text = schedule.map(|s| s.to_string()).unwrap_or_default();
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard.execute(
        "INSERT INTO agent_tasks (id, title, prompt, status, schedule, parent_id, attempts, next_run_at, created_at, updated_at) \
         VALUES (?1,?2,?3,?4,?5,?6,0,?7,?8,?9)",
        &[
            &id,
            &title.to_string(),
            &prompt.to_string(),
            &"queued".to_string(),
            &schedule_text,
            &parent_id.unwrap_or("").to_string(),
            &now,
            &now,
            &now,
        ],
    );
    drop(guard);
    get_task(state, &id)
}

/// One task.
pub fn get_task(state: &AppState, id: &str) -> Result<Value, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    Ok(guard
        .get(
            "SELECT id, title, prompt, status, schedule, parent_id, result, error, attempts, next_run_at, created_at, updated_at FROM agent_tasks WHERE id = ?1",
            &[&id.to_string()],
        )
        .unwrap_or(Value::Null))
}

/// Every task.
pub fn list_tasks(state: &AppState, owner: Option<&str>) -> Vec<Value> {
    let guard = match state.db.lock() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    // Other people's tasks are hidden in the query, so the LIMIT counts the
    // rows this person may actually see.
    let columns = "id, title, prompt, status, schedule, parent_id, result, error, attempts, next_run_at, created_at, updated_at";
    match super::auth::scope_clause("task", "id", owner) {
        Some((clause, args)) => guard.all(
            &format!(
                "SELECT {columns} FROM agent_tasks WHERE {clause} ORDER BY created_at DESC LIMIT 100"
            ),
            &args.iter().map(|a| a as &dyn rusqlite::ToSql).collect::<Vec<_>>(),
        ),
        None => guard.all(
            &format!("SELECT {columns} FROM agent_tasks ORDER BY created_at DESC LIMIT 100"),
            &[],
        ),
    }
}

/// The tasks that are due.
fn due_tasks(state: &AppState) -> Vec<Value> {
    let now = now_iso();
    let guard = match state.db.lock() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    guard.all(
        "SELECT id, title, prompt, schedule, parent_id FROM agent_tasks \
         WHERE status = 'queued' AND (next_run_at IS NULL OR next_run_at <= ?1) \
         ORDER BY created_at ASC LIMIT 20",
        &[&now],
    )
}

/// Run one task to completion and record what came out.
pub async fn run_task(state: &AppState, task: &Value) {
    let id = task["id"].as_str().unwrap_or("").to_string();
    let prompt = task["prompt"].as_str().unwrap_or("").to_string();
    let title = task["title"].as_str().unwrap_or("").to_string();
    let schedule = task
        .get("schedule")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<u64>().ok());

    {
        let guard = match state.db.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        guard.execute(
            "UPDATE agent_tasks SET status = 'running', attempts = attempts + 1, updated_at = ?1 WHERE id = ?2",
            &[&now_iso(), &id],
        );
    }
    logger::info("agent", &format!("running task {id} — {title}"));

    let messages = vec![json!({ "role": "user", "content": prompt })];
    let outcome = run(state, messages, 8).await;

    let (status, result, error, next_run) = match outcome {
        Ok(value) => {
            let reply = value
                .get("reply")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            match schedule {
                // A repeating task goes back in the queue.
                Some(seconds) => {
                    let next = iso_from_ms(super::scheduler::now_ms() + seconds as i64);
                    ("queued", reply, String::new(), next)
                }
                None => ("done", reply, String::new(), now_iso()),
            }
        }
        Err(e) => ("failed", String::new(), e, now_iso()),
    };

    let guard = match state.db.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    guard.execute(
        "UPDATE agent_tasks SET status = ?1, result = ?2, error = ?3, next_run_at = ?4, updated_at = ?5 WHERE id = ?6",
        &[
            &status.to_string(),
            &result,
            &error,
            &next_run,
            &now_iso(),
            &id,
        ],
    );
    logger::info("agent", &format!("task {id} finished — {status}"));
}

/// The background runner: it picks up the tasks that are due.
pub fn spawn_task_runner(state: AppState) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(20)).await;
            let due = due_tasks(&state);
            for task in due {
                let state = state.clone();
                let task = task.clone();
                tokio::spawn(async move {
                    run_task(&state, &task).await;
                });
            }
        }
    });
}
