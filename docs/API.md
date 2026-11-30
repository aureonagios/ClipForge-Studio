# HTTP API

Base URL in development: `http://localhost:4318`. All bodies are JSON unless
stated otherwise.

## Health

| Method | Path | Returns |
|---|---|---|
| `GET` | `/api/health` | `{ ok, service, version, uptimeSec, now }` |
| `GET` | `/api/status` | engines, queue depth, job counts, clip count |

## Sources

| Method | Path | Body | Notes |
|---|---|---|---|
| `GET` | `/api/sources` | – | every source, newest first |
| `GET` | `/api/sources/:id` | – | one source |
| `POST` | `/api/sources` | `{ url, title? }` | downloads and probes; returns the source |
| `POST` | `/api/sources/upload?name=<file>` | raw bytes | multipart or raw body; returns the source |
| `DELETE` | `/api/sources/:id` | – | removes the row |

A source URL for YouTube, Twitch, Vimeo, TikTok, Instagram, Facebook, X or
Reddit is fetched with `yt-dlp`. Anything else is downloaded directly.

## Jobs

| Method | Path | Body |
|---|---|---|
| `GET` | `/api/jobs` | – |
| `GET` | `/api/jobs/:id` | – includes the job's clips |
| `POST` | `/api/jobs` | see below |
| `POST` | `/api/jobs/:id/cancel` | – |

```jsonc
{
  "sourceId": "src_…",
  "mode": "clips",          // clips | long | both
  "count": 3,               // 1..10
  "targetSec": 30,          // target clip length
  "minSec": 12,
  "maxSec": 60,
  "aspect": "9:16",         // 9:16 | 4:5 | 1:1 | 16:9
  "engine": "auto",         // auto | ffmpeg | digiclip
  "headline": "…",          // burned-in overlay
  "progressBar": true,
  "fit": "blur",             // blur (padded) | crop (filled)
  "subtitleFile": "/abs/path.srt",
  "generateLong": false,
  "publishTargets": [
    { "provider": "tiktok", "integrationId": "…", "account": "…" }
  ]
}
```

Returns `202` with the job row. Poll `GET /api/jobs/:id` for `status`,
`progress` (0..1) and `stage`.

## Clips

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/clips?jobId=&sourceId=&kind=` | list, newest first |
| `GET` | `/api/clips/:id` | one clip, with `url`, `thumbnailUrl`, `subtitleUrl` |
| `PATCH` | `/api/clips/:id` | `{ title?, caption?, hashtags? }` |
| `DELETE` | `/api/clips/:id` | removes the file and the row |

## Publishing

| Method | Path | Body |
|---|---|---|
| `GET` | `/api/publish/queue` | – |
| `POST` | `/api/publish/queue` | `{ clipId, provider, integrationId, account?, publishAt? }` |
| `POST` | `/api/publish/queue/:id/retry` | – |

Without `publishAt` the clip is delivered immediately; with it, the entry is
queued and marked `scheduled`.

## Integrations

| Method | Path | Returns |
|---|---|---|
| `GET` | `/api/integrations` | health of Postiz and n8n, plus the engine list |
| `GET` | `/api/integrations/n8n/workflows` | the workflows the n8n key can see |

## Devices

| Method | Path | Body |
|---|---|---|
| `GET` | `/api/devices` | – |
| `POST` | `/api/devices` | `{ name, platform }` — returns a token |
| `POST` | `/api/devices/:id/heartbeat` | – |

## Media

Rendered files are served from `/media/<relative-path>`, with range requests
supported, so the browser can seek inside a clip.

## Errors

```jsonc
{ "error": "source is fetching, not ready", "detail": { … } }
```

| Status | Meaning |
|---|---|
| `400` | the body did not validate — `detail` lists the field errors |
| `404` | no such source / job / clip |
| `409` | the source is not ready, or the job already finished |
| `502` | the upstream download failed |
