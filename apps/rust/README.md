# clipforge-wf — the ClipForge workflow engine

A Rust workflow runtime that replaces the n8n runtime while keeping n8n's
JSON format, branch semantics and `/api/v1` contract.

```
src/
  model.rs    the workflow model (nodes, connections, runs) — n8n's JSON shape
  expr.rs     the expression evaluator ($json, $env, templates, JSON.stringify …)
  nodes.rs    the node library (webhook, if, switch, httpRequest, wait, form …)
  engine.rs   the DAG executor (topological order, branches, onError, resume)
  store.rs    SQLite persistence (workflows, executions, steps, webhooks)
  bin/wfapi.rs  the HTTP server (/api/v1 + /webhook/:path on port 5678)
tests/
  conformance.rs  the real shipped workflows, run against a mock Postiz/Slack
```

```bash
cargo test                                          # 14 tests
cargo run --bin clipforge-wfapi                      # port 5678
cargo build --release && ./target/release/clipforge-wfapi
```

The full documentation — the API contract, the node list, the expression
language and the environment variables — is in
[`docs/WORKFLOW-ENGINE.md`](../../docs/WORKFLOW-ENGINE.md).

## Why not n8n itself

n8n is 870k lines of backend plus 1.02M lines of nodes and a 1.09M-line
editor. ClipForge's workflows use six node types. The engine implements those,
keeps the file format, and drops the rest — including n8n's `code` node,
because running arbitrary JavaScript inside a desktop app is remote code
execution.
