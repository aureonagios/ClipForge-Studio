# clipforge-wf — the ClipForge Rust backend

One crate, two binaries. Both replace a Node service with the same contract,
so nothing upstream of them has to change.

| binary | replaces | port | docs |
|---|---|---|---|
| `clipforge-wfapi` | the n8n runtime | 5678 | [`docs/WORKFLOW-ENGINE.md`](../../docs/WORKFLOW-ENGINE.md) |
| `clipforge-api` | the Express API in `apps/api` | 4318 | [`docs/RUST-API.md`](../../docs/RUST-API.md) |

## The workflow engine

`clipforge-wfapi` is a Rust workflow runtime that replaces the n8n runtime
while keeping n8n's JSON format, branch semantics and `/api/v1` contract.

`src/
  model.rs    the workflow model (nodes, connections, runs) — n8n's JSON shape
  expr.rs     the expression evaluator ($json, $env, templates, JSON.stringify …)
  nodes.rs    the node library (webhook, if, switch, httpRequest, wait, form …)
  engine.rs   the DAG executor (topological order, branches, onError, resume)
  store.rs    SQLite persistence (workflows, executions, steps, webhooks)
  bin/wfapi.rs  the HTTP server (/api/v1 + /webhook/:path on port 5678)
tests/
  conformance.rs  the real shipped workflows, run against a mock Postiz/Slack`

## The API

`clipforge-api` is a port of the Express app in `apps/api` — same routes,
same JSON shapes, same SQLite schema, same environment variables.

`src/
  api/config.rs       the environment contract (port, paths, CORS, integrations)
  api/db.rs           the SQLite schema, copied verbatim from apps/api
  api/ids.rs          id and token generation
  api/logger.rs       the request log
  api/ffmpeg.rs       ffprobe and ffmpeg process handling
  api/pipeline/       ingest, moments, render, captions — the clip factory
  api/engines.rs      the ffmpeg and DigiClip engines
  api/integrations.rs the n8n and Postiz clients
  api/queue.rs        the in-process job queue
  api/orchestrator.rs the job runner
  api/scheduler.rs    the publishing scheduler — scheduled posts go out on their own
  api/routes.rs       the HTTP routes
  api/http.rs         the router, CORS, static media and dashboard
  bin/api.rs          the server entry point
tests/
  api-parity.rs  the Node unit tests, ported`

## Build and test

```bash
cargo build --release                                   # both binaries
cargo test                                              # 26 tests
cargo run --bin clipforge-wfapi                         # port 5678
cargo run --bin clipforge-api                           # port 4318
```

From the repository root:

```bash
npm run wf:test             # the Rust tests
npm run wf:verify           # the TS n8n adapter against the Rust engine
npm run api:parity          # the Node API against the Rust API
npm run api:pipeline-parity # the same source video through both runtimes
npm run api:integration     # Rust API → Rust engine → Postiz, end to end
npm run api:scheduler       # a scheduled post goes out on its own
npm run api:bench           # Node vs Rust: start-up, memory, latency, throughput
```

## Why not n8n itself

n8n is 870k lines of backend plus 1.02M lines of nodes and a 1.09M-line
editor. ClipForge's workflows use six node types. The engine implements those,
keeps the file format, and drops the rest — including n8n's `code` node,
because running arbitrary JavaScript inside a desktop app is remote code
execution.
