# ClipForge Studio — Android

The Android client is a **Capacitor 7** shell around the same React dashboard
the browser and the desktop client use. The dashboard is compiled to static
files and copied into the APK, so the app renders instantly and works offline;
everything that needs a server (the clip pipeline, publishing) goes through the
ClipForge API.

| | |
|---|---|
| Package | `app.clipforge.studio` |
| minSdk / targetSdk / compileSdk | 23 / 35 / 35 |
| Version | 1.1.0 (versionCode 2) |
| Build variants | `debug`, `staging`, `release` |

## Requirements

| Tool | Version |
|---|---|
| Node | 22+ |
| JDK | 17+ |
| Android SDK | platform 35, build-tools 35 |
| Gradle | supplied by the wrapper (`gradlew`) — nothing to install |

```bash
export ANDROID_HOME="$HOME/Android/Sdk"
export PATH="$PATH:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin"
```

## Build

```bash
./scripts/bootstrap.sh          # once — installs the workspaces
./scripts/build-android.sh      # debug APK
```

The script checks the toolchain, rebuilds the dashboard, runs `npx cap copy`
and then the Gradle build. The APK lands in:

```
apps/android/android/app/build/outputs/apk/debug/app-debug.apk
```

Variants:

```bash
./scripts/build-android.sh staging     # staging label + version suffix
./scripts/build-android.sh release     # minified + shrunk, signed
```

Install it on a device:

```bash
adb install -r apps/android/android/app/build/outputs/apk/debug/app-debug.apk
```

## Release signing

No key is committed. Either set four environment variables:

```bash
export CLIPFORGE_ANDROID_KEYSTORE=/abs/path/clipforge-release.jks
export CLIPFORGE_ANDROID_KEYSTORE_PASSWORD=…
export CLIPFORGE_ANDROID_KEY_ALIAS=clipforge
export CLIPFORGE_ANDROID_KEY_PASSWORD=…
```

…or copy `apps/android/keystore.properties.example` to
`apps/android/android/keystore.properties` and fill it in. The environment
variables win if both are present.

Create a keystore once:

```bash
keytool -genkeypair -v -keystore clipforge-release.jks \
  -keyalg RSA -keysize 2048 -validity 10000 -alias clipforge
```

Without a keystore the release build still succeeds but produces an **unsigned**
APK — `build-android.sh` says so explicitly at the end.

## Pointing the app at your API

The app talks to a ClipForge API over the network. By default it uses
`http://127.0.0.1:4318`, which on an emulator means the emulator itself. For a
real device, set the host before syncing:

```bash
export CLIPFORGE_ANDROID_API_HOST=http://192.168.1.20:4318
cd apps/android && npx cap copy android
```

Cleartext HTTP is allowed **only** for loopback and private ranges — see
`android/app/src/main/res/xml/network_security_config.xml`. A public IP over
plain HTTP is blocked by the platform.

## Permissions

| Permission | Why |
|---|---|
| `INTERNET` | talk to the ClipForge API |
| `ACCESS_NETWORK_STATE` | detect an offline API and show it in the UI |
| `READ_MEDIA_VIDEO` | pick a video already on the device to cut |

## Build variants in detail

| Variant | App id | Label | Signed | Minified |
|---|---|---|---|---|
| `debug` | `app.clipforge.studio` | ClipForge Studio | no | no |
| `staging` | `app.clipforge.studio` | ClipForge Studio (staging) | no | no |
| `release` | `app.clipforge.studio` | ClipForge Studio | yes, with the keystore | yes (R8 + resource shrinking) |

No variant changes the application id: the instrumented test asserts the
package name of the app under test, so the id has to stay the same across
builds. Staging is told apart by its label and its version suffix instead.

## CI

`.github/clipforge-ci-android.yml` builds the debug APK on every push. It sits
next to the CI workflow rather than inside `.github/workflows/` — see
[`docs/CI-SETUP.md`](CI-SETUP.md) for why, and how to move it into place.

## Troubleshooting

**`SDK location not found`** — `ANDROID_HOME` is not set or wrong.

**`Gradle build failed` after changing `build.gradle`** — the Android Gradle
Plugin needs to download a few artifacts the first time; run
`./gradlew --no-daemon assembleDebug` once with network access.

**The app shows a blank screen** — the API is not reachable. Check
`CLIPFORGE_ANDROID_API_HOST`, and confirm the phone and the API machine are on
the same network.

**Release APK is rejected by Play** — the app id is already used by another
upload, or the APK is unsigned.
