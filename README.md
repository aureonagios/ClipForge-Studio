<p align="center">
  <img src="docs/assets/logo.svg" alt="ClipForge Studio" width="120" />
</p>

<h1 align="center">ClipForge Studio</h1>

<p align="center">
  Turn one long video into a week of shorts — and post all of it from one dashboard.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/UPSTREAMS.md">Upstreams</a> ·
  <a href="docs/DEPLOY.md">Deploy</a> ·
  <a href="docs/DESKTOP-AND-ANDROID.md">Desktop &amp; Android</a>
</p>

---

## What it does

Paste a YouTube, Twitch or Vimeo link — or drop in a file — and ClipForge:

1. **Pulls the video in** and probes it (duration, resolution, fps, audio).
2. **Finds the strong moments.** The built-in engine profiles the audio
   (RMS energy, voice activity) and the picture (scene cuts), then scores
   every candidate window on speech density, dynamic range, visual pace and
   how cleanly the clip opens.
3. **Cuts them to 9:16** with a blurred pad that keeps the whole frame
   visible, loudness normalised to −14 LUFS, a fitted headline overlay and an
   animated progress bar.
4. **Burns in captions** when a transcript is available — karaoke-style, with
   word-level highlighting.
5. **Renders the long cut** too, if you want it.
6. **Hands the clips to Postiz** (social accounts, scheduling) or to a
   **workflow** when you want an approval step in between. The workflow
   runtime is ClipForge's own Rust engine — it speaks n8n's API, so n8n
   itself still works if you prefer it.

Everything happens on one screen: sources, render queue, clip gallery,
publish queue and integration health.

## Why it is built this way

- **The clip picker works without a model.** No API key, no GPU, no model
  files. The signal-processing path is enough to find the loud, alive parts
  of a talk or a stream. DigiClip is plugged in as an *optional* upgrade for
  offline transcription, face tracking and LLM-ranked picks.
- **ClipForge never talks to a social network.** Postiz owns the accounts and
  the schedule; the workflow engine owns the automation. If Postiz is not
  configured, a clip is handed to the workflow webhook instead.
- **The workflow engine is Rust, and it is ours.** n8n's contract is
  reimplemented in ~2.4k lines instead of shipping 870k lines of backend and
  1.02M lines of nodes. The same workflow files run unchanged, and the
  dashboard's n8n integration needed no edit. See
  [`docs/WORKFLOW-ENGINE.md`](docs/WORKFLOW-ENGINE.md).
- **It degrades instead of failing.** No ffmpeg filter quirks, no missing
  transcript, no Postiz — each one has a defined fallback, and the dashboard
  tells you which path is live.

## Quick start

```bash
git clone https://github.com/mb2638512-a11y/ClipForge-Studio.git
cd ClipForge-Studio
./scripts/bootstrap.sh          # installs deps, checks ffmpeg/yt-dlp, builds the UI
npm run dev                     # API on :4318, dashboard on :5173
```

Open <http://localhost:5173>, add a source, press **Forge clips**.

Production-style, single origin:

```bash
npm run build && npm start      # everything on :4318
```

### Requirements

| | |
|---|---|
| Node | 22.5 or newer (the API uses the built-in `node:sqlite`) |
| ffmpeg + ffprobe | any recent build; `apt install ffmpeg` / `brew install ffmpeg` |
| yt-dlp | optional, needed for YouTube / Twitch / Vimeo links (`pip install yt-dlp`) |

## The stack

| Piece | Choice | Why |
|---|---|---|
| API | Node 22 + Express + TypeScript | runs straight from source with Node's type stripping |
| Storage | `node:sqlite` (WAL) | zero native dependencies, one file to back up |
| Dashboard | React 18 + Vite | one codebase that serves the web, desktop and Android |
| Rendering | ffmpeg / ffprobe | the only hard dependency, and it is everywhere |
| Clip engine | built-in, with DigiClip CLI as an optional upgrade | see `docs/UPSTREAMS.md` |
| Publishing | Postiz + n8n | the accounts and the automation stay in tools that already own them |

## Repository layout

```
ClipForge-Studio/
├── apps/
│   ├── api/            Express API, pipeline, engines, integrations
│   ├── rust/           the workflow engine (Rust) — replaces the n8n runtime
│   ├── dashboard/      React dashboard (web + desktop + Android shell)
│   ├── desktop/       Electron shell for Windows / macOS / Linux
│   └── android/       Capacitor project for Android
├── integrations/
│   ├── n8n/           workflow templates
│   └── postiz/        temporal config + setup notes
├── vendor/            vendored DigiClip sources, licences, checksums
├── scripts/           bootstrap, upstream fetch, DigiClip build, smoke test
├── docs/              architecture, upstreams, deploy, desktop/Android, report
└── docker-compose.yml the whole stack
```

## Desktop and Android

The dashboard is one web app, so it ships three ways:

- **Windows / macOS / Linux** — an Electron shell (`apps/desktop`). Build a
  Windows installer with `npm run -w @clipforge/desktop run dist:win`.
- **Android** — a Capacitor project (`apps/android`) with the dashboard
  bundled into the APK.
- **Browser** — the same thing, no shell.

All three talk to the same API, so a phone can watch the render queue of a
mini-PC in the next room. See `docs/DESKTOP-AND-ANDROID.md`.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API + dashboard with hot reload |
| `npm run build` | builds the dashboard and type-checks the API |
| `npm test` | unit tests for the pipeline and the integrations |
| `npm run smoke` | end-to-end: makes a video, renders clips, checks them |
| `npm run typecheck` | type-checks every workspace |
| `./vendor/unpack.sh` | unpacks the vendored upstream sources |
| `./scripts/build-digiclip.sh` | compiles the optional high-fidelity engine |
| `./scripts/install-upstreams.sh` | re-fetches the upstreams at their pinned commits |

## Configuration

Everything is environment-driven — see [`.env.example`](.env.example). The
values that matter:

| Variable | Default | Meaning |
|---|---|---|
| `CLIPFORGE_PORT` | `4318` | API port |
| `CLIPFORGE_PUBLIC_URL` | `http://localhost:4318` | used to build media links for Postiz/n8n |
| `CLIPFORGE_CONCURRENCY` | `2` | render jobs in parallel |
| `CLIPFORGE_DIGICLIP_BIN` | `vendor/digiclip-cli/bin/digiclip` | the optional engine |
| `POSTIZ_URL` | `http://localhost:3000` | Postiz base URL |
| `POSTIZ_AGENT_API_KEY` | — | Postiz `AGENT_API_KEY`; enables the agent transport |
| `N8N_URL` | `http://localhost:5678` | workflow engine base URL (n8n-compatible) |
| `N8N_API_KEY` | — | API key for `/api/v1` |
| `N8N_WEBHOOK_URL` | — | production webhook that receives clip events |

The workflow engine reads its own variables: `CLIPFORGE_WF_PORT`,
`CLIPFORGE_WF_DB`, `CLIPFORGE_WF_API_KEY`, `CLIPFORGE_WF_WORKFLOWS_DIR` —
see [`docs/WORKFLOW-ENGINE.md`](docs/WORKFLOW-ENGINE.md).

## Licence

MIT — see [`LICENSE`](LICENSE). The vendored and integrated upstream projects
keep their own licences; the details are in
[`vendor/THIRD_PARTY.md`](vendor/THIRD_PARTY.md).

## Continuous integration

The GitHub Actions workflow ships as **`.github/clipforge-ci.yml`** rather than
`.github/workflows/ci.yml`, because the GitHub App that performed the initial
push does not hold the `workflows: write` permission. One command turns CI on:

```bash
mv .github/clipforge-ci.yml .github/workflows/ci.yml
```

See [`docs/CI-SETUP.md`](docs/CI-SETUP.md).

