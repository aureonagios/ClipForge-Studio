# Desktop and Android

The dashboard is one React app. Three shells deliver it: a browser, a native
desktop app and an Android app. All of them drive the same API, so a phone
can watch the render queue of a box in the next room.

```
apps/dashboard/   the UI — served by Vite in dev, by the API in production
apps/desktop/     Electron shell (Windows, macOS, Linux)
apps/android/     Capacitor project (Android, and iOS if you want it)
```

---

## Windows / macOS / Linux — Electron

`apps/desktop/electron/main.ts` opens the ClipForge URL in a frameless-ish
window, registers the machine with the API so it shows up in the device list,
and adds a **File → Open video…** item that uploads a file straight into the
studio.

### Run it

```bash
npm run -w @clipforge/desktop run dev
```

It opens `http://127.0.0.1:4318`. Point it somewhere else with:

```bash
CLIPFORGE_API_URL=http://192.168.1.50:4318 npm run -w @clipforge/desktop run dev
```

### Package a Windows installer

```bash
npm run -w @clipforge/desktop run dist:win
```

Output lands in `apps/desktop/out/`:

| Artefact | What it is |
|---|---|
| `ClipForge-Studio-1.0.0-x64.exe` | NSIS installer (choose the install folder, creates a desktop shortcut) |
| `ClipForge-Studio-1.0.0-x64.exe` (portable) | single file, runs without installing |

`electron-builder.yml` also defines `dmg` for macOS and `AppImage` for Linux —
`npm run -w @clipforge/desktop run dist` builds for the current platform.

### Signing

The build is unsigned, so Windows SmartScreen will warn on first run. For a
release build, add a certificate to the environment and reference it in
`electron-builder.yml`:

```yaml
win:
  certificateFile: ${env.WIN_CERT_PATH}
  certificatePassword: ${env.WIN_CERT_PASSWORD}
```

---

## Android — Capacitor

`apps/android` is a real Capacitor 7 project, scaffolded with the Capacitor
CLI (so the Gradle layout is the real one, not a hand-written approximation).

- `appId`: `app.clipforge.studio`
- `minSdk` 23, `compileSdk` 35, `targetSdk` 35
- The dashboard build is bundled into `android/app/src/main/assets/public/`

### Build an APK

You need a JDK 17 and the Android SDK (platform 35 + build-tools).

```bash
npm -w @clipforge/dashboard run build   # build the UI first
npm -w @clipforge/android run sync      # copy it into the Android project
npm -w @clipforge/android run build:debug
```

The APK lands in
`apps/android/android/app/build/outputs/apk/debug/app-debug.apk`.

For a release build, add a signing config to
`apps/android/android/app/build.gradle` and run `build:release`.

### Point the app at your server

The bundled UI calls the API on the same origin by default. On a phone that
will not be your PC, so set the API URL before syncing:

```bash
# apps/android/capacitor.config.ts
export default {
  appId: 'app.clipforge.studio',
  appName: 'ClipForge Studio',
  webDir: '../dashboard/dist',
  server: {
    url: 'http://192.168.1.50:4318',   // your render box
    cleartext: true,
  },
};
```

`android:usesCleartextTraffic="true"` is already set in the manifest, and
`res/xml/network_security_config.xml` limits cleartext to loopback and
private address ranges.

### Uploading from the phone

The dashboard's Sources tab posts a multipart upload to
`/api/sources/upload`. The API accepts the raw body with a `?name=` query
parameter, and the Electron shell uses the same route — so the phone, the
desktop and the browser all take the same path.

---

## What the clients share

| | Browser | Desktop | Android |
|---|---|---|---|
| Dashboard | yes | yes | yes |
| Render queue, live | yes | yes | yes |
| Upload a video | yes | yes (File → Open video…) | yes |
| Publish queue | yes | yes | yes |
| Integration health | yes | yes | yes |
| Native file picker | – | yes | yes (via the web input) |
| Registers as a device | – | yes (heartbeat every 30 s) | – |

## Remote rendering

The intended setup for a creator: a small always-on box (a mini-PC, a NUC, a
Raspberry Pi 5) runs the API and the render queue; the laptop and the phone
are clients.

```bash
# on the render box
CLIPFORGE_HOST=0.0.0.0 npm start
```

Then point both clients at `http://<box-ip>:4318`. Keep the port off the
public internet, or put it behind a reverse proxy with TLS — see
[`DEPLOY.md`](DEPLOY.md).
