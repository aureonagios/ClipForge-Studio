#!/usr/bin/env bash
# Build the optional high-fidelity DigiClip engine from the vendored source.
#
# DigiClip brings offline whisper.cpp transcription, YuNet face tracking and
# LLM-ranked clip picking. It is optional — ClipForge falls back to the
# built-in ffmpeg engine when the binary is missing.
set -euo pipefail
cd "$(dirname "$0")/.."

SRC="vendor/digiclip-cli"
if [ ! -d "$SRC" ]; then
  echo "No vendored source at $src. Run vendor/unpack.sh first." >&2
  exit 1
fi

command -v cargo >/dev/null 2>&1 || {
  echo "cargo not found. Install Rust: https://rustup.rs" >&2
  exit 1
}
command -v cmake >/dev/null 2>&1 || {
  echo "cmake not found — DigiClip compiles whisper.cpp, so cmake is required." >&2
  exit 1
}

echo "==> building digiclip (release)"
cargo build --release --manifest-path "$SRC/Cargo.toml"

mkdir -p vendor/digiclip-cli/bin
cp "$SRC/target/release/digiclip" vendor/digiclip-cli/bin/digiclip
chmod +x vendor/digiclip-cli/bin/digiclip

echo
echo "Built: vendor/digiclip-cli/bin/digiclip"
echo "The Studio will pick it up automatically (or set CLIPFORGE_DIGICLIP_BIN)."
