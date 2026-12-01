//! Conformance tests for the Rust workflow engine.
//!
//! These run the *actual* workflow files that ship with ClipForge
//! (`integrations/n8n/workflows/*.json`) against a mock Postiz/Slack server,
//! so a change in either the engine or the workflows shows up here.

use axum::routing::post;
use axum::{Json, Router};
use clipforge_wf::engine::{self, Engine};
use clipforge_wf::model::{Item, RunStatus, Workflow};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// What the mock server received.
#[derive(Clone, Default)]
struct Received {
    posts: Vec<Value>,
    slacks: Vec<Value>,
}

/// Start a mock Postiz + Slack server. Returns its base URL.
async fn spawn_mock() -> (String, Arc<Mutex<Received>>) {
    let received = Arc::new(Mutex::new(Received::default()));

    let posts = received.clone();
    let agent = Router::new().route(
        "/api/public/agent",
        post(move |Json(body): Json<Value>| {
            let mut guard = posts.lock().unwrap();
            guard.posts.push(body);
            async move { Json(json!({ "id": "post_1" })) }
        }),
    );

    let slacks = received.clone();
    let slack = Router::new().route(
        "/slack",
        post(move |Json(body): Json<Value>| {
            let mut guard = slacks.lock().unwrap();
            guard.slacks.push(body);
            async move { Json(json!({ "ok": true })) }
        }),
    );

    let app = agent.merge(slack);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), received)
}

fn load_workflow(file: &str) -> Workflow {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../integrations/n8n/workflows")
        .join(file);
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("could not read {}: {e}", path.display()));
    serde_json::from_str(&raw).unwrap_or_else(|e| panic!("could not parse {}: {e}", path.display()))
}

fn base_env(mock: &str) -> HashMap<String, String> {
    let mut env = HashMap::new();
    env.insert("POSTIZ_URL".into(), mock.to_string());
    env.insert("POSTIZ_AGENT_API_KEY".into(), "agent-key".into());
    env.insert("SLACK_WEBHOOK_URL".into(), format!("{mock}/slack"));
    env
}

async fn run(
    workflow: &Workflow,
    payload: Value,
    env: HashMap<String, String>,
    form_autofill: Option<Value>,
) -> engine::RunResult {
    let mut engine = Engine {
        env,
        vars: HashMap::new(),
        http: reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .unwrap(),
        form_autofill,
        wait_scale: 0.0,
        max_wait_ms: 1_000,
    };
    engine.wait_scale = 0.0;
    engine::execute(&engine, workflow, vec![Item::new(payload)], 0).await
}

fn short_clip_payload() -> Value {
    json!({
        "event": "clipforge.clip.ready",
        "clip": {
            "id": "clip_1",
            "kind": "short",
            "title": "Three editing tricks",
            "caption": "Save this one.",
            "hashtags": ["#shorts"],
            "fileUrl": "http://localhost:4318/media/clip_1.mp4",
            "target": { "provider": "tiktok", "integrationId": "ig_1" }
        },
        "target": { "provider": "tiktok", "integrationId": "ig_1" },
        "publishAt": null,
        "source": "clipforge-studio"
    })
}

fn long_clip_payload() -> Value {
    json!({
        "event": "clipforge.clip.ready",
        "clip": {
            "id": "clip_2",
            "kind": "long",
            "title": "The full breakdown",
            "caption": "Long form cut.",
            "hashtags": [],
            "fileUrl": "http://localhost:4318/media/clip_2.mp4",
            "target": { "provider": "youtube", "integrationId": "yt_1" }
        },
        "target": { "provider": "youtube", "integrationId": "yt_1" },
        "publishAt": null,
        "source": "clipforge-studio"
    })
}

#[tokio::test]
async fn short_clip_goes_to_postiz_with_the_resolved_text() {
    let (mock, received) = spawn_mock().await;
    let workflow = load_workflow("clipforge-publish.json");
    let result = run(&workflow, short_clip_payload(), base_env(&mock), None).await;

    assert_eq!(result.status, Some(RunStatus::Success), "run failed: {:?}", result.error);
    assert!(result.error.is_none());

    let guard = received.lock().unwrap();
    assert_eq!(guard.posts.len(), 1, "expected exactly one Postiz post");
    assert_eq!(guard.slacks.len(), 0, "the long-cut branch must not fire");

    let post = &guard.posts[0];
    assert_eq!(post["apiKey"], json!("agent-key"));
    let text = post["text"].as_str().unwrap();
    assert!(text.contains("Post this clip to tiktok."), "text was: {text}");
    assert!(text.contains("Title: Three editing tricks"), "text was: {text}");
    assert!(text.contains("Save this one."), "text was: {text}");
    assert!(
        text.contains("http://localhost:4318/media/clip_1.mp4"),
        "text was: {text}"
    );
}

#[tokio::test]
async fn long_clip_goes_to_slack_instead_of_postiz() {
    let (mock, received) = spawn_mock().await;
    let workflow = load_workflow("clipforge-publish.json");
    let result = run(&workflow, long_clip_payload(), base_env(&mock), None).await;

    assert_eq!(result.status, Some(RunStatus::Success), "run failed: {:?}", result.error);

    let guard = received.lock().unwrap();
    assert_eq!(guard.posts.len(), 0, "the short-clip branch must not fire");
    assert_eq!(guard.slacks.len(), 1, "expected one Slack notification");
    let text = guard.slacks[0]["text"].as_str().unwrap();
    assert_eq!(
        text,
        "Long cut ready: The full breakdown\nhttp://localhost:4318/media/clip_2.mp4"
    );
}

#[tokio::test]
async fn a_failing_slack_call_does_not_fail_the_run() {
    // The publish workflow marks the Slack node `onError: continueRegularOutput`,
    // so a missing webhook must not break the workflow.
    let (mock, received) = spawn_mock().await;
    let workflow = load_workflow("clipforge-publish.json");
    let mut env = base_env(&mock);
    env.insert("SLACK_WEBHOOK_URL".into(), "http://127.0.0.1:1/unreachable".into());

    let result = run(&workflow, long_clip_payload(), env, None).await;
    assert_eq!(result.status, Some(RunStatus::Success));
    let step = result
        .steps
        .iter()
        .find(|s| s.node == "Notify the team")
        .expect("the Slack node should have run");
    assert!(step.error.is_some(), "the failure should be recorded on the step");
}

#[tokio::test]
async fn approved_clip_is_published() {
    let (mock, received) = spawn_mock().await;
    let workflow = load_workflow("clipforge-approve.json");
    let result = run(
        &workflow,
        short_clip_payload(),
        base_env(&mock),
        Some(json!({ "approved": "yes" })),
    )
    .await;

    assert_eq!(result.status, Some(RunStatus::Success), "run failed: {:?}", result.error);
    let guard = received.lock().unwrap();
    assert_eq!(guard.posts.len(), 1, "expected one Postiz post");
    let text = guard.posts[0]["text"].as_str().unwrap();
    assert!(
        text.contains("Approved clip — publish now."),
        "text was: {text}"
    );
    assert!(
        text.contains("Title: Three editing tricks"),
        "the $('Clip ready') reference did not resolve: {text}"
    );
    assert!(
        text.contains("http://localhost:4318/media/clip_1.mp4"),
        "text was: {text}"
    );
}

#[tokio::test]
async fn rejected_clip_is_not_published() {
    let (mock, received) = spawn_mock().await;
    let workflow = load_workflow("clipforge-approve.json");
    let result = run(
        &workflow,
        short_clip_payload(),
        base_env(&mock),
        Some(json!({ "approved": "no" })),
    )
    .await;

    assert_eq!(result.status, Some(RunStatus::Success));
    let guard = received.lock().unwrap();
    assert_eq!(guard.posts.len(), 0, "a rejected clip must not be published");
    assert!(
        result.steps.iter().any(|s| s.node == "Rejected"),
        "the run should have taken the false branch"
    );
}

#[tokio::test]
async fn the_topological_order_respects_the_graph() {
    let workflow = load_workflow("clipforge-publish.json");
    let order = engine::topological_order(&workflow).unwrap();
    let position = |name: &str| order.iter().position(|n| n == name).unwrap();
    assert!(position("Clip ready") < position("Only short clips"));
    assert!(position("Only short clips") < position("Send to Postiz"));
    assert!(position("Only short clips") < position("Is a long cut"));
    assert!(position("Send to Postiz") < position("Done"));
    assert!(position("Notify the team") < position("Done"));
}
