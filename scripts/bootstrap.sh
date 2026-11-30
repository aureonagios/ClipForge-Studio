#!/usr/bin/env bash
# One-shot setup for a fresh checkout.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> installing npm dependencies"
npm install --no-audit --no-fund

echo "==> checking the system tools ClipForge needs"
need() { command -v "$1" >/dev/null 2>&1 || { echo "  MISSING: $1 — $2"; MISSING=1; }; }
MISSING=0
need ffmpeg  "install with: apt install ffmpeg | brew install ffmpeg | choco install ffmpeg"
need ffprobe "comes with ffmpeg"
need yt-dlp "pip install yt-dlp   (needed for YouTube / Twitch links)"

if [ "$MISSING" = "1" ]; then
  echo
  echo "Some tools are missing. ClipForge still runs without yt-dlp (upload a file instead"
  echo "of a URL), but URL ingest for YouTube/Twitch will fail."
fi

echo
echo "==> building the dashboard"
npm -w @clipforge/dashboard run build

echo
echo "Done. Start the studio with:"
echo "    npm run dev      # API on :4318, dashboard on :5173"
echo "    npm run start    # API on :4318, dashboard served from the same origin"
