#!/usr/bin/env node
/**
 * The whole backend in Rust — end to end.
 *
 *   Rust API  →  Rust workflow engine  →  Postiz / Slack
 *
 * The API publishes a clip, the Rust engine receives the webhook, the shipped
 * workflow branches on clip.kind, and the Postiz adapter receives the real
 * provider name. That is the whole point of the port: the integrations keep
 * working, and the payload contract the shipped workflows rely on
 * (clip.kind, clip.target.provider) is proven, not assumed.
 *
 * Usage:  node scripts/verify-rust-integration.mjs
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

const API_PORT = 4618;
const WF_PORT = 4619;
const POSTIZ_PORT = 4620;
const SLACK_PORT = 4621;
const PUBLIC_URL = 'http://localhost:4318';

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log('  ' + (ok ? '✅' : '❌') + ' ' + name + (ok ? '' : '\n     ' + detail));
}
const step = (m) => console.log('\n▶ ' + m);
const log = (...m) => console.log('  ', ...m);

// ─────────────────────────────────────────────────────────────────────────────
// mock Postiz and mock Slack — the two HTTP services the workflow calls
// ─────────────────────────────────────────────────────────────────────────────
const postizCalls = [];
const slackCalls = [];

function startMock(port, calls) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch {}
        calls.push({ method: req.method, url: req.url, body: parsed, raw: body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: 'mock-' + calls.length }));
      });
    });
    srv.on('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// binaries
// ─────────────────────────────────────────────────────────────────────────────
const wfBin = [
  process.env.CLIPFORGE_WF_BIN,
  path.join(repoRoot, 'apps/rust/target/release/clipforge-wfapi'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-wfapi'),
].filter(Boolean).find((p) => fs.existsSync(p));
const apiBin = [
  process.env.CLIPFORGE_API_BIN,
  path.join(repoRoot, 'apps/rust/target/release/clipforge-api'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-api'),
].filter(Boolean).find((p) => fs.existsSync(p));
if (!wfBin || !apiBin) {
  console.error('❌ build first: npm run wf:build');
  process.exit(1);
}

// ─────────────────────────────────────────────────────────────────────────────
// one data directory, copied from the fixture
// ─────────────────────────────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-integration-'));
const apiDir = path.join(tmp, 'api');
const wfDir = path.join(tmp, 'wf');
fs.mkdirSync(apiDir, { recursive: true });
fs.mkdirSync(wfDir, { recursive: true });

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

async function waitFor(port, name, timeoutMs, path) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const p of procs) {
      if (p.proc.exitCode !== null) {
        throw new Error(p.name + ' exited early (' + p.proc.exitCode + ')\n' + p.log());
      }
    }
    try {
      const res = await fetch('http://127.0.0.1:' + port + (path || '/api/health'));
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
const wfBase = 'http://127.0.0.1:' + WF_PORT;

async function main() {
  console.log('\nRust API  →  Rust workflow engine  →  Postiz\n');

  const postizSrv = await startMock(POSTIZ_PORT, postizCalls);
  const slackSrv = await startMock(SLACK_PORT, slackCalls);

  step('Starting the Rust workflow engine');
  start('workflow engine', wfBin, [], {
    CLIPFORGE_WF_PORT: String(WF_PORT),
    CLIPFORGE_WF_DB: path.join(wfDir, 'wf.db'),
    CLIPFORGE_WF_WORKFLOWS_DIR: path.join(repoRoot, 'integrations/n8n/workflows'),
    // The production configuration: the API authenticates against /api/v1,
    // while the production webhook stays public — exactly like n8n.
    CLIPFORGE_WF_API_KEY: 'test-n8n-key',
    POSTIZ_URL: 'http://127.0.0.1:' + POSTIZ_PORT,
    POSTIZ_AGENT_API_KEY: 'test-agent-key',
    SLACK_WEBHOOK_URL: 'http://127.0.0.1:' + SLACK_PORT + '/services/T000/B000/XXX',
  });
  await waitFor(WF_PORT, 'the workflow engine', 30000, '/healthz');
  log('engine → ' + wfBase);

  step('Starting the Rust API, pointed at that engine');
  start('api', apiBin, [], {
    CLIPFORGE_PORT: String(API_PORT),
    CLIPFORGE_DATA_DIR: apiDir,
    CLIPFORGE_PUBLIC_URL: PUBLIC_URL,
    N8N_URL: wfBase,
    N8N_API_KEY: 'test-n8n-key',
    N8N_WEBHOOK_URL: wfBase + '/webhook/clipforge-clip-ready',
    // Postiz is deliberately NOT configured on the API, so publishing falls
    // back to the workflow — exactly the production path.
    POSTIZ_AGENT_API_KEY: '',
    POSTIZ_API_KEY: '',
  });
  await waitFor(API_PORT, 'the API', 30000);
  log('api    → ' + apiBase);

  // ── 1. the API sees the engine ────────────────────────────────────────────
  step('The API finds the workflow engine');
  const integrations = await (await fetch(apiBase + '/api/integrations')).json();
  const n8n = (integrations.integrations || []).find((x) => x.name === 'n8n');
  record('n8n integration reports reachable', Boolean(n8n) && n8n.status === 'ok', JSON.stringify(n8n));
  record(
    'the API authenticated against the engine with the API key',
    Boolean(n8n) && n8n.status === 'ok',
    JSON.stringify(n8n),
  );

  const wfs = await (await fetch(apiBase + '/api/integrations/n8n/workflows')).json();
  const names = (wfs.items || []).map((w) => w.name);
  record('the shipped workflows are listed', names.length >= 2, 'got: ' + JSON.stringify(names));
  record(
    'the publish workflow is there',
    names.some((n) => n.includes('publish a finished clip')),
    JSON.stringify(names),
  );

  // ── 2. a short clip goes all the way to Postiz ───────────────────────────
  step('Publishing a short clip');
  const clips = await (await fetch(apiBase + '/api/clips?kind=short')).json();
  const shortClip = (clips.items || [])[0];
  if (!shortClip) throw new Error('the fixture has no short clip');
  log('clip ' + shortClip.id + ' — ' + shortClip.title);

  const enqueue = await fetch(apiBase + '/api/publish/queue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clipId: shortClip.id,
      provider: 'instagram',
      integrationId: 'int_instagram_1',
      account: '@clipforge',
    }),
  });
  record('POST /api/publish/queue → 202', enqueue.status === 202, 'status ' + enqueue.status);

  await waitUntil(() => postizCalls.length > 0, 20000, 'the Postiz adapter to be called');
  const postizCall = postizCalls[0];
  const text = (postizCall.body && postizCall.body.text) || '';
  record('the workflow reached the Postiz adapter', postizCall.url === '/api/public/agent', postizCall.url);
  record(
    'the Postiz text names the real provider',
    text.includes('Post this clip to instagram.'),
    JSON.stringify(text),
  );
  record(
    'the Postiz text carries the clip title',
    text.includes(shortClip.title),
    JSON.stringify(text),
  );
  record(
    'the Postiz agent key came from the environment',
    (postizCall.body && postizCall.body.apiKey) === 'test-agent-key',
    JSON.stringify(postizCall.body),
  );
  record('Slack was not called for a short clip', slackCalls.length === 0, 'slack calls: ' + slackCalls.length);

  // ── 3. the engine really ran it ───────────────────────────────────────────
  step('The engine recorded the execution');
  const wfHeaders = { 'X-N8N-API-KEY': 'test-n8n-key' };
  const executions = await (await fetch(wfBase + '/api/v1/executions', { headers: wfHeaders })).json();
  const list = executions.data || executions.items || [];
  const run = list[list.length - 1];
  record('an execution exists', Boolean(run), JSON.stringify(executions).slice(0, 200));
  record('the execution succeeded', run && run.status === 'success', JSON.stringify(run).slice(0, 300));

  const detail = await (await fetch(wfBase + '/api/v1/executions/' + run.id, { headers: wfHeaders })).json();
  const steps = detail.steps || (detail.data && detail.data.steps) || [];
  const stepNames = steps.map((s) => s.node);
  record(
    'the workflow took the short-clip branch',
    stepNames.includes('Send to Postiz'),
    'steps: ' + JSON.stringify(stepNames),
  );

  const queue = await (await fetch(apiBase + '/api/publish/queue')).json();
  const published = (queue.items || []).find((q) => q.clip_id === shortClip.id);
  record(
    'the queue row is marked published',
    Boolean(published) && published.status === 'published',
    JSON.stringify(published),
  );
  record(
    'the engine execution id came back to the API',
    Boolean(published) && Boolean(published.remote_id),
    JSON.stringify(published),
  );

  // ── 4. a long clip goes to Slack instead ──────────────────────────────────
  step('Publishing a long clip');
  const longClips = await (await fetch(apiBase + '/api/clips?kind=long')).json();
  const longClip = (longClips.items || [])[0];
  record('the fixture has a long cut', Boolean(longClip), JSON.stringify(longClips).slice(0, 120));
  if (longClip) {
    const res = await fetch(apiBase + '/api/publish/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clipId: longClip.id,
        provider: 'youtube',
        integrationId: 'int_youtube_1',
      }),
    });
    record('POST /api/publish/queue → 202', res.status === 202, 'status ' + res.status);
    await waitUntil(() => slackCalls.length > 0, 20000, 'the Slack webhook to be called');
    const slackText = (slackCalls[0].body && slackCalls[0].body.text) || '';
    record(
      'the long cut went to Slack, not Postiz',
      slackText.startsWith('Long cut ready:') && postizCalls.length === 1,
      'slack: ' + JSON.stringify(slackText) + ' · postiz calls: ' + postizCalls.length,
    );
    record(
      'the Slack message carries the clip title',
      slackText.includes(longClip.title),
      JSON.stringify(slackText),
    );
  }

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
} finally {
  for (const p of procs) p.proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
