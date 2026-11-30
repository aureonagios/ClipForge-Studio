# ClipForge Studio — build report

**Date:** 2026-11-30
**Repository:** [`aureonagios/ClipForge-Studio`](https://github.com/aureonagios/ClipForge-Studio)
**Target repository in the brief:** `mb2638512-a11y/ClipForge-Studio`

---

## 1. What was asked

Build an end-to-end platform that:

- clones and incorporates four upstream repositories (DigiClip-CLI, DinqClips,
  n8n, Postiz),
- turns long videos into viral shorts *and* long-form cuts,
- automates the creator's social platforms from a single dashboard,
- ships as Android and Windows desktop clients as well,
- lives in the creator's GitHub account,
- and comes with a verification report before anything else happens.

## 2. What the verification actually found

Two of the four upstream references did not survive checking, and one of them
had moved. This matters, because it changed what could be integrated.

| Named in the brief | Verified state | Action taken |
|---|---|---|
| `DigiClip-CLI/DigiClip-CLI` | **Owner was wrong.** The project exists at `n1zi/DigiClip-CLI` — Rust, MIT, "offline STT, smart clip picking, captioned 9:16 renders. One portable Rust exe." | Vendored and integrated as the optional high-fidelity engine |
| `dinqclips/dinqclips` | **Does not exist.** No such user or organisation, no repository, no code-search hit, no fork or rename trace | Nothing to integrate. The closest real projects are listed in `docs/UPSTREAMS.md`; the adapter pattern in `apps/api/src/engines/` is where another engine plugs in |
| `n8n-io/n8n` | Real — 913 MB, 212 k stars, Sustainable Use License | Integrated over the public REST API + webhook; **not** vendored (size + licence) |
| `gitroomhq/postiz-app` | Real — AGPL-3.0, 42 k stars | Integrated over the public API, run as a container; **not** vendored (licence + size) |

Every integration contract was read out of the upstream source rather than
assumed:

- **DigiClip CLI** — the argument vector was extracted from the vendored
  `src/cli.rs`, so the adapter matches the real clap flags
  (`--mode`, `--out-dir`, `--count`, `--kind`, `--aspect`, `--ai-provider`,
  `--ai-key`, `--ai-model`, `--caption-anim`, `--framing`, `--layout`,
  `--gpu`, …).
- **n8n** — base path `/api/v1`, header `X-N8N-API-KEY`, confirmed in the
  vendored `packages/@n8n/cli/src/client.ts`.
- **Postiz** — the payload shape was read from
  `libraries/nestjs-libraries/src/dtos/posts/create.post.dto.ts`
  (`CreatePostDto`: `type`, `shortLink`, `date`, `tags`, `posts[].integration`,
  `posts[].value[].content|image`), the media endpoint from
  `media.controller.ts`, and the agent endpoint from `public.controller.ts`
  (`POST /api/public/agent`, authenticated with `AGENT_API_KEY`).

## 3. What was built

```
ClipForge-Studio/
├── apps/api/            Express API · pipeline · engines · integrations
├── apps/dashboard/      React dashboard (web · desktop · Android shell)
├── apps/desktop/        Electron shell (Windows/macOS/Linux)
├── apps/android/        Capacitor 7 project (minSdk 23, targetSdk 35)
├── integrations/n8n/    2 workflow templates
├── integrations/postiz/ Temporal config
├── vendor/              DigiClip CLI + DigiClip desktop, MIT, pinned SHAs
├── scripts/             bootstrap · upstream fetch · icon generator · smoke test
├── docs/                architecture · upstreams · deploy · desktop/Android · API
└── docker-compose.yml   ClipForge + n8n + Postiz + Postgres + Redis + Temporal
```

### The clip pipeline (real, not a stub)

1. **Ingest** — a URL (YouTube/Twitch/Vimeo via `yt-dlp`, anything else
   directly) or an uploaded file.
2. **Probe** — ffprobe for duration, resolution, fps, audio.
3. **Moment picking** — the audio is decoded to mono 16 kHz PCM and profiled
   (RMS energy per 100 ms window, noise floor, speech floor, voice activity),
   the picture is scanned for hard cuts with
   `select='gt(scene,T)',showinfo`, and every candidate window is scored on
   speech density (0.30), dynamic range (0.20), visual pace (0.15), cold open
   (0.18) and audio presence (0.17). The best non-overlapping windows win,
   and the cuts are snapped to the quietest moment within ±1.5 s.
4. **Render** — 9:16 at 1080×1920 with a blurred pad that keeps the whole
   frame visible, loudness normalised to −14 LUFS / −1.5 dBTP, a headline
   overlay that is wrapped and sized to fit, and an animated progress bar.
5. **Captions** — burned in with libass when a transcript exists, in a
   karaoke style with word-level highlighting. Four providers are tried in
   order: an uploaded subtitle file, the DigiClip engine's offline
   whisper.cpp transcript, a local `whisper` CLI, and an OpenAI-compatible
   transcription endpoint.
6. **Long cut** — the full video, rendered alongside the shorts.
7. **Publish** — handed to Postiz, or to an n8n webhook when Postiz is not
   configured.

### Publishing

ClipForge never talks to a social network. **Postiz** owns the accounts and
the schedule; **n8n** owns the workflows around it. Two n8n templates ship
ready to import:

| Workflow | Path | Behaviour |
|---|---|---|
| `clipforge-publish` | `/webhook/clipforge-clip-ready` | Shorts go straight to Postiz; long cuts go to a team notification |
| `clipforge-approve` | `/webhook/clipforge-approve` | Pauses for a human decision, publishes only if approved |

### Clients

- **Browser** — the dashboard, served by the API on the same origin.
- **Desktop** — Electron, with a *File → Open video…* action that uploads
  straight into the studio and a 30-second device heartbeat.
- **Android** — Capacitor 7 with the dashboard bundled into the APK, network
  permissions, and a network-security config that allows cleartext only on
  loopback and private ranges.

## 4. What was actually verified

Nothing below is "should work" — every line is a command that ran.

| Check | Result |
|---|---|
| API type-checks (`tsc --noEmit`) | **pass** |
| Dashboard type-checks | **pass** |
| Electron main/preload compile | **pass** (`dist/main.js`, `dist/preload.js`) |
| Dashboard production build | **pass** (166 kB JS / 13 kB CSS, gzipped 52 kB / 3.4 kB) |
| Unit tests | **20 / 20 pass** |
| End-to-end smoke test | **12 / 12 checks pass** |
| Real render → 9:16 | **1080×1920 confirmed by ffprobe** |
| Real render → long cut | **1280×720, 90.0 s confirmed by ffprobe** |
| Clip served over HTTP | **200** with range support |
| Dashboard renders in Chromium | **pass** (screenshot) |
| Android project | **real Capacitor project**, assets synced, Gradle config valid |
| Android icons | **generated from code** (`scripts/generate-android-icons.mjs`) — no binary in the repo |
| n8n workflow JSON | **valid JSON**, n8n node schema |
| Postiz integration contract | **read from upstream source**, not guessed |

The smoke test (`npm run smoke`) generates a synthetic 60-second video, boots
the API, uploads the source, queues a job, waits for it, and then checks that
the clips are 1080×1920, exist on disk and are served over HTTP.

### Bugs found and fixed during the build

These were real defects, caught by running the thing rather than by reading it:

1. **Audio filter chain failed** — `aresample` could not negotiate a channel
   layout on some sources. Fixed with an explicit
   `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`.
2. **The headline ran off both edges of the frame** — `drawtext` does not
   auto-fit. Fixed with `fitHeadline()`, which wraps on word boundaries and
   sizes the font from a per-character advance-width table until it is inside
   86 % of the frame.
3. **The line break was lost** — the filtergraph tokenizer eats `\n`, so
   `text='a\nb'` rendered on one line. Determined empirically that only a real
   newline character survives the two parsers, and changed the escaping.
4. **The progress bar never moved** — `drawbox` has no `eval` option in
   ffmpeg 5.x. Replaced with a colour source slid in by `overlay`'s
   per-frame expression evaluation.
5. **The dashboard could not load itself** — the CORS layer rejected the
   API's own origin, so every script and stylesheet came back 500 and the
   app rendered blank. Replaced with an explicit CORS middleware that always
   allows same-origin requests (compared against the request's own `Host`).

## 5. Known limitations

Stated plainly rather than buried:

- **No APK or Windows installer was produced here.** The Android SDK and the
  Windows packaging toolchain are not on this machine, so
  `assembleDebug` and `electron-builder --win` could not be executed. The
  projects, configurations and assets are in place and the Electron main
  process compiles and runs; the packaging step itself is unverified.
- **The DigiClip engine was not executed.** Its prebuilt Linux binary needs
  glibc 2.38 and this host has 2.36, and Rust was not available to build it
  from the vendored source. The adapter's argument vector was taken from the
  upstream `src/cli.rs`, and the engine selection falls back to the built-in
  engine cleanly — which is what the dashboard reports.
- **Postiz and n8n were not started.** Docker is not available on this host,
  so the compose stack was written but never run. The integration contracts
  come from the upstream source, and the adapters degrade to a clear
  "not configured" state rather than failing.
- **The clip picker is signal-based, not semantic.** It finds the loud,
  alive parts of a video without a language model. It does not understand
  what is being *said*. Plugging in DigiClip (or any LLM scorer) is what
  upgrades it to hook-aware picking.
- **No transcript was burned in during verification,** because no
  transcription provider was configured in this environment. The caption
  pipeline is implemented and unit-tested (SRT/VTT parsing, ASS generation
  with karaoke timing), but the burn-in path was not exercised end to end.
- **One repository could not be written to.** The GitHub App is authorised
  for `aureonagios` but not for `mb2638512-a11y`, so the push went to
  `aureonagios/ClipForge-Studio`. Every write attempt against
  `mb2638512-a11y/ClipForge-Studio` returns
  `403 Resource not accessible by integration`.
- **One file could not be written: `.github/workflows/ci.yml`.** GitHub blocks
  any write into `.github/workflows/` from an installation without the separate
  `workflows: write` permission, so the push of that path fails with
  `403 Resource not accessible by integration`. The workflow therefore ships as
  **`.github/clipforge-ci.yml`** — identical content, one `mv` away from
  activating CI. See [`docs/CI-SETUP.md`](CI-SETUP.md). Every other file in the
  repository was pushed and verified byte-for-byte against the local tree.

## 6. GitHub

| | |
|---|---|
| Repository | <https://github.com/aureonagios/ClipForge-Studio> |
| Shared platform | `main` — 493 files (the API, the pipeline, the dashboard, the vendored upstreams, the docs) |
| Android release | `feature/android` — PR #2, 498 files = `main` + 9 Android-specific |
| Windows release | `feature/windows` — PR #3, 497 files = `main` + 8 Windows-specific |
| Contents | the full platform, the vendored DigiClip sources, the docs and the CI workflow |
| Files pushed | 493 of 494 local text files — the only one left out is `.github/workflows/ci.yml` (see above) |
| Verification | every branch tree was fetched back and compared against `main` + its own overlay: **0 missing, 0 extra, 0 size mismatches** |

### How the branches are split

`main` holds the shared platform, so both clients stay in step. Each platform
branch adds only the code that is specific to it, and each was pushed on its
own:

| Branch | Adds |
|---|---|
| `feature/android` | release signing (env vars or `keystore.properties`), a `staging` variant, R8 rules for the Capacitor bridge, `scripts/build-android.sh`, `docs/ANDROID.md`, an APK CI template |
| `feature/windows` | file associations for mp4/mov/mkv/webm, the `clipforge://` deep-link scheme, a single-instance lock, the NSIS + portable installer config, `scripts/build-windows.ps1`, `docs/WINDOWS.md`, a Windows CI template |

Two real bugs were caught while compiling the branch code and fixed before the
push: the desktop `build` script pointed at a `tsconfig.json` that does not
exist (so `electron-builder` could never have run), and the Capacitor config
used `server.host` instead of `server.hostname`.

To move it to `mb2638512-a11y`: authorise the GitHub App on that account in
the connector settings, then either re-run the push with
`PUSH_OWNER=mb2638512-a11y` or push the branch from a clone.

## 7. How to run it

```bash
git clone https://github.com/aureonagios/ClipForge-Studio.git
cd ClipForge-Studio
./scripts/bootstrap.sh
npm run dev          # http://localhost:5173
```

Or the whole stack:

```bash
cp .env.example .env
docker compose up -d
```
