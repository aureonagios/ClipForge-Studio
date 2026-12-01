#!/usr/bin/env node
/**
 * Node API vs Rust probe — side by side on one machine, same database,
 * same routes, same payloads.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const NODE_API = 'http://127.0.0.1:4318';
const RUST_API = 'http://127.0.0.1:4319';

const c = {
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
};

function pct(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/** Sequential latency. */
async function seq(base, route, n) {
  const times = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await fetch(`${base}${route}`);
    await r.arrayBuffer();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { p50: pct(times, 0.5), p95: pct(times, 0.95), p99: pct(times, 0.99), max: times[n - 1] };
}

/** Throughput under concurrency: `conc` requests in flight, `rounds` rounds. */
async function load(base, route, conc, rounds) {
  const times = [];
  const t0 = performance.now();
  for (let r = 0; r < rounds; r++) {
    await Promise.all(
      Array.from({ length: conc }, async () => {
        const s = performance.now();
        const res = await fetch(`${base}${route}`);
        await res.arrayBuffer();
        times.push(performance.now() - s);
      }),
    );
  }
  const wall = performance.now() - t0;
  times.sort((a, b) => a - b);
  return {
    rps: (conc * rounds) / (wall / 1000),
    p50: pct(times, 0.5),
    p95: pct(times, 0.95),
    max: times[times.length - 1],
  };
}

function rss(pid) {
  try {
    return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf-8' }).trim()) / 1024;
  } catch {
    return null;
  }
}

async function waitFor(base, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function main() {
  console.log(c.bold('\nNode API (Express + node:sqlite)  vs  Rust probe (axum + rusqlite)\n'));

  const nodeUp = await waitFor(NODE_API);
  const rustUp = await waitFor(RUST_API);
  if (!nodeUp || !rustUp) {
    console.log(c.yellow(`! node up: ${nodeUp} · rust up: ${rustUp}`));
    process.exit(1);
  }

  // --- identical payloads -------------------------------------------------
  const nodeClips = await (await fetch(`${NODE_API}/api/clips`)).json();
  const rustClips = await (await fetch(`${RUST_API}/api/clips`)).json();
  const same =
    JSON.stringify(nodeClips.items?.map((c) => c.id)) ===
    JSON.stringify(rustClips.items?.map((c) => c.id));
  console.log(`  payload parity (same clip ids, same order): ${same ? c.green('identical') : c.yellow('DIFFERENT')}`);
  console.log(`  clip rows returned: node ${nodeClips.items?.length ?? 0} · rust ${rustClips.items?.length ?? 0}`);

  const nodeHealth = await (await fetch(`${NODE_API}/api/health`)).json();
  const rustHealth = await (await fetch(`${RUST_API}/api/health`)).json();
  console.log(`  node health: ${JSON.stringify(nodeHealth).slice(0, 90)}`);
  console.log(`  rust health: ${JSON.stringify(rustHealth).slice(0, 90)}`);
  console.log('');

  // --- sequential latency --------------------------------------------------
  console.log(c.bold('  sequential latency — 200 requests each'));
  console.log(`  ${'route'.padEnd(24)}${'server'.padEnd(8)}${'p50'.padStart(9)}${'p95'.padStart(9)}${'p99'.padStart(9)}${'max'.padStart(9)}`);
  const rows = [];
  for (const route of ['/api/health', '/api/clips', '/api/jobs']) {
    for (const [name, base] of [['node', NODE_API], ['rust', RUST_API]]) {
      const r = await seq(base, route, 200);
      rows.push({ route, name, ...r });
      console.log(
        `  ${route.padEnd(24)}${name.padEnd(8)}${r.p50.toFixed(2).padStart(9)}${r.p95.toFixed(2).padStart(9)}${r.p99.toFixed(2).padStart(9)}${r.max.toFixed(2).padStart(9)}   ms`,
      );
    }
  }
  console.log('');

  // --- concurrency ---------------------------------------------------------
  console.log(c.bold('  concurrency — 50 in flight × 20 rounds = 1000 requests'));
  console.log(`  ${'route'.padEnd(24)}${'server'.padEnd(8)}${'req/s'.padStart(10)}${'p50'.padStart(9)}${'p95'.padStart(9)}${'max'.padStart(9)}`);
  for (const route of ['/api/clips']) {
    for (const [name, base] of [['node', NODE_API], ['rust', RUST_API]]) {
      const r = await load(base, route, 50, 20);
      console.log(
        `  ${route.padEnd(24)}${name.padEnd(8)}${r.rps.toFixed(0).padStart(10)}${r.p50.toFixed(2).padStart(9)}${r.p95.toFixed(2).padStart(9)}${r.max.toFixed(2).padStart(9)}`,
      );
    }
  }
  console.log('');

  // --- footprint -----------------------------------------------------------
  console.log(c.bold('  footprint'));
  const nodePid = execFileSync('pgrep', ['-f', 'apps/api/src/index.ts'], { encoding: 'utf-8' }).trim().split('\n')[0];
  const rustPid = execFileSync('pgrep', ['-f', 'clipforge-probe'], { encoding: 'utf-8' }).trim().split('\n')[0];
  const nodeRss = rss(nodePid);
  const rustRss = rss(rustPid);
  const bin = '/workspace/rust-probe/target/release/clipforge-probe';
  const binSize = fs.existsSync(bin) ? fs.statSync(bin).size / 1024 / 1024 : null;

  console.log(`  node  resident memory : ${nodeRss?.toFixed(1)} MB   (pid ${nodePid})`);
  console.log(`  rust  resident memory : ${rustRss?.toFixed(1)} MB   (pid ${rustPid})`);
  if (binSize) console.log(`  rust  binary size     : ${binSize.toFixed(1)} MB`);
  const nodeDir = '/workspace/ClipForge-Studio/node_modules';
  if (fs.existsSync(nodeDir)) {
    let total = 0;
    let count = 0;
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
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
    walk(nodeDir);
    console.log(`  node  node_modules    : ${(total / 1024 / 1024 / 1024).toFixed(2)} GB across ${count} files`);
  }
  console.log('');
}

await main();
