# Architecture

ClipForge Studio is three processes and one database, plus two services it
talks to but does not own.

```
                 ┌─────────────────────────────────────────┐
  browser ──────▶│  apps/dashboard  (React + Vite)         │
  desktop  ─────▶│  one codebase, three shells             │
  android  ─────▶└──────────────────┬──────────────────────┘
                                    │  REST (JSON) + /media
                 ┌──────────────────▼──────────────────────┐
                 │  apps/api  (Node 22 · Express)          │
                 │                                         │
                 │   sources → jobs → clips → publish queue│
                 │        │                                │
                 │   pipeline/  probe · moments · captions  │
                 │             · render · ingest           │
                 │   engines/   ffmpeg (built-in)          │
                 │              digiclip (optional)         │
                 │   integrations/  postiz · n8n           │
                 └──────┬────────────────────────┬─────────┘
                        │                        │
                  node:sqlite (WAL)        ffmpeg / ffprobe
                 data/clipforge.db
```

## The job pipeline

`apps/api/src/pipeline/orchestrator.ts` runs one job end to end.

| Stage | What happens | Where |
|---|---|---|
| probe | ffprobe the source | `pipeline/ffmpeg.ts` |
| select | choose the engine | `engines/index.ts` |
| moments | score candidate windows | `pipeline/moments.ts` |
| render | 9:16 cut, normalised, overlays | `pipeline/render.ts` |
| captions | transcribe and burn in | `pipeline/captions.ts` |
| long cut | the full video, optionally | `pipeline/render.ts` |
| publish | hand over to Postiz / n8n | `integrations/*` |

Every artefact is written under `data/media/<jobId>/` and every clip row is
inserted the moment it renders, so a job that dies halfway leaves the
finished clips in place.

### How moments are picked

`pickMoments()` does the following.

1. **Profile the audio.** Decode to mono 16 kHz PCM, compute RMS energy per
   100 ms window, derive a noise floor (20th percentile) and a speech floor
   (70th percentile), and mark windows that clear both as speech.
2. **Find the visual cuts.** `select='gt(scene,T)',showinfo` gives the
   timestamps where the picture changes hard.
3. **Score every candidate window.** A sliding window walks the whole video
   in `targetSec/6` steps. Each window is scored on
   - speech density (0.30) — people watch talking heads,
   - dynamic range (0.20) — a flat passage kills retention,
   - visual pace (0.15) — scene cuts per minute,
   - cold open (0.18) — the clip starts right after a beat of silence,
   - audio presence (0.17) — sustained loudness beats a whisper.
4. **Keep the best non-overlapping set**, greedily, with a minimum gap.
5. **Snap the cuts** to the quietest 100 ms window within ±1.5 s, so the edit
   lands on a breath instead of mid-word.

The reasons behind each pick are stored on the clip (`hook` column) and shown
in the dashboard, so a weak result can be explained rather than guessed at.

### Rendering

`renderShort()` builds one filtergraph:

```
[0:v]split=2[bgsrc][fgsrc]
[bgsrc]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=26,eq=brightness=-0.10[bg]
[fgsrc]scale=1080:-2:force_original_aspect_ratio=decrease[fg]
[bg][fg]overlay=(W-w)/2:(H-h)/2[base]
[base]drawbox=…[barbg]
[barbg][1:v]overlay=x='-2*main_w*(1-min(1,t/DUR))':y=main_h-16:eval=frame[bar]
[bar]drawtext=…[hl]
[hl]subtitles=filename='…ass'[vout]
```

Three details that are easy to get wrong, and how they are handled here:

- **The headline must fit.** `drawtext` does not auto-fit, so `fitHeadline()`
  wraps the text on word boundaries and sizes the font from a per-character
  advance-width table until it is inside 86 % of the frame.
- **The line break must survive.** The filtergraph tokenizer eats `\n`, so a
  real newline character is passed inside the quoted value — verified against
  ffmpeg 5.x, where `text='a\nb'` renders on one line but a literal newline
  renders on two.
- **The progress bar has to animate.** `drawbox` has no `eval` option in
  ffmpeg 5.x, so the bar is a colour source that slides in with
  `overlay`'s per-frame expression evaluation.

Audio is normalised with `loudnorm=I=-14:TP=-1.5` and forced to a stereo
layout, because `aresample` alone fails to negotiate a channel layout on some
sources.

### Engines

An engine implements `ClipEngine`: `capabilities()`, `pickMoments()`,
`render()`, and an optional `transcript()`.

- **`ffmpeg`** — the built-in engine. Always available, no model files.
- **`digiclip`** — the vendored DigiClip CLI (MIT). Brings offline
  whisper.cpp transcription, YuNet face tracking with a camera planner,
  LLM-ranked clip picking and eight caption styles.

`selectEngine()` prefers DigiClip when its binary is present *and* runnable
on the host, and falls back to the built-in engine otherwise. The reason is
surfaced in the dashboard.

### Integrations

| | Transport | Auth |
|---|---|---|
| **Postiz** | `POST /api/public/agent` (agent mode) or `POST /api/posts` with the full `CreatePostDto` | `AGENT_API_KEY` in the body, or a bearer token |
| **workflow engine** | `POST` to the production webhook, or `POST /api/v1/workflows/:id/execute` | `X-N8N-API-KEY` header |

A clip is published through Postiz when Postiz is configured; otherwise it
goes to the n8n webhook. When both are unavailable the queue entry is marked
failed with the reason and can be retried.

## Storage

`node:sqlite` in WAL mode. Tables: `sources`, `jobs`, `clips`,
`publish_queue`, `integrations`, `devices`, `settings`. The schema lives in
`apps/api/src/db/schema.ts` and is applied on every boot, so an upgrade never
needs a migration step for a fresh install.

Media files live on disk under `data/media/` and are referenced by relative
path, so the database stays small and the media directory can be moved to a
big disk or a network share.

## The queue

`apps/api/src/queue/index.ts` is a concurrency-limited runner
(`CLIPFORGE_CONCURRENCY`, default 2). Jobs are rows, not in-memory objects,
so a restart leaves a job in `running` rather than losing it — and the
dashboard shows the state truthfully, including failures.

## Clients

The dashboard is one React app. It is served three ways:

- directly by Vite in development, with `/api` and `/media` proxied,
- by the API itself in production (`apps/api/src/app.ts` serves
  `apps/dashboard/dist` when it exists),
- inside the Electron shell and the Capacitor Android app.

All of them talk to the same REST API, so the phone and the render box see
the same queue.
