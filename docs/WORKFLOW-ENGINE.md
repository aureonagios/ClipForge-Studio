# The ClipForge workflow engine (Rust)

ClipForge's workflow runtime is written in Rust. It replaces the n8n *runtime*
while keeping n8n's *contract*, so the dashboard, the publish pipeline and
every existing workflow file keep working untouched.

```
apps/api/src/integrations/n8n.ts   ← unchanged TypeScript adapter
                │
                │  HTTP  /api/v1/workflows, /webhook/<path>
                │  header X-N8N-API-KEY
                ▼
apps/rust  (clipforge-wfapi, port 5678)
                │
                ▼
       integrations/n8n/workflows/*.json   ← the same workflow files
```

## Why it exists

n8n is a large dependency to ship inside a desktop app. Measured against the
upstream `7ff9ac9` revision:

| piece | size |
|---|---|
| n8n backend | 5,389 files · 28,904 KB ≈ 870k LOC |
| `nodes-base` | 310 node folders · 570 `.node.ts` · 1.02M LOC |
| `editor-ui` | 1.09M LOC |
| **this engine** | **~2.4k LOC of Rust** |

The ClipForge workflows only use a handful of node types, so the engine
implements exactly those — with n8n's JSON format, n8n's branch semantics and
n8n's expression syntax.

## The API contract

The engine answers the same endpoints n8n does, so `N8nIntegration` needs
**zero changes**:

| method | path | purpose |
|---|---|---|
| `GET` | `/api/v1/workflows?limit=N` | list workflows → `{ data: [...] }` |
| `POST` | `/api/v1/workflows` | create a workflow |
| `GET` | `/api/v1/workflows/:id` | read a workflow |
| `PUT`/`PATCH` | `/api/v1/workflows/:id` | update a workflow |
| `DELETE` | `/api/v1/workflows/:id` | delete a workflow |
| `POST` | `/api/v1/workflows/:id/activate` | activate (registers its webhooks) |
| `POST` | `/api/v1/workflows/:id/deactivate` | deactivate |
| `POST` | `/api/v1/workflows/:id/execute` | run it now |
| `GET` | `/api/v1/executions?limit=N` | list runs |
| `GET` | `/api/v1/executions/:id` | one run, with its per-node step log |
| `POST` | `/api/v1/forms/:formId/submit` | answer a form a run is waiting on |
| `POST` | `/webhook/:path` | production webhook → `{ executionId }` |
| `GET` | `/healthz` | liveness |

Authentication is n8n's: `X-N8N-API-KEY` on every `/api/v1` route. Webhooks
stay open, exactly as in n8n. When `CLIPFORGE_WF_API_KEY` is unset the API is
open, which is handy locally.

## Nodes

`webhook` · `if` · `switch` · `httpRequest` · `wait` · `form` · `noOp` ·
`merge` · `scheduleTrigger` · `manualTrigger` · `clipforge.postiz` ·
`clipforge.clip`

Branch semantics are n8n's: an `if` node's output 0 is the true branch and
output 1 is the false branch, and a node with no incoming items is skipped
rather than failing. `onError: continueRegularOutput` is honoured — the
workflow keeps going and the error is recorded on the step.

## Expressions

A parameter that starts with `=` is evaluated as an expression. `{{ … }}`
blocks are interpolated; when the whole parameter is one block the *value* is
returned, so numbers and booleans survive.

Supported: `$json`, `$env`, `$vars`, `$now`, `$itemIndex`, `$runIndex`,
`$('Node Name').item.json.…`, object literals, template literals (both
`{{ … }}` and `${ … }`), `||` `&&` `!` with JavaScript's short-circuit value,
`== != > < >= <=`, `+ - * / %`, `contains() startsWith() endsWith() length()`,
`JSON.stringify() JSON.parse() Math.* String() Number() Boolean()`.

**The `code` node is deliberately not implemented.** n8n's `code` node runs
arbitrary JavaScript; in a desktop app that is remote code execution. The
engine is a workflow runner, not a sandbox.

## Running it

```bash
# development
cargo run --manifest-path apps/rust/Cargo.toml --bin clipforge-wfapi

# release
npm run wf:build
npm run wf:start           # http://localhost:5678

# docker
docker compose up -d workflow-engine
```

On first start the engine seeds itself with every workflow in
`integrations/n8n/workflows/` and registers their webhooks, so
`POST /webhook/clipforge-clip-ready` answers immediately.

### Environment

| variable | default | meaning |
|---|---|---|
| `CLIPFORGE_WF_PORT` | `5678` | the port (n8n's own) |
| `CLIPFORGE_WF_DB` | `data/clipforge-wf.db` | SQLite file |
| `CLIPFORGE_WF_API_KEY` | *(unset)* | when set, `/api/v1` needs `X-N8N-API-KEY` |
| `CLIPFORGE_WF_WORKFLOWS_DIR` | `integrations/n8n/workflows` | workflows to seed |
| `CLIPFORGE_WF_WAIT_SCALE` | `1.0` | scales `wait` node durations (tests use `0`) |
| `CLIPFORGE_WF_MAX_WAIT_MS` | `300000` | ceiling for one `wait` |
| `CLIPFORGE_WF_FORM_AUTOFILL` | *(unset)* | JSON that auto-fills a `form` node (tests) |

The `POSTIZ_URL`, `POSTIZ_AGENT_API_KEY` and `SLACK_WEBHOOK_URL` variables are
read by the *engine*, because that is where the workflow's expressions run.

## Verifying it

```bash
npm run wf:test        # 14 Rust tests, incl. the real workflow files
npm run wf:verify      # the existing TS adapter driving the Rust engine
```

`npm run wf:test` runs the two workflows that actually ship —
`clipforge-publish.json` and `clipforge-approve.json` — against a mock Postiz
and Slack, and asserts which branch ran and what was posted.

`npm run wf:verify` starts the real binary, points the *unmodified*
`N8nIntegration` class at it and checks `check()`, `listWorkflows()` and
`publish()`, then confirms the run really executed and reached Postiz.

## Known limits

* No cron parsing — `scheduleTrigger` supports interval rules only.
* No credential store — secrets come from the environment.
* No retries with backoff inside a node; `onError` is the only failure policy.
* The expression language is a subset, by design (see above).
