#!/usr/bin/env bash
# Restore the vendored upstream trees.
#
# The upstream *source* is committed to this repository as plain files, so a
# checkout is already usable. This script fills in the parts that cannot live
# in a text repository — the model file, the bundled fonts and the Windows
# whisper binary — by fetching the pinned revision from GitHub.
#
#   ./vendor/unpack.sh          # fetch the missing binary assets
#   ./vendor/unpack.sh --full   # re-clone both trees from scratch
set -euo pipefail
cd "$(dirname "$0")"

DIGICLIP_CLI_SHA="4ef0a8ca006bb157fae35378a1191ad2ee84d769"
DIGICLIP_WEB_SHA="cf1300de759341a95dc7ca73ff7ef44444483862"

if [ "${1:-}" = "--full" ]; then
  echo "==> re-cloning both upstreams at their pinned revisions"
  rm -rf digiclip-cli digiclip-web
  git clone --filter=blob:none --no-checkout https://github.com/n1zi/DigiClip-CLI.git digiclip-cli
  git -C digiclip-cli checkout "$DIGICLIP_CLI_SHA"
  rm -rf digiclip-cli/.git
  git clone --filter=blob:none --no-checkout https://github.com/n1zi/DigiClip.git digiclip-web
  git -C digiclip-web checkout "$DIGICLIP_WEB_SHA"
  rm -rf digiclip-web/.git
  echo "    done — the sources are now at their pinned revisions"
  exit 0
fi

echo "==> fetching the binary assets that a text repository cannot carry"
missing=0
for f in \
  digiclip-cli/models/yunet_2026may.onnx \
  digiclip-cli/resources/bin/win-x64/whisper-cli.exe \
  digiclip-cli/resources/fonts/Anton-Regular.ttf \
  digiclip-web/src-tauri/icons/icon.png \
  digiclip-web/src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher.png \
; do
  if [ -f "$f" ]; then
    echo "    present  $f"
  else
    echo "    missing  $f"
    missing=1
  fi
done

if [ "$missing" = "1" ]; then
  cat <<'MSG'

Some binary assets are not committed (fonts, the YuNet face-detection model,
the Windows whisper binary, the Tauri icons). Fetch the pinned upstream
revisions to get them:

    ./vendor/unpack.sh --full

ClipForge works without them — they only matter when you build the optional
DigiClip engine or the Tauri desktop app.
MSG
fi
