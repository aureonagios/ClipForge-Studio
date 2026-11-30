# ClipForge Studio on Android

How the Android client fits into the platform, and how to build and ship it.

## What the app is

The dashboard you see in the browser is a React app. The Android build
**bundles that same app** into an APK with Capacitor 7 — there is no second
UI to maintain. The APK carries:

- the compiled dashboard (`app/src/main/assets/public/`),
- the Capacitor bridge and the WebView shell,
- the branded launcher icon and splash screen (generated from code by
  `scripts/generate-android-icons.mjs`, so no binaries live in git).

What the APK does **not** carry is the clip pipeline. Rendering a 9:16 short
needs ffmpeg, and ffmpeg on Android is a packaging project of its own. So the
app is a **client**: it drives a ClipForge API that runs on a server (your
laptop, a VPS, a home box) and shows the results. That is also why the app
talks to `CLIPFORGE_ANDROID_API_HOST` rather than doing any work itself.

## The shape of a session

1. The app opens on the Studio screen, served from the bundled assets.
2. The dashboard asks the API for sources, jobs and clips — the API URL comes
   from `server.host` in `capacitor.config.ts`.
3. You pick a source, set the shape of the cut, press **Forge clips**.
4. The API renders in the background; the app polls the job and shows live
   progress.
5. When the clip is ready, the app downloads it or hands it to Postiz / n8n.

Because step 4 happens on the server, closing the app does not cancel a render.

## Network

The API serves plain HTTP on the LAN, so the app needs cleartext. That is
allowed **only** for loopback and private ranges:

```xml
<!-- android/app/src/main/res/xml/network_security_config.xml -->
<domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="true">127.0.0.1</domain>
    <domain includeSubdomains="true">10.0.2.2</domain>
    <domain includeSubdomains="true">localhost</domain>
    <domain includeSubdomains="true">192.168.0.0</domain>
    <domain includeSubdomains="true">172.16.0.0</domain>
</domain-config>
```

Everything else — a public hostname over plain HTTP — is blocked by the
platform. Put the API behind HTTPS for anything beyond a home network.

## Build

```bash
./scripts/bootstrap.sh
./scripts/build-android.sh            # debug
./scripts/build-android.sh release    # signed, minified
```

Full instructions, including signing, are in
[`apps/android/README.md`](../apps/android/README.md).

## Shipping it

1. `./scripts/build-android.sh release` with the four
   `CLIPFORGE_ANDROID_*` environment variables set.
2. The signed APK is in
   `apps/android/android/app/build/outputs/apk/release/`.
3. Upload it to the Play Console, or distribute it directly — the app asks for
   no permissions beyond network access and reading a video from the device.

## What is verified and what is not

Verified on the build machine: the Capacitor project is a real CLI-generated
Capacitor 7 project, the dashboard assets are synced into it, the Gradle
configuration is valid, the launcher icons and splash screens are generated,
and the manifest carries the permissions above.

**Not** verified: `assembleDebug` and `assembleRelease` were never executed,
because this machine has no Android SDK. The Gradle build on this branch is
configuration only — the same files the CLI generated, plus release signing,
a staging variant, R8 rules and the build script.
