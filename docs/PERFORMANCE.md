# ClipForge Studio — performance

Everything below was measured on the build machine, not estimated. The
benchmark that produced the numbers is in the repository:

```bash
node scripts/benchmark.mjs            # defaults to the bundled sample
node scripts/benchmark.mjs /path/to/video.mp4
```

It times the real pipeline modules and the real `renderShort()`, so a change
in the code shows up here exactly as it would in a real job.

**Machine:** Debian 12, 2 vCPU (Xeon Platinum 8163), 3 GB RAM, no GPU,
Node 22.19, ffmpeg 5.1.9, source = 90 s / 1280×720 / 30 fps.

## Where a job spends its time

| Stage | Time | Share | Who does it |
|---|---|---|---|
| 9:16 render | 66,602 ms | 91.0 % | ffmpeg (`libx264`, separate C process) |
| Moment picking (scene scan + scoring) | 6,268 ms | 8.6 % | ffmpeg + a little JavaScript |
| Audio decode + profile | 244 ms | 0.3 % | ffmpeg |
| **Pure JavaScript CPU** | **21.8 ms** | **0.03 %** | **Node** |

The JavaScript that runs over the whole analysis is **21.8 ms** — 24.2 µs per
100 ms audio window. Rewriting that part of the backend in another language
would save roughly 20 ms out of a 72-second job.

**That single number is the whole "should we rewrite the backend in Rust"
question.** 91 % of the job is `libx264` encoding inside a separate ffmpeg
process. The language of the API cannot make it faster.

## The one change that did help: blur the backdrop at quarter resolution

The vertical render puts the source on a blurred, darkened backdrop so a
16:9 stream and a 9:16 phone recording both survive the crop. That backdrop
was a **Gaussian blur over the full 1080×1920 frame**, every frame.

A Gaussian blur costs pixels. Blurring a 1080×1920 frame is roughly sixteen
times as expensive as blurring a 270×480 frame — and since the backdrop is
blurred anyway, nobody can see the difference.

The fix: build the backdrop at a quarter of the target resolution, blur it
there, and scale it back up at the end. The crop geometry is unchanged — both
the old and the new chain take the same "cover" crop of the source, only at a
different resolution.

### Measured, same harness, same production renderer

| | Before | After | |
|---|---|---|---|
| 9:16 render | 81,653 ms | **66,602 ms** | **1.23× faster** |
| Whole job | 94,497 ms | **78,852 ms** | **1.20× faster, −16 % wall time** |
| Output size | 12,998 KB | 13,297 KB | +2.3 % |
| Visual difference | — | — | SSIM **0.9927**, PSNR **44.65 dB** |

SSIM above 0.99 and PSNR above 40 dB mean the frames are visually
indistinguishable.

### What was deliberately *not* changed

`-preset superfast` instead of `veryfast` renders 1.29× faster but produces a
**2.3× bigger file** (13 MB → 30 MB for a 30-second clip). For video that
gets uploaded to social platforms, that is a bad trade, so the preset stays
at `veryfast`.

## The scene scan, and the fast path that does not work

The scene scan decodes every frame to score the scene change, which is
inherent to how `select='gt(scene,…)'` works. Two obvious accelerations were
tested and both were rejected:

| Variant | Speed | Cuts found |
|---|---|---|
| Full decode (today) | 2,800 ms | 4 / 4, exact |
| `-lowres 1` / `-lowres 2` | 2,698 / 2,686 ms | 4 / 4 — but only 1.04× faster |
| `-skip_frame nokey` | **361 ms (7.75×)** | **4 / 4 at a 1–2 s GOP, but cuts are missed at a 4 s GOP** |

`-skip_frame nokey` skips decoding every non-key frame. The cuts are still
found when the keyframe interval is short, but with a 4-second GOP the real
cuts at 6 s and 12 s were **missed entirely** and one timestamp came back
2 s off. A cut that is silently dropped is far worse than a slow scan, so the
fast path is not enabled.

There is a safe version — run the keyframe pass as a coarse pre-pass and
confirm each candidate with a short full-resolution decode — but on a
90-second video it only halves a stage that is 8.6 % of the job. Not worth
the complexity yet.

## Where a rewrite *would* pay off — and where it would not

| | Today | In Rust | Verdict |
|---|---|---|---|
| API latency (p50) | 3.7 ms | ~0.5 ms | Invisible — one 60 fps frame is 16 ms |
| JavaScript CPU | 21.8 ms | ~2 ms | 0.03 % of the job |
| Render | 66.6 s | 66.6 s | `libx264` — the language cannot change it |
| Services to run | 6 (API, n8n, Postiz, Temporal, Postgres, Redis) | 1 | **The real win** |
| Windows installer | ~150 MB (Electron) | ~8 MB (Tauri) | **The real win** |
| API memory | 114 MB | ~15 MB | True, but not a problem today |

Two things would genuinely improve, and neither of them is "make the pipeline
Rust":

1. **One service instead of six.** A single binary that does the API, the
   queue, the publish scheduler and the workflow steps, with SQLite instead
   of Postgres + Redis + Temporal.
2. **One decode pass.** The video is decoded twice today — once for the scene
   scan, once for the render. Decoding in-process with libavcodec would let
   the same frames serve both.

Both are architectural, not language problems. They can be had with or
without Rust.

## Reproducing the A/B

```bash
# the new path
node scripts/benchmark.mjs

# the old path: put the backdrop back to full resolution
#   apps/api/src/pipeline/render.ts → backWidth = width, backHeight = height, sigma = 26
node scripts/benchmark.mjs
```
