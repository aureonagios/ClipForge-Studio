#!/usr/bin/env node
/**
 * Who can see whose clips - proved with a real render.
 *
 * The API hides other people's rows. A clip used to slip through that
 * filter: the pipeline wrote the clip row but never stamped it with an
 * owner, and an unstamped row is shared - so every person in the studio saw
 * every clip. This harness runs a real job as one person and checks that
 * the other person cannot see the result, that the owner's key still can,
 * and that a row nobody owns is still shared.
 *
 * Usage:  node scripts/verify-ownership.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const API_PORT = 4541;
const KEY = 'verify-ownership-key';

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log('  ' + (ok ? '\u2705' : '\u274c') + ' ' + name + (ok ? '' : '\n     ' + detail));
}
const step = (m) => console.log('\n\u25b6 ' + m);

/// The newest source file in the crate.
function newestSource() {
  let newest = 0;
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.rs')) {
        newest = Math.max(newest, fs.statSync(full).mtimeMs);
      }
    }
  };
  walk(path.join(repoRoot, 'apps/rust/src'));
  return newest;
}

/// The binary to test - release when it is not older than the source.
function pickBinary(name) {
  const release = path.join(repoRoot, 'apps/rust/target/release', name);
  const debug = path.join(repoRoot, 'apps/rust/target/debug', name);
  const newest = newestSource();
  const releaseTime = fs.existsSync(release) ? fs.statSync(release).mtimeMs : 0;
  const debugTime = fs.existsSync(debug) ? fs.statSync(debug).mtimeMs : 0;
  if (releaseTime >= newest && releaseTime >= debugTime) return release;
  if (debugTime >= newest) return debug;
  if (releaseTime || debugTime) return releaseTime >= debugTime ? release : debug;
  return null;
}

const apiBin = process.env.CLIPFORGE_API_BIN || pickBinary('clipforge-api');
if (!apiBin) {
  console.error('\u274c build first: npm run api:build');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-ownership-'));
const dataDir = path.join(tmp, 'api');
fs.mkdirSync(dataDir, { recursive: true });

const procs = [];
// The processes this test starts must not outlive it: the next run would
// find them holding the port, and the stale one would answer in their place.
process.on('exit', () => {
  for (const p of procs) {
    try { p.proc.kill('SIGKILL'); } catch { /* gone */ }
  }
});

function start(name, cmd, args, env) {
  const proc = spawn(cmd, args, {
    cwd: repoRoot,
    env: Object.assign({}, process.env, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (d) => (out += d.toString()));
  proc.stderr.on('data', (d) => (out += d.toString()));
  procs.push({ name, proc, log: () => out });
  return proc;
}

async function waitFor(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const p of procs) {
      if (p.proc.exitCode !== null) throw new Error(p.name + ' died:\n' + p.log());
    }
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/api/health', { signal: AbortSignal.timeout(1200) });
      if (res.status) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('the API did not start');
}

/// A tiny cookie jar - one jar per person.
function jar() {
  const j = { cookie: '' };
  j.absorb = (res) => {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    for (const c of raw) {
      if (!c) continue;
      const pair = c.split(';')[0];
      if (pair.startsWith('clipforge_session=') || pair.startsWith('clipforge_key=')) j.cookie = pair;
    }
  };
  return j;
}

async function call(pathname, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (opts.cookie) headers['Cookie'] = opts.cookie;
  if (opts.key) headers['X-Clipforge-Key'] = opts.key;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('http://127.0.0.1:' + API_PORT + pathname, {
    method: opts.method || 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs || 15000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, headers: res.headers };
}

/// A short video with real scene changes, so the picker has something to
/// find. The bundled sample is used when it is there; otherwise one is cut
/// here, so the test never depends on a file outside the repository.
function makeSample() {
  const bundled = path.join(repoRoot, '..', 'testmedia', 'sample_stream.mp4');
  if (fs.existsSync(bundled)) return bundled;
  const out = path.join(tmp, 'sample.mp4');
  const made = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-f', 'lavfi', '-i', 'smptebars=size=1280x720:rate=30:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=660:duration=3',
    '-filter_complex', '[0:v][1:a][2:v][3:a]concat=n=2:v=1:a=1[v][a]',
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out,
  ], { encoding: 'utf8' });
  if (made.status !== 0) {
    console.error('\u274c ffmpeg could not cut a sample: ' + made.stderr);
    process.exit(1);
  }
  return out;
}

const clipColumns =
  'id, job_id, source_id, kind, aspect, start_sec, end_sec, duration_sec, score, hook, title, caption, hashtags, engine, published, meta, created_at';

async function main() {
  start('api', apiBin, [], {
    CLIPFORGE_PORT: String(API_PORT),
    CLIPFORGE_HOST: '127.0.0.1',
    CLIPFORGE_DATA_DIR: dataDir,
    CLIPFORGE_API_KEY: KEY,
    CLIPFORGE_SCHEDULER_ENABLED: 'false',
    CLIPFORGE_SOCIAL_SYNC_ENABLED: 'false',
  });
  await waitFor(API_PORT);

  step('Two people in one studio');
  const alice = jar();
  let r = await call('/api/auth/register', { method: 'POST', body: { email: 'alice@example.com', password: 'correct-horse-battery', name: 'Alice' } });
  alice.absorb(r);
  record('the first account signs up', r.status === 201, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  const bob = jar();
  r = await call('/api/auth/register', { method: 'POST', body: { email: 'bob@example.com', password: 'correct-horse-battery', name: 'Bob' } });
  bob.absorb(r);
  record('the second account signs up', r.status === 201, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  step('One job, run by Alice');
  const sample = makeSample();
  const bytes = fs.readFileSync(sample);
  const upload = await fetch('http://127.0.0.1:' + API_PORT + '/api/sources/upload?name=' + path.basename(sample), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'Cookie': alice.cookie },
    body: bytes,
  });
  const source = await upload.json();
  record('Alice uploads the video', upload.ok && !!source.id, 'got ' + upload.status + ' ' + JSON.stringify(source).slice(0, 160));

  const created = await call('/api/jobs', { method: 'POST', cookie: alice.cookie, body: { sourceId: source.id, mode: 'clips', count: 1 } });
  record('Alice starts a job', created.status === 202, 'got ' + created.status + ' ' + created.text.slice(0, 160));
  const jobId = created.json && created.json.id;

  let job = null;
  const started = Date.now();
  while (Date.now() - started < 300000) {
    const res = await call('/api/jobs/' + jobId, { cookie: alice.cookie, timeoutMs: 20000 });
    job = res.json;
    if (job && (job.status === 'done' || job.status === 'failed')) break;
    await new Promise((x) => setTimeout(x, 500));
  }
  record('the job finishes', !!job && job.status === 'done', 'status ' + (job && job.status) + ' ' + (job && job.error));
  console.log('     (the job took ' + ((Date.now() - started) / 1000).toFixed(1) + 's)');

  step('Who can see the clip');
  const mineRes = await call('/api/clips', { cookie: alice.cookie });
  const mine = (mineRes.json && mineRes.json.items) || [];
  record('Alice sees her own clip', mine.length >= 1, 'she sees ' + mine.length);

  const theirsRes = await call('/api/clips', { cookie: bob.cookie });
  const theirs = (theirsRes.json && theirsRes.json.items) || [];
  record('Bob cannot see the clip Alice made', theirs.length === 0, 'he sees ' + theirs.length);

  const allRes = await call('/api/clips', { key: KEY });
  const all = (allRes.json && allRes.json.items) || [];
  record('the owner key still sees every clip', all.length >= mine.length, 'the key sees ' + all.length);

  step('A row nobody owns is still shared');
  const dbFile = path.join(dataDir, 'clipforge.db');
  const db = new DatabaseSync(dbFile);
  const ins = db.prepare('INSERT INTO clips (' + clipColumns + ') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  ins.run('shared_clip', null, null, 'short', '9:16', 0, 30, 30, 0.5, '', 'Shared clip', '', '[]', 'ffmpeg', 0, '{}', '2026-01-01T00:00:00Z');
  db.close();

  const a2 = ((await call('/api/clips', { cookie: alice.cookie })).json || {}).items || [];
  const b2 = ((await call('/api/clips', { cookie: bob.cookie })).json || {}).items || [];
  record('Alice sees the shared clip', a2.some((c) => c.id === 'shared_clip'), 'it is not in her list');
  record('Bob sees the shared clip', b2.some((c) => c.id === 'shared_clip'), 'it is not in his list');
}

main().then(() => {
  const failed = results.filter((x) => !x.ok);
  console.log('\n' + (failed.length === 0 ? '\u2705 PASS' : '\u274c FAIL') + ' - ' + (results.length - failed.length) + '/' + results.length + ' ownership probes passed');
  process.exit(failed.length === 0 ? 0 : 1);
}).catch((e) => {
  console.error('\u274c ' + e.message);
  process.exit(1);
});
