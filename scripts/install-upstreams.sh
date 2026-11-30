#!/usr/bin/env bash
# Re-fetch the vendored upstream projects at the pinned revisions.
#
# The vendored sources are committed to this repository as tarballs so the
# build is reproducible without network access. Run this only when you want
# to move to a newer upstream revision.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p vendor/_src

fetch() {
  local name="$1" url="$2" sha="$3"
  echo "==> $name @ $sha"
  rm -rf "vendor/_src/$name"
  git clone --filter=blob:none --no-checkout "$url" "vendor/_src/$name"
  git -C "vendor/_src/$name" checkout "$sha"
  tar --exclude=.git -czf "vendor/$name.tar.gz" -C "vendor/_src" "$name"
  sha256sum "vendor/$name.tar.gz" | awk '{print $1}' > "vendor/$name.tar.gz.sha256"
  echo "    vendor/$name.tar.gz  ($(du -h "vendor/$name.tar.gz" | cut -f1))"
}

fetch digiclip-cli https://github.com/n1zi/DigiClip-CLI.git 4ef0a8ca006bb157fae35378a1191ad2ee84d769
fetch digiclip-web https://github.com/n1zi/DigiClip.git       cf1300de759341a95dc7ca73ff7ef44444483862

echo
echo "Done. Run 'vendor/unpack.sh' to unpack them into vendor/digiclip-cli and vendor/digiclip-web."
