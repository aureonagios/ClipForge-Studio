#!/usr/bin/env node
/**
 * The publishing scheduler — end to end.
 *
 * A post scheduled for the future has to go out on its own, without anybody
 * pressing a button. This harness starts the Rust API with a fast scheduler
 * tick, asks it to publish a clip three seconds from now, and checks that:
 *
 *   • it is NOT delivered early
 *   • it IS delivered when the time comes
 *   • the queue row ends up 'published', with the remote id
 *   • the clip is flagged as published
 *   • the Postiz adapter received the real provider and the schedule
 *
 * Usage:  node scripts/verify-scheduler.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const API_PORT = 4638;
const POSTIZ_PORT = 4639;
const PUBLIC_URL = 'http://localhost:4318';
/** How far in the future the post is scheduled. */
const DELAY_MS = 3000;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log('  ' + (ok ? '✅' : '❌') + ' ' + name + (ok ? '' : '\n     ' + detail));
}
const step = (m) => console.log('\n▶ ' + m);
const log = (...m) => console.log('  ', ...m);

// ── the mock Postiz ─────────────────────────────────────────────────────────
const postizCalls = [];

function startMock(port) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch {}
        postizCalls.push({ method: req.method, url: req.url, body: parsed, raw: body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // /api/integrations/ lists the connected channels.
        res.end(JSON.stringify(req.url.includes('/api/integrations') ? [] : { id: 'mock-post-1' }));
      });
    });
    srv.on('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

// ── the binary ──────────────────────────────────────────────────────────────
const apiBin = [
  process.env.CLIPFORGE_API_BIN,
  path.join(repoRoot, 'apps/rust/target/release/clipforge-api'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-api'),
].filter(Boolean).find((p) => fs.existsSync(p));
if (!apiBin) {
  console.error('❌ build first: npm run api:build');
  process.exit(1);
}

// ── one data directory, copied from the fixture ─────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-scheduler-'));
const apiDir = path.join(tmp, 'api');
fs.mkdirSync(apiDir, { recursive: true });

const seed = path.join(repoRoot, 'data', 'clipforge.db');
if (!fs.existsSync(seed)) {
  console.error('❌ no fixture database at ' + seed);
  process.exit(1);
}
for (const suffix of ['', '-wal', '-shm']) {
  const from = seed + suffix;
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(apiDir, 'clipforge.db' + suffix));
}

const procs = [];
// The processes this test starts must not outlive it: the next run would find
// them holding the port, and the stale one would answer in their place.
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

async function waitFor(port, name, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const p of procs) {
      if (p.proc.exitCode !== null) {
        throw new Error(p.name + ' exited early (' + p.proc.exitCode + ')\n' + p.log());
      }
    }
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/api/health');
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(name + ' did not become healthy in ' + timeoutMs + 'ms');
}

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out waiting for ' + label);
}

const apiBase = 'http://127.0.0.1:' + API_PORT;

async function main() {
  console.log('\nThe publishing scheduler — a post goes out on its own\n');

  const postizSrv = await startMock(POSTIZ_PORT);

  step('Starting the Rust API with a fast scheduler tick');
  start('api', apiBin, [], {
    CLIPFORGE_PORT: String(API_PORT),
    CLIPFORGE_DATA_DIR: apiDir,
    CLIPFORGE_PUBLIC_URL: PUBLIC_URL,
    CLIPFORGE_SCHEDULER_INTERVAL_MS: '400',
    CLIPFORGE_SCHEDULER_MAX_ATTEMPTS: '3',
    POSTIZ_URL: 'http://127.0.0.1:' + POSTIZ_PORT,
    POSTIZ_AGENT_API_KEY: 'test-agent-key',
  });
  await waitFor(API_PORT, 'the API', 30000);
  log('api → ' + apiBase + ' · scheduler every 400 ms');

  const clips = await (await fetch(apiBase + '/api/clips')).json();
  const clip = (clips.items || [])[0];
  if (!clip) throw new Error('the fixture has no clips');
  log('clip ' + clip.id + ' — ' + clip.title);

  step('Scheduling a post for ' + DELAY_MS / 1000 + ' seconds from now');
  const publishAt = new Date(Date.now() + DELAY_MS).toISOString();
  const enqueue = await fetch(apiBase + '/api/publish/queue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clipId: clip.id,
      provider: 'instagram',
      integrationId: 'int_instagram_1',
      account: '@clipforge',
      publishAt,
    }),
  });
  record('POST /api/publish/queue → 202', enqueue.status === 202, 'status ' + enqueue.status);

  const row = await enqueue.json();
  record('the queue row is waiting', row.status === 'queued', JSON.stringify(row));
  record('the schedule was stored', row.scheduled_at === publishAt, JSON.stringify(row.scheduled_at));

  step('It must not go out early');
  await new Promise((r) => setTimeout(r, DELAY_MS - 1500));
  record(
    'nothing was published before the schedule',
    postizCalls.length === 0,
    'postiz calls: ' + postizCalls.length,
  );

  step('Waiting for the scheduler to pick it up');
  await waitUntil(() => postizCalls.length > 0, 30000, 'the scheduler to deliver');
  // The first call is the reachability check; the publish is the agent post.
  const call = postizCalls.find((c) => c.url === '/api/public/agent');
  record('the Postiz adapter was called', Boolean(call), JSON.stringify(postizCalls.map((c) => c.url)));

  const text = (call && call.body && call.body.text) || '';
  record('the text names the provider', text.includes('Create a instagram post.'), JSON.stringify(text));
  record('the text carries the schedule', text.includes('Schedule for: ' + publishAt), JSON.stringify(text));
  record('the text carries the clip title', text.includes(clip.title), JSON.stringify(text));

  step('The queue and the clip');
  const queue = await (await fetch(apiBase + '/api/publish/queue')).json();
  const published = (queue.items || []).find((q) => q.clip_id === clip.id && q.status === 'published');
  record('the queue row is published', Boolean(published), JSON.stringify(queue.items));
  record('the remote id came back', Boolean(published && published.remote_id), JSON.stringify(published));
  record(
    'the publish time was stamped',
    Boolean(published && published.published_at),
    JSON.stringify(published),
  );

  const after = await (await fetch(apiBase + '/api/clips?jobId=' + clip.job_id)).json();
  const flagged = (after.items || []).find((c) => c.id === clip.id);
  record('the clip is flagged as published', flagged && flagged.published === 1, JSON.stringify(flagged));

  const failed = results.filter((r) => !r.ok);
  console.log(
    '\n' + (failed.length === 0 ? '✅ PASS' : '❌ FAIL') +
      ' — ' + (results.length - failed.length) + '/' + results.length + ' checks passed',
  );
  return failed.length === 0 ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error('\n❌ ' + err.message);
  for (const p of procs) {
    if (p.log().trim()) {
      console.error('\n--- ' + p.name + ' log ---\n' + p.log().trim().split('\n').slice(-25).join('\n'));
    }
  }
} finally {
  for (const p of procs) p.proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
