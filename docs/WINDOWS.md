# ClipForge Studio on Windows

The Windows client is the desktop face of the platform: the whole studio in
one window, with the file association and deep-link hooks that make it feel
like a native tool.

## What the client is

An Electron 45 shell that loads the dashboard **from the ClipForge API's own
origin** — not from a bundled copy of the files. One origin means the UI, the
REST endpoints and the rendered media all come from one place, and the browser
rules that would otherwise apply to a `file://` page do not apply.

The shell is deliberately thin. It contributes:

- a native *File → Open video…* that uploads straight into the studio,
- the *Open with ClipForge Studio* file association for MP4 / MOV / MKV / WEBM,
- the `clipforge://` deep-link scheme,
- a single-instance lock, so the app never opens twice,
- a 30-second device heartbeat so the dashboard can show which machines are online.

Everything else — the clip pipeline, the render queue, publishing — happens in
the API.

## The Windows-specific pieces

### File association

`electron-builder.yml` registers the four video formats. The installer writes
the registry entries and the app declares the association for its own build:

```yaml
win:
  fileAssociations:
    - ext: mp4
      name: MP4 video
      description: ClipForge Studio project
      icon: build/icon.ico
      role: Viewer
```

When Windows launches the app for a file, the path is the first non-flag
argument in `process.argv`. The shell checks the extension against the known
video list, verifies the file exists, and uploads it to
`/api/sources/upload`.

### Deep links

```yaml
protocols:
  - name: ClipForge Studio
    schemes:
      - clipforge
```

so `clipforge://import?path=C:\videos\clip.mp4` opens the studio with that
video already imported. `app.setAsDefaultProtocolClient` is called on start.

### Single instance

```ts
const gotTheLock = app.requestSingleInstanceLock();
```

The second launch hands its arguments to the running instance, which raises the
existing window and uploads the file if there was one.

## Build

```powershell
npm ci
.\scripts\build-windows.ps1
```

Output in `apps/desktop/out/`:

| Artefact | What it is |
|---|---|
| `ClipForge-Studio-<version>-x64.exe` | NSIS installer (per-user, no admin rights needed) |
| `ClipForge-Studio-<version>-x64.exe` (portable) | runs without installing |
| `win-unpacked/` | the unpacked app, for testing |

## Requirements at runtime

| | |
|---|---|
| OS | Windows 10 1809+ / Windows 11 (x64) |
| RAM | 2 GB free |
| Disk | 400 MB |
| Network | reachability of the ClipForge API |

The client itself does not need ffmpeg — the API does the rendering. Point the
client at the API with:

```powershell
$env:CLIPFORGE_API_URL = "http://192.168.1.20:4318"
```

## Signing

The installer is **unsigned by default**. Windows SmartScreen warns on first
run until the app has a reputation or a valid signature. To sign it, provide a
certificate:

```powershell
$env:CSC_LINK = "C:\certs\cert.pfx"
$env:CSC_KEY_PASSWORD = "…"
.\scripts\build-windows.ps1 -Sign
```

`build-windows.ps1` prints the signature state of the artefact it produced, so
you always know whether what you are about to ship is signed.

## Firewall

The client only makes outbound requests to the API, so no inbound rule is
needed. If the API runs on the same machine on port 4318, allow it:

```powershell
New-NetFirewallRule -DisplayName "ClipForge API" -Direction Inbound -LocalPort 4318 -Protocol TCP
```

## What is verified and what is not

Verified: the Electron main process and preload compile with `tsc` after the
Windows changes, the dashboard renders in the window, the API origin is loaded
correctly, and the upload path is the same one the smoke test exercises.

**Not** verified: `electron-builder --win` was never executed here — this
machine is Linux and the Windows packaging toolchain is not on it. The
installer, the file associations and the deep-link registration are configured
but not built.
