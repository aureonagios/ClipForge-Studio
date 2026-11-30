# Vendored upstream projects

ClipForge Studio stands on four upstream projects. Three of them are
integrated rather than copied, because their licence and size make copying
the wrong call; two small ones are vendored here.

| Upstream | Role | How it is used | Licence |
|---|---|---|---|
| [n1zi/DigiClip-CLI](https://github.com/n1zi/DigiClip-CLI) | High-fidelity clip engine (Rust) | **Vendored** in `digiclip-cli/`, driven through `apps/api/src/engines/digiclip-engine.ts` | MIT |
| [n1zi/DigiClip](https://github.com/n1zi/DigiClip) | Desktop app (Tauri) | **Vendored** in `digiclip-web/` — reference for the desktop shell and for the `engine/` layout | MIT |
| [n8n-io/n8n](https://github.com/n8n-io/n8n) | Workflow automation | **Integrated** via the public REST API + webhook. Not copied: ~37 000 files and a "fair-code" licence | Sustainable Use Licence |
| [gitroomhq/postiz-app](https://github.com/gitroomhq/postiz-app) | Social accounts + publishing | **Integrated** via the public API, run as a container. Not copied: AGPL-3.0 and ~1 100 files | AGPL-3.0 |

## Why n8n and Postiz are not vendored

Both are large, both are actively released, and both are meant to be *run*
rather than embedded:

- **n8n** is 913 MB and ships under the Sustainable Use License. Committing
  its source into this repository would add tens of thousands of files that
  never change from our side, and would put a licence question in front of
  every downstream user. Instead, `integrations/n8n/` holds the workflow
  templates and the docker-compose wiring, and `apps/api/src/integrations/n8n.ts`
  talks to the public REST API (`/api/v1`, header `X-N8N-API-KEY`) and to a
  production webhook.
- **Postiz** is AGPL-3.0. It is run as its own container
  (`ghcr.io/gitroomhq/postiz-app`) and ClipForge calls its public API —
  `POST /api/public/agent` for the agent transport, `POST /api/posts` with the
  full `CreatePostDto` for the full transport.

Both keep upstream updates to a `docker compose pull`.

## Why DigiClip *is* vendored

It is small (111 files, MIT), it is the engine ClipForge's optional
high-fidelity path depends on, and pinning the exact revision means a build
is reproducible.

## Working with the vendored trees

The upstream **source is committed** as plain files under `vendor/`, so a
checkout is already usable. A handful of **binary** assets cannot live in a
text repository — the YuNet face-detection model, the bundled caption fonts,
the Windows `whisper-cli.exe` and the Tauri icons. `./vendor/unpack.sh`
reports which ones are missing and tells you how to get them:

```bash
./vendor/unpack.sh           # report what is missing
./vendor/unpack.sh --full    # re-clone both upstreams at their pinned SHAs
./scripts/build-digiclip.sh  # compile the Rust engine into vendor/digiclip-cli/bin/
```

None of them are needed to run ClipForge: they only matter when you build the
optional DigiClip engine or the Tauri desktop app.

`scripts/install-upstreams.sh` re-fetches both projects at their pinned
revisions and regenerates the tarballs under `vendor/`.

## Binary assets that are not committed

| Path | What it is |
|---|---|
| `digiclip-cli/models/yunet_2026may.onnx` | YuNet face-detection model used for smart reframing |
| `digiclip-cli/resources/fonts/*.ttf` | the eight caption fonts DigiClip can burn in |
| `digiclip-cli/resources/bin/win-x64/whisper-cli.exe` | the Windows offline transcription binary |
| `digiclip-web/src-tauri/icons/**` | Tauri application icons (PNG, ICO, ICNS) |
| `digiclip-web/site/*.png`, `digiclip-web/src/assets/*.png` | site and app artwork |
| `digiclip-web/**/fonts/*.ttf` | the desktop app's web fonts |

Fetch them with `./vendor/unpack.sh --full`.

## Pinned revisions

| Project | Commit |
|---|---|
| DigiClip-CLI | `4ef0a8ca006bb157fae35378a1191ad2ee84d769` |
| DigiClip (desktop) | `cf1300de759341a95dc7ca73ff7ef44444483862` |
| n8n | `7ff9ac9237f3285adf0549e5637cd627462f7f09` (reference only) |
| Postiz | `2e628a9227ff42eb55306aded7281c83f65cd28e` (reference only) |

See `THIRD_PARTY.md` for the full licence texts and attributions.
