# ClipForge Studio — Windows desktop client

The Windows client is an **Electron 45** shell around the same React dashboard
the browser gets. The dashboard is served by the ClipForge API on a single
origin, so the window, the REST calls and the rendered clips all come from one
place and there is no CORS to fight.

| | |
|---|---|
| Shell | Electron 45 (CommonJS, compiled to `dist/main.js`) |
| Packaging | electron-builder → NSIS installer + portable `.exe` |
| Formats | MP4, MOV, MKV, WEBM, M4V |
| App id | `app.clipforge.studio` |

## Build

```powershell
# from the repository root
npm ci
npm -w @clipforge/desktop run build          # compile main.js + preload.js
npm -w @clipforge/desktop run dist:win       # installer + portable exe
```

The artefacts land in `apps/desktop/out/`:

```
ClipForge-Studio-1.0.0-x64.exe      ← NSIS installer
ClipForge-Studio-1.0.0-x64.exe      ← portable (no install needed)
```

Or use the helper script, which also checks the toolchain and reports the
signature state:

```powershell
.\scripts\build-windows.ps1
.\scripts\build-windows.ps1 -Configuration release -Sign
```

## What the Windows build adds over the shared code

### "Open with ClipForge Studio"

The installer registers the app for `.mp4`, `.mov`, `.mkv` and `.webm`. Right
clicking a video → *Open with* → *ClipForge Studio* launches the app and the
video is pushed straight into the studio as a new source. The path arrives in
`process.argv`, is checked against the known video extensions, and is uploaded
to `/api/sources/upload`.

### Deep links

The installer also registers the `clipforge://` scheme, so a link can hand a
file to the app:

```
clipforge://import?path=C:\videos\clip.mp4
```

### One window only

The app takes a single-instance lock. A second launch — from the file
association, or from a second copy of the shortcut — hands its arguments to the
running window instead of opening a second one, and the running window is
raised.

## Where the API has to be

The shell needs to reach a ClipForge API. By default it uses
`http://127.0.0.1:4318`; override it per machine:

```powershell
$env:CLIPFORGE_API_URL = "http://192.168.1.20:4318"
npm -w @clipforge/desktop run dev
```

If the API is not reachable the window shows a dialog that says so, instead of
a blank screen.

## Code signing

`electron-builder` signs the installer automatically when it finds a
certificate in the Windows certificate store or in `CSC_LINK` /
`CSC_KEY_PASSWORD`. Without one, the installer is unsigned and SmartScreen
warns on first run — click *More info* → *Run anyway*, or buy a code-signing
certificate.

## Icons

The build resources live in `apps/desktop/build/` (`icon.ico` for the
installer and the file-association icons). If they are missing, the installer
falls back to the default Electron icon.

## Troubleshooting

**`electron-builder` cannot find the app icon** — create
`apps/desktop/build/icon.ico` (256×256, multi-resolution) or drop the
`icon:` / `installerIcon:` keys from `electron-builder.yml`.

**The installer warns about an unknown publisher** — that is the unsigned
state described above.

**The window is blank** — the API is not running or `CLIPFORGE_API_URL` points
somewhere else. The shell reports this in a dialog.

**`npm run build` fails with TS5058** — you are on an older commit where the
build script pointed at `electron/tsconfig.json` instead of `tsconfig.json`.
That was fixed on `main`; take the latest.
