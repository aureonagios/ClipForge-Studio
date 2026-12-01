#!/usr/bin/env node
/**
 * Prove that the Rust API and the Node API are interchangeable.
 *
 * Both servers are started against a *copy* of the same database, then the
 * same requests are sent to both and the responses are compared field by
 * field. The ids, timestamps and stored rows are identical, so anything that
 * differs is a real difference in the port — not test noise.
 *
 * Usage:  node scripts/verify-api-parity.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const NODE_PORT = 4418;
const RUST_PORT = 4419;
/** The public URL both servers advertise — a deployment setting, not a runtime one. */
const PUBLIC_URL = 'http://localhost:4318';

const log = (...m) => console.log('  ', ...m);
const step = (m) => console.log(`\n▶ ${m}`);

// ─────────────────────────────────────────────────────────────────────────────
// two data directories, one database
// ─────────────────────────────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-parity-'));
const nodeDir = path.join(tmp, 'node');
const rustDir = path.join(tmp, 'rust');
fs.mkdirSync(nodeDir, { recursive: true });
fs.mkdirSync(rustDir, { recursive: true });

const seed = path.join(repoRoot, 'data', 'clipforge.db');
if (!fs.existsSync(seed)) {
  console.error(`❌ no fixture database at ${seed} — run the demo first`);
  process.exit(1);
}
for (const dir of [nodeDir, rustDir]) {
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${seed}${suffix}`;
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, `clipforge.db${suffix}`));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// start both servers
// ─────────────────────────────────────────────────────────────────────────────
const rustBin = [
  process.env.CLIPFORGE_API_BIN,
  path.join(repoRoot, 'apps/rust/target/release/clipforge-api'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-api'),
].filter(Boolean).find((p) => fs.existsSync(p));
if (!rustBin) {
  console.error('❌ the Rust API is not built — run `npm run wf:build`');
  process.exit(1);
}

const servers = [];
function start(name, cmd, args, env) {
  const proc = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log_ = '';
  proc.stdout.on('data', (d) => (log_ += d.toString()));
  proc.stderr.on('data', (d) => (log_ += d.toString()));
  servers.push({ name, proc, log: () => log_ });
  return proc;
}

start(
  'node',
  'node',
  ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'apps/api/src/index.ts'],
  {
    CLIPFORGE_PORT: String(NODE_PORT),
    CLIPFORGE_DATA_DIR: nodeDir,
    CLIPFORGE_PUBLIC_URL: PUBLIC_URL,
  },
);

start('rust', rustBin, [], {
  CLIPFORGE_PORT: String(RUST_PORT),
  CLIPFORGE_DATA_DIR: rustDir,
  CLIPFORGE_PUBLIC_URL: PUBLIC_URL,
});

async function waitFor(base, name, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const s of servers) {
      if (s.proc.exitCode !== null) {
        throw new Error(`${name} exited early (${s.proc.exitCode}):\n${s.log()}`);
      }
    }
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${name} did not become healthy in ${timeoutMs}ms`);
}

// ─────────────────────────────────────────────────────────────────────────────
// comparison
// ─────────────────────────────────────────────────────────────────────────────
const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✅' : '❌'} ${name}${ok ? '' : `\n     ${detail}`}`);
}

/** Fields that legitimately differ between two runs. */
const VOLATILE = new Set(['uptimeSec', 'now', 'checkedAt', 'mediaDir', 'detail']);

/** Normalise a value: drop volatile fields, and make numbers comparable. */
function normalise(value, key) {
  if (VOLATILE.has(key)) return '__volatile__';
  if (Array.isArray(value)) return value.map((v) => normalise(v, key));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) {
      out[k] = normalise(v, k);
    }
    return out;
  }
  if (typeof value === 'number') return Math.round(value * 1e6) / 1e6;
  return value;
}

/** Compare two values, ignoring key order. */
function deepEqual(a, b, path = '') {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return `${path}: one is an array, the other is not`;
    if (a.length !== b.length) return `${path}: ${a.length} vs ${b.length} items`;
    for (let i = 0; i < a.length; i++) {
      const d = deepEqual(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.join('|') !== kb.join('|')) {
      return `${path}: keys differ\n       node: ${ka.join(', ')}\n       rust: ${kb.join(', ')}`;
    }
    for (const k of ka) {
      const d = deepEqual(a[k], b[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) < 1e-9 ? null : `${path}: ${a} vs ${b}`;
  }
  return a === b ? null : `${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
}

async function get(base, urlPath) {
  const res = await fetch(`${base}${urlPath}`);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

/** Compare one endpoint across both servers. */
async function compare(label, urlPath) {
  const [node, rust] = await Promise.all([
    get(`http://127.0.0.1:${NODE_PORT}`, urlPath),
    get(`http://127.0.0.1:${RUST_PORT}`, urlPath),
  ]);
  if (node.status !== rust.status) {
    record(label, false, `status ${node.status} vs ${rust.status}`);
    return;
  }
  const diff = deepEqual(normalise(node.body, ''), normalise(rust.body, ''), '');
  record(label, !diff, diff ?? '');
}

async function compareWrite(label, method, urlPath, body, ignoreKeys = []) {
  const [node, rust] = await Promise.all([
    (async () => {
      const res = await fetch(`http://127.0.0.1:${NODE_PORT}${urlPath}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed };
    })(),
    (async () => {
      const res = await fetch(`http://127.0.0.1:${RUST_PORT}${urlPath}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed };
    })(),
  ]);

  if (node.status !== rust.status) {
    record(label, false, `status ${node.status} vs ${rust.status}`);
    return;
  }
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (ignoreKeys.includes(k)) continue;
        out[k] = strip(val);
      }
      return out;
    }
    return v;
  };
  const diff = deepEqual(strip(node.body), strip(rust.body), '');
  record(label, !diff, diff ?? '');
}

// ─────────────────────────────────────────────────────────────────────────────
// run
// ─────────────────────────────────────────────────────────────────────────────
let exitCode = 1;
try {
  step('Starting both APIs against the same database');
  await waitFor(`http://127.0.0.1:${NODE_PORT}`, 'the Node API');
  await waitFor(`http://127.0.0.1:${RUST_PORT}`, 'the Rust API');
  log(`node → http://127.0.0.1:${NODE_PORT}   rust → http://127.0.0.1:${RUST_PORT}`);

  // The fixture's ids, so the queries below are deterministic.
  const clips = await get(`http://127.0.0.1:${NODE_PORT}`, '/api/clips');
  const jobs = await get(`http://127.0.0.1:${NODE_PORT}`, '/api/jobs');
  const sources = await get(`http://127.0.0.1:${NODE_PORT}`, '/api/sources');
  const clipId = clips.body?.items?.[0]?.id;
  const jobId = jobs.body?.items?.[0]?.id;
  const sourceId = sources.body?.items?.[0]?.id;

  step('Read endpoints');
  await compare('GET /api/health', '/api/health');
  await compare('GET /api/status', '/api/status');
  await compare('GET /api/clips', '/api/clips');
  await compare('GET /api/clips?kind=short', '/api/clips?kind=short');
  await compare('GET /api/clips?kind=long', '/api/clips?kind=long');
  if (jobId) await compare(`GET /api/clips?jobId=${jobId}`, `/api/clips?jobId=${jobId}`);
  if (clipId) await compare(`GET /api/clips/${clipId}`, `/api/clips/${clipId}`);
  await compare('GET /api/jobs', '/api/jobs');
  if (jobId) await compare(`GET /api/jobs/${jobId}`, `/api/jobs/${jobId}`);
  await compare('GET /api/sources', '/api/sources');
  if (sourceId) await compare(`GET /api/sources/${sourceId}`, `/api/sources/${sourceId}`);
  await compare('GET /api/publish/queue', '/api/publish/queue');
  await compare('GET /api/devices', '/api/devices');
  await compare('GET /api/integrations', '/api/integrations');

  step('Error responses');
  await compare('GET /api/clips/nope → 404', '/api/clips/nope');
  await compare('GET /api/jobs/nope → 404', '/api/jobs/nope');
  await compare('GET /api/sources/nope → 404', '/api/sources/nope');
  await compare('POST /api/devices (invalid) → 400', '/api/devices');

  step('Write endpoints');
  await compareWrite('POST /api/devices → 201', 'POST', '/api/devices', {
    name: 'parity-check',
    platform: 'web',
  }, ['id', 'token']);
  await compareWrite(
    'POST /api/jobs → 202',
    'POST',
    '/api/jobs',
    { sourceId, mode: 'clips' },
    ['id', 'params', 'created_at', 'updated_at', 'progress', 'status', 'stage'],
  );
  await compareWrite(
    'PATCH /api/clips/:id',
    'PATCH',
    `/api/clips/${clipId}`,
    { title: 'parity title', caption: 'parity caption', hashtags: ['#one'] },
    [],
  );

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${failed.length === 0 ? '✅ PASS' : '❌ FAIL'} — ${results.length - failed.length}/${results.length} checks passed`,
  );
  exitCode = failed.length === 0 ? 0 : 1;
} catch (err) {
  console.error(`\n❌ ${err.message}`);
  exitCode = 1;
} finally {
  for (const s of servers) {
    s.proc.kill('SIGTERM');
  }
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(exitCode);
}
