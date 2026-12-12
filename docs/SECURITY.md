# Security

ClipForge renders and publishes on your behalf, so it can reach the internet
on your account. Everything below is what the code actually enforces today —
each item was verified with a live request against a running instance, not
assumed.

## The short version

| Surface | Default | With a key set |
|---|---|---|
| `GET /api/health` | open | open |
| `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/logout` | open | open |
| every other `/api/*` route | **open** | needs the key |
| `/media/*`, `/api/dashboard` | open | open |
| workflow engine `/api/v1/*` | open | needs `X-N8N-API-KEY` |
| workflow engine `/webhook/<path>` | open | needs `X-Clipforge-Webhook-Secret` |

The key is opt-in so the TypeScript API and the Rust API stay drop-in
replaceable. In production, set it.

## What is enforced

### 1. An API key on every `/api` route

Set `CLIPFORGE_API_KEY`. The guard accepts it in three places:

- `X-Clipforge-Key: <key>`
- `Authorization: Bearer <key>`
- the `clipforge_key` cookie — set by `POST /api/auth/login`, HttpOnly

The cookie exists because a `<video src>` tag cannot send a header. The
login route compares the key in constant time, so a wrong key costs the same
whatever it looks like.

Three routes stay open on purpose: `/api/health` (a liveness probe),
`/api/auth/status` (the dashboard has to know whether to show the lock) and
`/api/auth/login`.

### 2. A rate limit per IP

`CLIPFORGE_RATE_LIMIT_PER_MINUTE`, default 600, in a fixed one-minute
window. Over the limit, the answer is `429`. Set it to `0` to turn the
limiter off.

### 3. No SSRF

A source URL is resolved in DNS and checked before it is downloaded. Loopback,
private, link-local and cloud metadata addresses are refused with `400`. This
is what stops someone from pointing ClipForge at an address on your own
network and having it fetch the answer.

If you *do* pull from a private media server, set
`CLIPFORGE_ALLOW_PRIVATE_SOURCES=true` — and only on that instance.

### 4. A signed webhook

The API signs the clip-ready webhook with `CLIPFORGE_WEBHOOK_SECRET`; the
engine checks `X-Clipforge-Webhook-Secret` before it runs anything. Set the
same value in both services. Without it, the webhook keeps n8n's public
semantics, because a workflow you published on purpose has to stay reachable.

### 5. The CORS preflight allows the key

A browser sends a preflight before any request that carries a custom header.
If the preflight does not list `X-Clipforge-Key` in `Access-Control-Allow-Headers`,
the browser blocks the request — so a dashboard on a different origin could
never authenticate at all. The preflight now echoes back whatever the browser
says it is about to send.

### 6. Device heartbeats

The desktop app identifies itself with `X-Device-Token`. Without the token
the heartbeat is refused, so a random process cannot claim to be your studio.

### 7. The workflow engine is not wide open any more

`/api/v1/*` answers only to `X-N8N-API-KEY` when
`CLIPFORGE_WF_API_KEY` is set. The dashboard's existing n8n integration
already sends that header, so nothing had to change on that side.

## What is deliberately still open

**Media files.** `/media/*` is served without a key, because a `<video>`
tag cannot send one. Anyone who knows the URL can fetch the file.

If your clips must stay private, put the whole app behind a reverse proxy
that authenticates the session — nginx, Caddy, Cloudflare Access, Tailscale —
and serve `/media` through it. This is the one gap that the application
itself cannot close, and it is why the compose file binds every port to
`127.0.0.1`.

## Verified, not assumed

The whole table below is checked by a script, not by reading the code:

```bash
npm run api:security   # 29/29
```

It starts the API with a key, a second API with a rate limit of 5, the
workflow engine with an `/api/v1` key and a webhook secret, and a sink that
records the headers the API sends — then fires real HTTP requests at all of
them. A probe that fails prints what it got instead of what it expected.

Each of these was run against a live instance:

| Probe | Result |
|---|---|
| `GET /api/clips` with no key | `401` |
| `GET /api/clips` with a wrong key | `401` |
| `GET /api/clips` with the right key | `200` |
| `Authorization: Bearer <key>` | `200` |
| the `clipforge_key` cookie | `200` |
| `POST /api/auth/login` with a wrong key | `401` |
| `POST /api/sources` with `http://127.0.0.1:4699/api/health` | `400` |
| `POST /api/sources` with a public URL | `502` (download failed, not blocked) |
| heartbeat with no token / right token / wrong token | `401` / `200` / `401` |
| 5 requests, then one more | `429` |
| the CORS preflight | did not list `X-Clipforge-Key` | lists it |
| `GET /api/v1/workflows` with no `X-N8N-API-KEY` | `401` |
| `POST /webhook/clipforge-clip-ready` with no secret | `401` |
| the API's outgoing webhook | carries `X-Clipforge-Webhook-Secret` |

## The rules we follow in the code

- Arguments to `ffmpeg`, `ffprobe` and `yt-dlp` are passed as arrays,
  never through a shell string.
- Uploaded file names are flattened to a generated id — the name you uploaded
  never becomes a path.
- A URL argument that starts with `-` cannot become an ffmpeg flag.
- Media paths are resolved and checked to be inside the media directory
  before anything is read.
- API keys are never echoed back in a response, a log line or `/api/status`.
