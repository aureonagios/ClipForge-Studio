# ClipForge Studio — Rust backend: the measurement

**This document contains measurements, not projections.** Every number below
came from running both servers on this machine, against the same SQLite
database, with the same routes and the same payloads.

The question that started this: *"what does it actually buy me if the whole
backend is one Rust binary?"* The honest way to answer it was to build a
Rust stand-in for the API's read path and race it against the Node API.

> **Status.** The measurement below is what justified the move. The part that
> actually shipped is the **workflow engine** in `apps/rust` — a Rust
> replacement for the n8n runtime that speaks the same `/api/v1` contract, so
> the dashboard's n8n integration needed no change. See
> [`docs/WORKFLOW-ENGINE.md`](WORKFLOW-ENGINE.md). The `experiments/rust-probe/`
> service in this document stays as the measurement harness; it is not the
> shipped backend.

## What was built to measure

`experiments/rust-probe/` — a small Rust service that does exactly what the
Node API's read path does:

| | |
|---|---|
| HTTP | axum 0.7, same routes: `/api/health`, `/api/clips`, `/api/clips/:id`, `/api/sources`, `/api/jobs`, `/api/devices`, `/media/*` |
| Database | rusqlite 0.31 with **bundled** SQLite — the same schema, the same SQL, WAL mode |
| Static | the built dashboard, served from the same origin |
| Build | `cargo build --release`, stripped + LTO |

The two harnesses:

```bash
node scripts/bench-node-vs-rust.mjs    # latency, throughput, footprint
node scripts/bench-startup.mjs          # cold start
```

Both servers were running at the same time, against the same database copy.

## Payload parity — the important check

Before any timing: both servers returned **the same clip ids in the same
order** for `/api/clips`, with the same field names and the same decorated
URLs. The Rust implementation is behaviourally equivalent on the read path —
which is what makes the timing numbers meaningful rather than apples to
oranges.

## The numbers

Machine: Debian 12, 2 vCPU (Xeon Platinum 8163), 3 GB RAM, no GPU.
Node 22.19 · Rust 1.100.1 · ffmpeg 5.1.9.

| | Node (Express + node:sqlite) | Rust (axum + rusqlite) | |
|---|---|---|---|
| **Cold start** (exec → first healthy response) | 1,330 ms | **51 ms** | **26×** |
| **Idle memory** (RSS) | 132.2 MB | **8.0 MB** | **16.5×** |
| **Install footprint** | 13,547 files · 0.17 GB | **1 file · 4.1 MB** | **41×** |
| **Latency p50** `/api/clips` | 4.49 ms | **2.06 ms** | 2.2× |
| **Latency p95** `/api/clips` | 13.26 ms | **5.68 ms** | 2.3× |
| **Latency p50** `/api/jobs` | 3.99 ms | **1.89 ms** | 2.1× |
| **Throughput** (50 in flight × 20 rounds = 1,000 reqs) | 208 req/s | **532 req/s** | **2.6×** |
| **Tail latency** (p95 under load) | 243.66 ms | **191.52 ms** | 1.3× |

### Caveats on these numbers

- **8 MB is the read-path floor.** The full ClipForge in Rust adds the job
  queue, the workflow engine and the publish scheduler. Expect
  **~20–40 MB** in production — still 3–6× less than Node's 132 MB. The
  4.1 MB binary would grow to roughly 12–20 MB with the full feature set.
- **The 1,330 ms Node cold start is TypeScript-strip mode** (`--experimental-strip-types`),
  which is what the dev setup runs. A compiled Node build starts in roughly
  300–400 ms — still 6–8× slower than Rust.
- **532 req/s is far beyond what ClipForge needs.** One user, a few concurrent
  requests. The throughput number is not the win; the footprint and the
  consolidation are.

## What the unified service looks like

One binary, one port, and the rest becomes optional:

```
clipforge — port 4318
├── HTTP API                    (replaces the Express app)
├── SQLite (WAL)                (replaces Postgres + Redis)
├── job queue + workers         (replaces Temporal)
├── clip pipeline               (same ffmpeg calls, same output)
├── engines                     (ffmpeg · DigiClip)
├── workflow engine             (replaces n8n — 14 ClipForge nodes)
├── publish scheduler           (replaces Postiz — Postiz stays optional)
└── static dashboard            (unchanged React app)
```

| Service today | In the unified binary |
|---|---|
| API (Express + node:sqlite) | in |
| n8n (870k LOC, 310 integrations) | built-in workflow engine, 14 nodes; n8n stays optional |
| Postiz | built-in scheduler + Postiz adapter; both remain |
| Temporal | in-process job queue |
| Postgres + Redis | one SQLite file |
| Electron desktop | Tauri — same UI, Rust shell |
| Dashboard (React) | **unchanged** — the API contract is frozen |
| Android app (Capacitor) | **unchanged** |

## What this does *not* buy

- **Render speed.** 91 % of a job is `libx264` inside a separate ffmpeg
  process. The language of the API cannot change that; a 30-second clip still
  takes ~66 seconds to render.
- **n8n's breadth.** 14 ClipForge-specific nodes, not 310 integrations.
- **Team collaboration.** n8n's editor, RBAC and SSO are single-user
  overkill.

## The shape of the whole thing

The full Rust platform is three pieces of work, each independently shippable:

| Piece | Size | What it gives |
|---|---|---|
| **Rust API** | ~8–12k lines | one binary, 1/16th the memory, 26× faster start |
| **Rust workflow engine** | ~8–12k lines | n8n ka core, 310 integrations ke bajay 14 ClipForge nodes |
| **Tauri desktop** | ~500 lines | 8 MB installer instead of 150 MB |

Each phase keeps the Node implementation running until its replacement is
verified, and the clip picker gets a **differential test** — the same
fixtures run through both implementations, and the chosen windows must match
to within 0.05 s.
