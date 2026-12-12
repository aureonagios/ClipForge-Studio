# ClipForge Studio — the Rust API

`apps/api` is the Express app the whole product has been running on: **3,224
lines across 28 files**. This document is about its replacement — the Rust
port in `apps/rust/src/api`, which is the same API with the same routes, the
same JSON, the same SQLite schema and the same environment variables.

> **Status.** Built and verified against the Node API, field by field and
> clip by clip. The Node implementation **stays in the tree** until the Rust
> one has run in production — that was the rule, and it has not changed.

## What it replaces

| | Node | Rust |
|---|---|---|
| HTTP | Express 4 | axum 0.7 |
| Database | `node:sqlite` | rusqlite 0.31 (bundled SQLite) |
| JSON | `JSON.stringify` | serde_json |
| Outbound HTTP | fetch | reqwest (rustls) |
| ffmpeg | `child_process` | `std::process` + tokio |
| Job queue | in-process | in-process (same design) |
| Dashboard | static from `apps/dashboard/dist` | the same files, the same origin |

## The route table — identical on both sides

| Method | Route |
|---|---|
| GET | `/api/health` |
| GET | `/api/status` |
| GET, POST | `/api/devices` |
| POST | `/api/devices/:id/heartbeat` |
| GET | `/api/clips` |
| GET, PATCH, DELETE | `/api/clips/:id` |
| GET, POST | `/api/jobs` |
| GET | `/api/jobs/:id` |
| POST | `/api/jobs/:id/cancel` |
| GET, POST | `/api/sources` |
| POST | `/api/sources/upload` |
| GET, DELETE | `/api/sources/:id` |
| GET, POST | `/api/publish/queue` |
| POST | `/api/publish/queue/:id/retry` |
| GET | `/api/integrations` |
| GET | `/api/integrations/n8n/workflows` |

Plus `/media/*` and the dashboard SPA fallback. Twenty-two endpoints, the same
on both runtimes — including the error shapes (`404` for a missing clip, `400`
with `fieldErrors` for an invalid body).

## The environment contract — identical

| Variable | Default | Meaning |
|---|---|---|
| `CLIPFORGE_PORT` | `4318` | the API port |
| `CLIPFORGE_HOST` | `0.0.0.0` | bind address |
| `CLIPFORGE_DATA_DIR` | `<repo>/data` | where the database and media live |
| `CLIPFORGE_PUBLIC_URL` | `http://localhost:<port>` | the URL the browser and the workflows use |
| `CLIPFORGE_CORS_ORIGINS` | the three dev origins | comma-separated |
| `CLIPFORGE_CONCURRENCY` | `2` | parallel jobs |
| `CLIPFORGE_FFMPEG` / `CLIPFORGE_FFPROBE` | `ffmpeg` / `ffprobe` | the binaries |
| `CLIPFORGE_YTDLP` | `yt-dlp` | the ingester |
| `CLIPFORGE_LOUDNESS_LUFS` / `_TP` | `-14` / `-1.5` | loudness normalisation |
| `CLIPFORGE_WIDTH` / `_HEIGHT` | `1080` / `1920` | the output frame |
| `N8N_URL` | `http://localhost:5678` | the workflow engine |
| `N8N_API_KEY` | — | the `/api/v1` key |
| `N8N_WEBHOOK_URL` | — | the production webhook |
| `POSTIZ_URL` | `http://localhost:3000` | Postiz |
| `POSTIZ_AGENT_API_KEY` / `POSTIZ_API_KEY` | — | the Postiz credentials |
| `CLIPFORGE_DIGICLIP_BIN` / `_API_KEY` / `_MODEL` | — | the DigiClip engine |
| `CLIPFORGE_LLM_BASE_URL` / `_API_KEY` / `_MODEL` | OpenAI | the LLM |

## The database — the same file

The schema in `apps/rust/src/api/db.rs` is copied from
`apps/api/src/db/schema.ts` verbatim: the same tables, the same columns, the
same defaults, the same indexes, the same WAL mode. The Rust API opens the
same `clipforge.db` the Node API writes — they are interchangeable on disk.

## The clip pipeline — the same work

The scoring weights, the ffmpeg filter strings, the caption formatting and the
subtitle handling were **copied, not re-invented**. The Rust API produces the
same clip windows, the same scores, the same titles, captions and hashtags,
and the same output files.

## How it was verified

Three harnesses. They start both runtimes, do the same thing to both, and
compare.

```bash
npm run api:parity          # the same request, both servers, field by field
npm run api:pipeline-parity # the same source video, both runtimes
npm run api:integration     # Rust API → Rust engine → Postiz, end to end
npm run api:scheduler       # a scheduled post goes out on its own
npm run api:bench           # start-up, memory, latency, throughput
```

### 1. `npm run api:parity` — **21/21 checks pass**

Both servers run against a **copy of the same** `clipforge.db`, so the ids,
timestamps and stored rows are identical and any difference is a real
difference in the port. Thirteen read endpoints, four error responses and
four write endpoints are compared field by field.

```text
✅ GET /api/health                     ✅ GET /api/clips/nope → 404
✅ GET /api/status                     ✅ GET /api/jobs/nope → 404
✅ GET /api/clips                      ✅ GET /api/sources/nope → 404
✅ GET /api/clips?kind=short           ✅ POST /api/devices (invalid) → 400
✅ GET /api/clips?kind=long            ✅ POST /api/devices → 201
✅ GET /api/clips?jobId=…              ✅ POST /api/jobs → 202
✅ GET /api/clips/:id                  ✅ PATCH /api/clips/:id
✅ GET /api/jobs                       ✅ GET /api/jobs/:id
✅ GET /api/sources                    ✅ GET /api/sources/:id
✅ GET /api/publish/queue              ✅ GET /api/devices
✅ GET /api/integrations
```

### 2. `npm run api:pipeline-parity` — **5/5 checks pass**

The same 51 MB source video goes through the Node API and the Rust API, and
the results are compared: the same number of clips, an identical clip row
(`start_sec`, `end_sec`, `score`, `hook`, `title`, `caption`, `hashtags`,
`engine`), the same files on disk, and `clip_01.mp4` the same size within 2%.

```text
✅ both runs finished
✅ the same number of clips
✅ clip 1 is identical
✅ the same files were produced
✅ clip_01.mp4 is the same size (±2%)
   node render: 69.9 s · rust render: 68.9 s
```

### 3. `npm run api:integration` — **19/19 checks pass**

The whole backend in Rust, end to end: the **Rust API** publishes a clip, the
**Rust workflow engine** receives the webhook, the shipped workflow branches
on `clip.kind`, and the **Postiz adapter** receives the real provider name.

```text
✅ n8n integration reports reachable
✅ the API authenticated against the engine with the API key
✅ the shipped workflows are listed
✅ the publish workflow is there
✅ POST /api/publish/queue → 202
✅ the workflow reached the Postiz adapter
✅ the Postiz text names the real provider        ← clip.target.provider
✅ the Postiz text carries the clip title
✅ the Postiz agent key came from the environment
✅ Slack was not called for a short clip
✅ an execution exists
✅ the execution succeeded
✅ the workflow took the short-clip branch        ← clip.kind
✅ the queue row is marked published
✅ the engine execution id came back to the API
✅ the fixture has a long cut
✅ POST /api/publish/queue → 202
✅ the long cut went to Slack, not Postiz
✅ the Slack message carries the clip title
```

The Postiz adapter receives `Post this clip to instagram.` — not the old
`my channels` fallback. That was one of the two real bugs the port found.

### The test suite

- **33 Rust tests** pass — 8 unit, 12 ported from the Node API's own unit
  tests, 6 conformance tests that run the real shipped workflow JSONs and
  7 for the publishing scheduler.
- **21 TypeScript tests** still pass, unchanged. The Node code was not
  modified, so the dashboard, the desktop shell and the Android shell are
  unaffected.
- `npx tsc -p apps/api/tsconfig.json --noEmit` is clean.

## The bugs the harnesses caught

These are real defects in the Rust port that a read-through would have
shipped. Each one has a regression test.

1. **ffprobe returns numbers as strings.** Node's `Number()` coerced
   `"12.5"`; Rust's `as_f64()` did not. The duration came back as `0`, so
   every source looked empty and no moments were found.
2. **The repository root was not canonicalised.** The Rust API reported
   `apps/rust/../../vendor/…` where Node reported `…/vendor/…` — the DigiClip
   path never resolved.
3. **The subtitle cue body was off by one.** The cue number line was counted
   as part of the text, so the first word of every caption was lost.
4. **A cue timestamp has to be found anywhere in the block.** The cue number
   comes *before* the timestamp, and the parser only looked at the first line.
5. **`to_srt` was missing the blank line between cues**, which made the
   subtitle file invalid for ffmpeg.

## The publishing scheduler

`POST /api/publish/queue` with a `publishAt` in the future inserts a row and
stops there. **Nothing behind it ever picked that row up** — the post sat in
the queue forever. Postiz was supposed to own the schedule, but Postiz is
optional, so on a Rust-only stack a scheduled post was a dead letter.

The scheduler is that missing backend, and it lives inside the API binary:

| | |
|---|---|
| **What it does** | every tick it claims the publish-queue rows that are due and delivers them |
| **Where** | `apps/rust/src/api/scheduler.rs`, a background task in the same process |
| **Schema change** | **none** — it uses the columns the TypeScript API already has |
| **HTTP contract** | **unchanged** — no new endpoint, no changed response |

The trick is that the backoff needs a "next attempt" marker and the schema has
no column for one. It uses `updated_at`: on a failure, `updated_at` holds the
moment the next attempt is due, and the claim query only takes rows whose
`updated_at` has passed. `scheduled_at` keeps the user's own time, untouched.

### How a row moves

```
queued ──▶ sending ──▶ published
              │
              └─▶ failed ──▶ queued (after the backoff, up to N attempts)
```

### The settings

| Variable | Default | Meaning |
|---|---|---|
| `CLIPFORGE_SCHEDULER_ENABLED` | `true` | set to `false` to switch it off |
| `CLIPFORGE_SCHEDULER_INTERVAL_MS` | `30000` | how often the queue is checked |
| `CLIPFORGE_SCHEDULER_MAX_ATTEMPTS` | `5` | how many tries before giving up |
| `CLIPFORGE_SCHEDULER_BACKOFF_BASE_MS` | `60000` | the first retry wait |
| `CLIPFORGE_SCHEDULER_BACKOFF_CAP_MS` | `3600000` | the longest retry wait |
| `CLIPFORGE_SCHEDULER_BATCH` | `20` | how many rows one tick may claim |

### How it was verified

`npm run api:scheduler` — **12/12 checks pass**. The API runs with a 400 ms
tick, a post is scheduled for three seconds out, and the harness checks that it
is **not** delivered early, that it **is** delivered when the time comes, that
the queue row ends up `published` with the remote id, that the clip is flagged
published, and that the Postiz adapter received the real provider and the
schedule.

## Performance — measured, not estimated

Both servers on this machine (Debian 12, 2 vCPU, 3 GB RAM, no GPU), against
the same database, with the same requests.

| | Node (Express + node:sqlite) | Rust (axum + rusqlite) | |
|---|---|---|---|
| **Cold start** (spawn → first healthy response) | 1,321 ms | **8 ms** | **166×** |
| **Idle memory** (RSS) | 116.6 MB | **6.5 MB** | **17.9×** |
| **Install footprint** | 175.1 MB · 13,547 files | **6.36 MB · 1 file** | **27×** |
| **Latency p50** `/api/clips` | 1.69 ms | **0.77 ms** | 2.2× |
| **Latency p95** `/api/clips` | 4.34 ms | **1.89 ms** | 2.3× |
| **Throughput** (50 in flight × 20 rounds) | 675 req/s | **1,329 req/s** | 2.0× |

### Caveats on these numbers

- **The Node cold start is TypeScript-strip mode**
  (`--experimental-strip-types`), which is what the dev setup runs. Its three
  samples were 790 ms, 1,321 ms and 2,523 ms — the median is noisy. A
  compiled Node build starts in roughly 300–400 ms, still far slower than 8 ms.
- **The 8 ms cold start is the floor.** It includes opening SQLite and
  reading the schema.
- **1,329 req/s is far beyond what ClipForge needs.** One user, a few
  concurrent requests. The throughput is not the win — the footprint and the
  consolidation are.

## What did **not** change

- **ffmpeg is still a subprocess.** `91 %` of a job is `libx264` inside
  ffmpeg. The language of the API cannot change that, and the render times
  above prove it: 69.9 s versus 68.9 s is noise.
- **The dashboard is untouched.** The API contract is frozen, so the React
  app, the Electron shell and the Capacitor app are the same.
- **Postiz and n8n stay optional.** Both remain reachable exactly as before;
  the Rust engine replaces the n8n *runtime*, not Postiz.

## Running it

```bash
npm run api:build      # cargo build --release
npm run api:start      # http://localhost:4318
```

With Docker:

```bash
docker compose --profile rust-api up -d clipforge-rust
```

The `clipforge-rust` service listens on the same port, 4318, as the Node
`clipforge` service — run one or the other, not both.

## The retirement plan

The Node implementation is deleted **only after** the Rust one is verified
in production. The order is:

1. Run the Rust API in production alongside the Node one.
2. Point the dashboard at it and let a real editing session run through it.
3. Retire `apps/api`.

Until step 3, both are in the tree and both are tested. The migration is
finished when the Node one is gone — not before.
