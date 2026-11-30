#!/usr/bin/env node
/**
 * ClipForge Studio — pipeline benchmark.
 *
 *   node scripts/benchmark.mjs [source.mp4]
 *
 * It answers the only question that matters about the backend: *where does
 * the time actually go?* Every number it prints comes from a command that
 * really ran — the API latency from real requests, the stage timings from
 * the real pipeline modules, and the render from the real `renderShort()`.
 *
 * It is deliberately not a synthetic benchmark: the render is measured
 * through the production code path, so a change in `render.ts` shows up here
 * exactly as it would in a real job.
 */
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.join(here, '..', 'apps', 'api');
const SOURCE = process.argv[2] ?? '/workspace/testmedia/sample_stream.mp4';

const API = process.env.CLIPFORGE_API_URL ?? 'http://localhost:4318';

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
};

function hr(t) {
  console.log(`\n${c.bold(t)}\n`);
}

async function latency(pathname, n = 40) {
  const times = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const res = await fetch(`${API}${pathname}`).catch(() => null);
    if (!res) return null;
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { p50: times[Math.floor(n * 0.5)], p95: times[Math.floor(n * 0.95)] };
}

async function main() {
  console.log(c.bold('\nClipForge Studio — pipeline benchmark'));
  console.log(c.dim(`source: ${SOURCE}`));
  console.log(c.dim(`node:   ${process.version}`));
  console.log(c.dim(`cpus:   ${os.cpus().length}`));

  if (!fs.existsSync(SOURCE)) {
    console.log(c.yellow(`\n! source not found: ${SOURCE}`));
    console.log(c.dim('  pass a path as the first argument, e.g. node scripts/benchmark.mjs /path/to/video.mp4'));
    return;
  }

  // ---------------------------------------------------------------- latency --
  hr('1 · API request latency (what the dashboard feels)');
  let anyLatency = false;
  for (const p of ['/api/health', '/api/sources', '/api/clips', '/api/jobs']) {
    const r = await latency(p);
    if (!r) {
      console.log(c.yellow(`  ${p.padEnd(16)} the API is not running on ${API} — skipped`));
      continue;
    }
    anyLatency = true;
    console.log(
      `  ${p.padEnd(16)} p50 ${r.p50.toFixed(1).padStart(6)} ms   p95 ${r.p95.toFixed(1).padStart(6)} ms`,
    );
  }
  if (!anyLatency) console.log(c.dim('  start the API with: npm run start'));

  // ------------------------------------------------------------------ stages --
  hr('2 · Where a render job spends its time');

  const { pickMoments } = await import(path.join(API_DIR, 'src/pipeline/moments.ts'));
  const { renderShort } = await import(path.join(API_DIR, 'src/pipeline/render.ts'));
  const { probe } = await import(path.join(API_DIR, 'src/pipeline/ffmpeg.ts'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-bench-'));
  const info = await probe(SOURCE);
  const clipSec = Math.min(30, Math.max(5, Math.round(info.durationSec)));

  // (a) audio decode + energy profile
  const t0 = performance.now();
  const { profileAudio } = await import(path.join(API_DIR, 'src/pipeline/moments.ts'));
  await profileAudio(SOURCE, tmp);
  const decodeMs = performance.now() - t0;

  // (b) moment picking (scene scan + scoring)
  const t1 = performance.now();
  const moments = await pickMoments(SOURCE, { count: 3, targetSec: 30 });
  const pickMs = performance.now() - t1;

  // (c) the real renderer, on the real filter chain
  const out = path.join(tmp, 'clip.mp4');
  const t2 = performance.now();
  await renderShort(SOURCE, out, {
    startSec: 0,
    endSec: clipSec,
    width: 1080,
    height: 1920,
    fit: 'blur',
    headline: 'THE MOMENT THAT CHANGED EVERYTHING',
    progressBar: true,
  });
  const renderMs = performance.now() - t2;
  const sizeKb = Math.round(fs.statSync(out).size / 1024);

  const total = decodeMs + pickMs + renderMs;
  const pct = (v) => `${((v / total) * 100).toFixed(1)}%`;

  console.log(`  clip length                ${clipSec} s  →  1080x1920`);
  console.log(`  audio decode + profile     ${decodeMs.toFixed(0).padStart(7)} ms   ${pct(decodeMs)}`);
  console.log(`  moment picking (ffmpeg+JS) ${pickMs.toFixed(0).padStart(7)} ms   ${pct(pickMs)}`);
  console.log(`  9:16 render (ffmpeg)       ${renderMs.toFixed(0).padStart(7)} ms   ${pct(renderMs)}   ${sizeKb} KB`);
  console.log(`  ── total                   ${total.toFixed(0).padStart(7)} ms`);
  console.log(`  moments found: ${moments.length}`);

  // The pure-JavaScript part, isolated: the RMS + voice-activity loop that
  // runs over the decoded audio. This is the only part a rewrite in another
  // language would touch, so it is worth knowing exactly how big it is.
  const raw = path.join(tmp, 'a.pcm');
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-i', SOURCE, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-acodec', 'pcm_s16le', raw],
    { stdio: 'ignore' },
  );
  const buf = fs.readFileSync(raw);
  const samplesPerWindow = 1600;
  const totalSamples = Math.floor(buf.length / 2);
  const t3 = performance.now();
  const energy = [];
  for (let i = 0; i + 1 < totalSamples; i += samplesPerWindow) {
    let sum = 0;
    const end = Math.min(i + samplesPerWindow, totalSamples);
    for (let j = i; j < end; j++) {
      const v = buf.readInt16LE(j * 2) / 32768;
      sum += v * v;
    }
    energy.push(Math.sqrt(sum / Math.max(1, end - i)));
  }
  const sorted = [...energy].sort((a, b) => a - b);
  const p = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
  const noiseFloor = p(0.2);
  const speechFloor = p(0.7);
  energy.map((e) => e > Math.max(noiseFloor * 2.2, 0.008) && e > speechFloor * 0.45);
  const jsMs = performance.now() - t3;

  console.log('');
  console.log(
    `  ${c.green('pure JavaScript CPU')}                ${jsMs.toFixed(1).padStart(7)} ms   ` +
      `${((jsMs / total) * 100).toFixed(2)}% of the job`,
  );
  console.log(
    c.dim(`  ${energy.length} windows · ${(jsMs / energy.length * 1000).toFixed(1)} µs per window`),
  );
  console.log(
    c.dim(`  everything else is ffmpeg — a separate C process the language of this API cannot speed up`),
  );

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('');
}

await main();
