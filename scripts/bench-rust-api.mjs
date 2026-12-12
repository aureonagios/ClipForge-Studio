#!/usr/bin/env node
/**
 * Node API vs the Rust API — the real binaries, not the measurement probe.
 *
 * Both servers are started against a copy of the same SQLite database, the
 * same routes are hit on both, and the responses are compared. Then the
 * footprint of each runtime is measured.
 *
 * Usage:  node scripts/bench-rust-api.mjs
 *         CLIPFORGE_API_BIN=/path/to/clipforge-api node scripts/bench-rust-api.mjs
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const NODE_PORT = 4518;
const RUST_PORT = 4519;

const c = {
  bold: (s) => '\x1b[1m' + s + '\x1b[0m',
  dim: (s) => '\x1b[2m' + s + '\x1b[0m',
  cyan: (s) => '\x1b[36m' + s + '\x1b[0m',
  green: (s) => '\x1b[32m' + s + '\x1b[0m',
  yellow: (s) => '\x1b[33m' + s + '\x1b[0m',
};

function pct(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

async function seq(base, route, n) {
  const times = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await fetch(base + route);
    await r.arrayBuffer();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { p50: pct(times, 0.5), p95: pct(times, 0.95), max: times[times.length - 1] };
}

async function load(base, route, conc, rounds) {
  const times = [];
  const t0 = performance.now();
  for (let r = 0; r < rounds; r++) {
    await Promise.all(
      Array.from({ length: conc }, async () => {
        const s = performance.now();
        const res = await fetch(base + route);
        await res.arrayBuffer();
        times.push(performance.now() - s);
      }),
    );
  }
  const wall = performance.now() - t0;
  times.sort((a, b) => a - b);
  return { rps: (conc * rounds) / (wall / 1000), p50: pct(times, 0.5), p95: pct(times, 0.95) };
}

function rssKb(pid) {
  try {
    return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf-8' }).trim());
  } catch {
    return null;
  }
}

function dirSize(dir) {
  let total = 0;
  let count = 0;
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        try {
          total += fs.statSync(p).size;
          count++;
        } catch {}
      }
    }
  };
  walk(dir);
  return { total, count };
}

const rustBin = [
  process.env.CLIPFORGE_API_BIN,
  path.join(repoRoot, 'apps/rust/target/release/clipforge-api'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-api'),
].filter(Boolean).find((p) => fs.existsSync(p));
if (!rustBin) {
  console.error('The Rust API is not built — run: npm run api:build');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-bench-'));
const nodeDir = path.join(tmp, 'node');
const rustDir = path.join(tmp, 'rust');
fs.mkdirSync(nodeDir, { recursive: true });
fs.mkdirSync(rustDir, { recursive: true });

const seed = path.join(repoRoot, 'data', 'clipforge.db');
if (fs.existsSync(seed)) {
  for (const dir of [nodeDir, rustDir]) {
    for (const suffix of ['', '-wal', '-shm']) {
      const from = seed + suffix;
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, 'clipforge.db' + suffix));
    }
  }
}

const publicUrl = 'http://localhost:4318';
const NODE_CMD = process.execPath;
const NODE_ARGS = ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'apps/api/src/index.ts'];

function spawnServer(cmd, args, env) {
  const proc = spawn(cmd, args, {
    cwd: repoRoot,
    env: Object.assign({}, process.env, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (d) => (out += d.toString()));
  proc.stderr.on('data', (d) => (out += d.toString()));
  return { proc, log: () => out };
}

async function waitHealthy(port, proc, timeoutMs) {
  const t0 = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error('server exited early: ' + proc.exitCode + '\n' + proc.log());
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/api/health');
      if (res.ok) return performance.now() - t0;
    } catch {}
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('server did not become healthy in ' + timeoutMs + 'ms');
}

/** Cold start: spawn → first healthy HTTP response. */
async function coldStart(label, cmd, args, env, port, runs) {
  const samples = [];
  let rss = null;
  for (let i = 0; i < runs; i++) {
    const s = spawnServer(cmd, args, env);
    const ms = await waitHealthy(port, s.proc, 30000);
    samples.push(ms);
    await new Promise((r) => setTimeout(r, 1200));
    rss = rssKb(s.proc.pid);
    s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
  }
  samples.sort((a, b) => a - b);
  return { label, median: samples[Math.floor(samples.length / 2)], samples, rss };
}

const live = [];

async function main() {
  console.log(c.bold('\nNode API (Express + node:sqlite)  vs  Rust API (axum + rusqlite)\n'));
  console.log('  rust binary: ' + rustBin);
  console.log('  ' + c.dim('the node number is TypeScript-strip mode (--experimental-strip-types), not a compiled build'));
  console.log('');

  console.log(c.bold('  cold start — spawn to first healthy response, median of 3'));
  const nodeCold = await coldStart('node', NODE_CMD, NODE_ARGS, {
    CLIPFORGE_PORT: String(NODE_PORT),
    CLIPFORGE_DATA_DIR: nodeDir,
    CLIPFORGE_PUBLIC_URL: publicUrl,
  }, NODE_PORT, 3);
  const rustCold = await coldStart('rust', rustBin, [], {
    CLIPFORGE_PORT: String(RUST_PORT),
    CLIPFORGE_DATA_DIR: rustDir,
    CLIPFORGE_PUBLIC_URL: publicUrl,
  }, RUST_PORT, 3);
  console.log('  node  ' + nodeCold.median.toFixed(0).padStart(6) + ' ms   ' + c.dim('samples: ' + nodeCold.samples.map((s) => s.toFixed(0)).join(', ')));
  console.log('  rust  ' + rustCold.median.toFixed(0).padStart(6) + ' ms   ' + c.dim('samples: ' + rustCold.samples.map((s) => s.toFixed(0)).join(', ')));
  console.log('  ' + c.cyan((nodeCold.median / rustCold.median).toFixed(1) + 'x faster to start'));
  console.log('');

  console.log(c.bold('  idle memory (RSS)'));
  console.log('  node  ' + (nodeCold.rss / 1024).toFixed(1) + ' MB');
  console.log('  rust  ' + (rustCold.rss / 1024).toFixed(1) + ' MB');
  console.log('  ' + c.cyan((nodeCold.rss / rustCold.rss).toFixed(1) + 'x less memory'));
  console.log('');

  // Both live for the latency comparison.
  const nodeSrv = spawnServer(NODE_CMD, NODE_ARGS, {
    CLIPFORGE_PORT: String(NODE_PORT),
    CLIPFORGE_DATA_DIR: nodeDir,
    CLIPFORGE_PUBLIC_URL: publicUrl,
  });
  live.push(nodeSrv);
  const rustSrv = spawnServer(rustBin, [], {
    CLIPFORGE_PORT: String(RUST_PORT),
    CLIPFORGE_DATA_DIR: rustDir,
    CLIPFORGE_PUBLIC_URL: publicUrl,
  });
  live.push(rustSrv);
  await waitHealthy(NODE_PORT, nodeSrv.proc, 30000);
  await waitHealthy(RUST_PORT, rustSrv.proc, 30000);

  const nodeBase = 'http://127.0.0.1:' + NODE_PORT;
  const rustBase = 'http://127.0.0.1:' + RUST_PORT;

  const nodeClips = await (await fetch(nodeBase + '/api/clips')).json();
  const rustClips = await (await fetch(rustBase + '/api/clips')).json();
  const sameIds =
    JSON.stringify((nodeClips.items || []).map((x) => x.id)) ===
    JSON.stringify((rustClips.items || []).map((x) => x.id));
  console.log('  payload parity (same clip ids, same order): ' + (sameIds ? c.green('identical') : c.yellow('DIFFERENT')));
  console.log('');

  console.log(c.bold('  sequential latency — 200 requests each'));
  console.log('  ' + 'route'.padEnd(22) + 'server'.padEnd(8) + 'p50'.padStart(9) + 'p95'.padStart(9) + 'max'.padStart(9));
  for (const route of ['/api/health', '/api/clips', '/api/jobs', '/api/sources']) {
    for (const pair of [['node', nodeBase], ['rust', rustBase]]) {
      const r = await seq(pair[1], route, 200);
      console.log(
        '  ' + route.padEnd(22) + pair[0].padEnd(8) +
        r.p50.toFixed(2).padStart(9) + r.p95.toFixed(2).padStart(9) + r.max.toFixed(2).padStart(9),
      );
    }
  }
  console.log('');

  console.log(c.bold('  concurrency — 50 in flight x 20 rounds = 1000 requests'));
  console.log('  ' + 'server'.padEnd(8) + 'req/s'.padStart(10) + 'p50'.padStart(9) + 'p95'.padStart(9));
  for (const pair of [['node', nodeBase], ['rust', rustBase]]) {
    const r = await load(pair[1], '/api/clips', 50, 20);
    console.log('  ' + pair[0].padEnd(8) + r.rps.toFixed(0).padStart(10) + r.p50.toFixed(2).padStart(9) + r.p95.toFixed(2).padStart(9));
  }
  console.log('');

  console.log(c.bold('  footprint'));
  const rustBytes = fs.statSync(rustBin).size;
  console.log('  rust  binary          : ' + (rustBytes / 1024 / 1024).toFixed(2) + ' MB   (1 file)');
  const nm = dirSize(path.join(repoRoot, 'node_modules'));
  console.log('  node  node_modules    : ' + (nm.total / 1024 / 1024).toFixed(1) + ' MB   (' + nm.count + ' files)');
  console.log('');
  console.log(c.dim('  ffmpeg stays a subprocess in both runtimes — the render speed is identical.'));
  console.log('');
}

let code = 1;
try {
  await main();
  code = 0;
} catch (err) {
  console.error('\n' + err.message);
} finally {
  for (const s of live) s.proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
