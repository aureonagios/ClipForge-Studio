# Upstreams

ClipForge Studio is built on four upstream projects. This page records what
each one contributes, which revision is used, and how it is integrated — and
where the integration came from.

## A note on the links in the original brief

The brief named four repositories. Two of the URLs pointed at projects that do
not exist, and one of the real ones was under a different owner. The table
below is what the verification actually found.

| Named in the brief | Status | What exists |
|---|---|---|
| `DigiClip-CLI/DigiClip-CLI` | **Owner was wrong** | The project exists at **`n1zi/DigiClip-CLI`** — Rust, MIT, "DigiClip clipping engine: offline STT, smart clip picking, captioned 9:16 renders. One portable Rust exe." |
| `dinqclips/dinqclips` | **Does not exist** | No such user or organisation on GitHub; no repository, no code search hit, no fork or rename trace. It appears to have been invented. |
| n8n | Exists | `n8n-io/n8n` — 913 MB, 212 k stars, Sustainable Use License. Its **runtime is reimplemented in Rust** inside ClipForge (`apps/rust`) so the product does not have to ship it; n8n itself still works against the same contract. |
| Postiz | Exists | `gitroomhq/postiz-app` — AGPL-3.0, 42 k stars |

`n1zi` is the account behind DigiClip; the upstream README still links to the
older `n1ssyyy` handle, which no longer resolves.

## DigiClip-CLI — `n1zi/DigiClip-CLI`

- Revision: `4ef0a8ca006bb157fae35378a1191ad2ee84d769`
- Licence: MIT
- Vendored at: `vendor/digiclip-cli.tar.gz` (2.6 MB, 111 files)

This is the high-fidelity engine. It is a Rust binary that does offline
whisper.cpp transcription with word-level timing, YuNet face tracking with an
offline camera planner, LLM-ranked clip picking (OpenRouter, OpenAI,
Anthropic, Gemini, Ollama, Groq), eight caption styles burned in with libass,
and parallel rendering on NVENC / VideoToolock / libx264 at −14 LUFS.

ClipForge drives it through `apps/api/src/engines/digiclip-engine.ts`, whose
argument vector mirrors the upstream `src/cli.rs`:

```
digiclip <input> --mode clips --out-dir <dir> --count N
           --min-len S --max-len S --aspect 9:16 --kind smart
           --framing smart --layout single --caption-anim words
           --gpu false [--headline T] [--ai-provider P --ai-key K --ai-model M]
```

### Running it

```bash
./vendor/unpack.sh
./scripts/build-digiclip.sh      # needs cargo + cmake
```

The upstream project also publishes prebuilt binaries per platform
(`digiclip-linux-x64`, `digiclip-win-x64.exe`, `digiclip-macos-arm64`). They
are linked against a newer glibc than Debian 12 provides, so on an older
Linux host the binary exists but cannot start — ClipForge detects that, reports
it in the dashboard, and falls back to the built-in engine rather than failing
the job.

## DigiClip (desktop app) — `n1zi/DigiClip`

- Revision: `cf1300de759341a95dc7ca73ff7ef44444483862`
- Licence: MIT
- Vendored at: `vendor/digiclip-web.tar.gz` (2.0 MB, 334 files)

A Tauri application (`src-tauri` + `engine/` + a Vite frontend). ClipForge
keeps it as the reference for the desktop shell and for how the engine is
wired into a native app; the Electron shell in `apps/desktop` follows the same
shape (a thin shell around a web UI that talks to a local API).

## n8n — `n8n-io/n8n`

- Revision consulted: `7ff9ac9237f3285adf0549e5637cd627462f7f09`
- Licence: Sustainable Use License
- **Not vendored** — see the reasoning in `vendor/README.md`

ClipForge uses n8n in two ways:

1. **REST** — `GET /api/v1/workflows` with the `X-N8N-API-KEY` header, to list
   the workflows the key can see.
2. **Webhook** — every finished clip fires `clipforge.clip.ready` at the
   production webhook (`N8N_WEBHOOK_URL`). The workflow then decides what to
   do with it.

Two workflow templates ship in `integrations/n8n/workflows/`:

| Workflow | Path | What it does |
|---|---|---|
| `clipforge-publish.json` | `/webhook/clipforge-clip-ready` | Sends short clips straight to Postiz; routes long cuts to a team notification |
| `clipforge-approve.json` | `/webhook/clipforge-approve` | Pauses for a human decision, then publishes only if approved |

Import them from n8n's UI (*Workflows → Import from File*), or through the
REST API:

```bash
curl -X POST http://localhost:5678/api/v1/workflows \
  -H "X-N8N-API-KEY: $N8N_API_KEY" \
  -H 'Content-Type: application/json' \
  --data-binary @integrations/n8n/workflows/clipforge-publish.json
```

## Postiz — `gitroomhq/postiz-app`

- Revision consulted: `2e628a9227ff42eb55306aded7281c83f65cd28e`
- Licence: AGPL-3.0
- **Not vendored** — run it as a container

Postiz owns the social accounts and the publishing schedule. ClipForge calls
its public API:

- `POST /api/public/agent` — `{ text, apiKey }`, the path Postiz built for AI
  agents. `apiKey` must equal the server's `AGENT_API_KEY`.
- `POST /api/posts` — the full `CreatePostDto` (`type`, `date`, `tags`,
  `posts[].integration.id`, `posts[].value[].image[]`). Requires a session or
  bearer token.
- `POST /api/media/upload-simple` — the clip has to live inside Postiz before
  a post can point at it.
- `GET /api/integrations/` — the no-auth route that lists connected channels,
  used for the health check.

The Postiz stack needs PostgreSQL, Redis and a Temporal cluster. `docker-compose.yml`
wires all of it up, with the Temporal Elasticsearch dependency turned off
(`ENABLE_ES=false`) to keep it lighter than upstream's default.

## The substitutes for the project that does not exist

`dinqclips/dinqclips` is not a real repository, so there was nothing to
integrate. The nearest real projects that solve the same problem, if you want
to pull in more than ClipForge already does:

| Project | Licence | Note |
|---|---|---|
| `mutonby/openshorts` | MIT | closest in feature set — AI moment detection, face tracking, subtitles, dubbing, MCP server, and its own `examples/n8n` |
| `zhouxiaoka/autoclip` | MIT | local-first OpusClip alternative with smart reframing and an MCP server |
| `NaufalRizqullah/opensource-clipping` | open source | Whisper + Gemini + MediaPipe + Pyannote, auto-uploaders |
| `iamajmeena/neonclipping` | open source | paste a link, get captioned 9:16 clips locally |
| `ClipsAI/clipsai` | MIT | the Python library behind a lot of these tools |
| `xixihhhh/clipforge` | AGPL-3.0 | the other project called "ClipForge" — AI e-commerce shorts |

ClipForge already covers the core of these (moment detection, vertical
render, captions, publishing automation); the adapter pattern in
`apps/api/src/engines/` is where a third engine would plug in.
