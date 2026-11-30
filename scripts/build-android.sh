#!/usr/bin/env bash
#
# Build the ClipForge Studio Android app.
#
#   ./scripts/build-android.sh              # debug APK
#   ./scripts/build-android.sh release      # release APK (needs a keystore)
#   ./scripts/build-android.sh staging      # staging APK
#
# What it does, in order:
#   1. checks that Node, Java and the Android SDK are actually there;
#   2. rebuilds the dashboard and copies it into the APK (npx cap copy);
#   3. runs the Gradle build;
#   4. prints the path and the size of the resulting APK.
#
set -euo pipefail

VARIANT="${1:-debug}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_DIR="$ROOT/apps/android"
GRADLE_DIR="$ANDROID_DIR/android"

case "$VARIANT" in
  debug|release|staging) ;;
  *) echo "usage: $0 [debug|release|staging]" >&2; exit 2 ;;
esac

say() { printf '\033[36m▸\033[0m %s\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

say "variant: $VARIANT"

# ---- 1. toolchain ---------------------------------------------------------
command -v node >/dev/null 2>&1 || die "node is not on PATH (Node 22+ required)"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] \
  || die "Node 22+ is required (found $(node -v))"

command -v java >/dev/null 2>&1 || die "java is not on PATH (JDK 17+ required)"
JAVA_MAJOR="$(java -version 2>&1 | head -1 | sed -E 's/.*version "([0-9]+).*/\1/')"
[ "$JAVA_MAJOR" -ge 17 ] || die "JDK 17+ is required (found $JAVA_MAJOR)"

: "${ANDROID_HOME:=${ANDROID_SDK_ROOT:-}}"
[ -n "$ANDROID_HOME" ] || die "ANDROID_HOME is not set"
[ -d "$ANDROID_HOME" ] || die "ANDROID_HOME points at $ANDROID_HOME, which does not exist"
say "java $JAVA_MAJOR · android sdk $ANDROID_HOME"

# ---- 2. dashboard -> APK assets -------------------------------------------
say "building the dashboard"
(cd "$ROOT" && npm -w @clipforge/dashboard run build >/dev/null)

say "copying the dashboard into the Android project"
if [ -d "$ROOT/node_modules" ]; then
  (cd "$ANDROID_DIR" && npx --no-install cap copy android)
else
  say "node_modules missing — run ./scripts/bootstrap.sh first, skipping cap copy"
fi

# ---- 3. gradle ------------------------------------------------------------
TASK="assemble$(printf '%s' "${VARIANT:0:1}" | tr '[:lower:]' '[:upper:]')${VARIANT:1}"
say "gradle $TASK"
(cd "$GRADLE_DIR" && ./gradlew --no-daemon "$TASK")

# ---- 4. result ------------------------------------------------------------
APK_DIR="$GRADLE_DIR/app/build/outputs/apk/$VARIANT"
APK="$(find "$APK_DIR" -name '*.apk' -type f 2>/dev/null | head -1)"
[ -n "$APK" ] || die "no APK found in $APK_DIR"

SIZE="$(du -h "$APK" | cut -f1)"
printf '\n\033[32m✓ %s\033[0m  %s  (%s)\n' "$VARIANT APK" "$APK" "$SIZE"

if [ "$VARIANT" = "release" ]; then
  if [ -f "$ANDROID_DIR/android/app/build/outputs/apk/release" ]; then :; fi
  if ! grep -q "signingConfig signingConfigs.release" "$GRADLE_DIR/app/build.gradle"; then
    printf '\033[33m!\033[0m no keystore was found, so the release APK is unsigned.\n'
    printf '  Set CLIPFORGE_ANDROID_KEYSTORE / _KEYSTORE_PASSWORD / _KEY_ALIAS / _KEY_PASSWORD,\n'
    printf '  or copy apps/android/keystore.properties.example to keystore.properties.\n'
  fi
fi
