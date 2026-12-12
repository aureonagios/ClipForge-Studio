#!/usr/bin/env node
/**
 * The security guards — proved with live requests, not by reading the code.
 *
 * Three servers are started:
 *
 *   • the API, with CLIPFORGE_API_KEY set, so the guard is on
 *   • a second API, with a rate limit of 5 per minute
 *   • the workflow engine, with an /api/v1 key and a webhook secret
 *
 * and a sink that records the headers the API sends to the workflow webhook.
 *
 * Every probe below is a real HTTP request against a real process. A probe
 * that fails prints what it got instead of what it expected.
 *
 * Usage:  node scripts/verify-security.mjs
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

const API_PORT = 4738;
const RATE_PORT = 4739;
const WF_PORT = 5738;
const SINK_PORT = 5740;

const KEY = 'cf-test-key-0123456789abcdef';
const WF_KEY = 'n8n-test-key-abcdef0123456789';
const SECRET = 'cf-test-webhook-secret-9876543210';

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log('  ' + (ok ? '\u2705' : '\u274c') + ' ' + name + (ok ? '' : '\n     ' + detail));
}
const step = (m) => console.log('\n\u25b6 ' + m);

// ── the binaries ───────────────────────────────────────────────────────────
const apiBin = [
  process.env.CLIPFORGE_API_BIN,
  path.join(repoRoot, 'apps/rust/target/release/clipforge-api'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-api'),
].filter(Boolean).find((p) => fs.existsSync(p));
const wfBin = [
  process.env.CLIPFORGE_WF_BIN,
  path.join(repoRoot, 'apps/rust/target/release/clipforge-wfapi'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-wfapi'),
].filter(Boolean).find((p) => fs.existsSync(p));
if (!apiBin || !wfBin) {
  console.error('\u274c build first: npm run api:build');
  process.exit(1);
}

// ── the fixture database ───────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-security-'));
const apiDir = path.join(tmp, 'api');
const rateDir = path.join(tmp, 'rate');
const wfDir = path.join(tmp, 'wf');
for (const d of [apiDir, rateDir, wfDir]) fs.mkdirSync(d, { recursive: true });

const seed = path.join(repoRoot, 'data', 'clipforge.db');
if (!fs.existsSync(seed)) {
  console.error('\u274c no fixture database at ' + seed);
  process.exit(1);
}
for (const suffix of ['', '-wal', '-shm']) {
  const from = seed + suffix;
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(apiDir, 'clipforge.db' + suffix));
}

// ── the webhook sink ───────────────────────────────────────────────────────
const sinkCalls = [];
function startSink(port) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        sinkCalls.push({ url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ executionId: 'sink-execution-1' }));
      });
    });
    srv.on('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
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

async function waitFor(port, name, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const p of procs) {
      if (p.proc.exitCode !== null) {
        throw new Error(name + ' died:\n' + p.log());
      }
    }
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/api/health', {
        signal: AbortSignal.timeout(1200),
      });
      if (res.status) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(name + ' did not start on port ' + port);
}

async function waitForHealth(port, name, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/healthz', {
        signal: AbortSignal.timeout(1200),
      });
      if (res.status) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(name + ' did not start on port ' + port);
}

async function api(pathname, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (opts.key) headers['X-Clipforge-Key'] = opts.key;
  if (opts.bearer) headers['Authorization'] = 'Bearer ' + opts.bearer;
  if (opts.cookie) headers['Cookie'] = 'clipforge_key=' + opts.cookie;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('http://127.0.0.1:' + API_PORT + pathname, {
    method: opts.method || 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs || 20000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, headers: res.headers };
}

async function main() {
  const sink = await startSink(SINK_PORT);

  start('api', apiBin, [], {
    CLIPFORGE_PORT: String(API_PORT),
    CLIPFORGE_HOST: '127.0.0.1',
    CLIPFORGE_DATA_DIR: apiDir,
    CLIPFORGE_API_KEY: KEY,
    CLIPFORGE_WEBHOOK_SECRET: SECRET,
    N8N_WEBHOOK_URL: 'http://127.0.0.1:' + SINK_PORT + '/webhook/clipforge-clip-ready',
    POSTIZ_URL: 'http://127.0.0.1:1',
    CLIPFORGE_SCHEDULER_ENABLED: 'false',
  });
  start('api (rate limited)', apiBin, [], {
    CLIPFORGE_PORT: String(RATE_PORT),
    CLIPFORGE_HOST: '127.0.0.1',
    CLIPFORGE_DATA_DIR: rateDir,
    CLIPFORGE_API_KEY: KEY,
    CLIPFORGE_RATE_LIMIT_PER_MINUTE: '5',
    CLIPFORGE_SCHEDULER_ENABLED: 'false',
  });
  start('workflow engine', wfBin, [], {
    CLIPFORGE_WF_PORT: String(WF_PORT),
    CLIPFORGE_WF_DB: path.join(wfDir, 'clipforge-wf.db'),
    CLIPFORGE_WF_API_KEY: WF_KEY,
    CLIPFORGE_WF_WEBHOOK_SECRET: SECRET,
    POSTIZ_URL: 'http://127.0.0.1:1',
  });

  await waitFor(API_PORT, 'api');
  await waitFor(RATE_PORT, 'api (rate limited)');
  await waitForHealth(WF_PORT, 'workflow engine');

  // ── 1. the key ───────────────────────────────────────────────────────────
  step('The API key');

  let r = await api('/api/health');
  record('GET /api/health is open', r.status === 200, 'got ' + r.status + ' ' + r.text.slice(0, 120));

  r = await api('/api/auth/status');
  record(
    'GET /api/auth/status says a key is required',
    r.status === 200 && r.json && r.json.keyRequired === true,
    'got ' + r.status + ' ' + r.text.slice(0, 120),
  );
  record(
    'GET /api/auth/status says no account is required yet',
    r.status === 200 && r.json && r.json.required === false && r.json.mode === 'open',
    'got ' + r.status + ' ' + r.text.slice(0, 120),
  );

  r = await api('/api/clips');
  record('GET /api/clips with no key is 401', r.status === 401, 'got ' + r.status);

  r = await api('/api/clips', { key: 'wrong-key' });
  record('GET /api/clips with a wrong key is 401', r.status === 401, 'got ' + r.status);

  r = await api('/api/clips', { key: KEY });
  record('GET /api/clips with the right key is 200', r.status === 200, 'got ' + r.status);
  const clipsBody = r.text;

  r = await api('/api/clips', { bearer: KEY });
  record('GET /api/clips with a bearer token is 200', r.status === 200, 'got ' + r.status);

  r = await api('/api/auth/login', { method: 'POST', body: { key: 'wrong-key' } });
  record('POST /api/auth/login with a wrong key is 401', r.status === 401, 'got ' + r.status);

  r = await api('/api/auth/login', { method: 'POST', body: { key: KEY } });
  const setCookie = r.headers.get('set-cookie') || '';
  const cookie = (setCookie.match(/clipforge_key=([^;]+)/) || [])[1];
  record(
    'POST /api/auth/login with the right key sets the cookie',
    r.status === 200 && !!cookie,
    'got ' + r.status + ' set-cookie: ' + setCookie.slice(0, 120),
  );

  r = await api('/api/clips', { cookie });
  record('GET /api/clips with the cookie is 200', r.status === 200, 'got ' + r.status);

  r = await api('/api/clips', { method: 'DELETE' });
  record('DELETE /api/clips with no key is 401', r.status === 401, 'got ' + r.status);

  // A cross-origin dashboard has to be allowed to send the key at all.
  const preflight = await fetch('http://127.0.0.1:' + API_PORT + '/api/clips', {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://127.0.0.1:5173',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'x-clipforge-key',
    },
    signal: AbortSignal.timeout(8000),
  });
  const allowHeaders = (preflight.headers.get('access-control-allow-headers') || '').toLowerCase();
  record(
    'the CORS preflight allows the key header',
    allowHeaders.includes('x-clipforge-key'),
    'the allowed headers were: ' + (allowHeaders || '(none)'),
  );

  record(
    'the key never appears in an API response',
    !clipsBody.includes(KEY),
    'the key was echoed back in the body',
  );

  // ── 2. devices ───────────────────────────────────────────────────────────
  step('Device heartbeats');

  r = await api('/api/devices', { method: 'POST', body: { name: 'probe', platform: 'web' } });
  record('POST /api/devices with no key is 401', r.status === 401, 'got ' + r.status);

  r = await api('/api/devices', {
    method: 'POST', key: KEY, body: { name: 'probe', platform: 'web' },
  });
  const device = r.json || {};
  record(
    'POST /api/devices with the key registers the device',
    r.status === 201 && !!device.id && !!device.token,
    'got ' + r.status + ' ' + r.text.slice(0, 160),
  );

  if (device.id) {
    const beat = await fetch('http://127.0.0.1:' + API_PORT + '/api/devices/' + device.id + '/heartbeat', {
      method: 'POST',
      headers: { 'X-Clipforge-Key': KEY },
      signal: AbortSignal.timeout(8000),
    });
    record('a heartbeat with no device token is 401', beat.status === 401, 'got ' + beat.status);

    const beatWrong = await fetch(
      'http://127.0.0.1:' + API_PORT + '/api/devices/' + device.id + '/heartbeat',
      { method: 'POST', headers: { 'X-Clipforge-Key': KEY, 'X-Device-Token': 'nope' }, signal: AbortSignal.timeout(8000) },
    );
    record('a heartbeat with a wrong device token is 401', beatWrong.status === 401, 'got ' + beatWrong.status);

    const beatGood = await fetch(
      'http://127.0.0.1:' + API_PORT + '/api/devices/' + device.id + '/heartbeat',
      { method: 'POST', headers: { 'X-Clipforge-Key': KEY, 'X-Device-Token': device.token }, signal: AbortSignal.timeout(8000) },
    );
    record('a heartbeat with the right device token is 200', beatGood.status === 200, 'got ' + beatGood.status);
  }

  // ── 3. SSRF ──────────────────────────────────────────────────────────────
  step('The SSRF guard');

  const privateUrls = [
    'http://127.0.0.1:' + API_PORT + '/api/health',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.1.2.3/video.mp4',
    'http://192.168.1.10/video.mp4',
    'http://[::1]/video.mp4',
  ];
  for (const url of privateUrls) {
    const res = await api('/api/sources', { method: 'POST', key: KEY, body: { url } });
    record(
      'a private address is refused: ' + url,
      res.status === 400,
      'got ' + res.status + ' ' + res.text.slice(0, 120),
    );
  }

  let publicStatus = 0;
  let publicNote = '';
  try {
    const res = await api('/api/sources', {
      method: 'POST', key: KEY, body: { url: 'https://example.com/video.mp4' }, timeoutMs: 15000,
    });
    publicStatus = res.status;
    publicNote = 'got ' + res.status + ' ' + res.text.slice(0, 120);
  } catch (err) {
    // A timeout means the request got past the guard and is being downloaded.
    publicStatus = 0;
    publicNote = 'the download did not finish (that is past the guard): ' + err.message;
  }
  record(
    'a public address is not blocked by the guard',
    publicStatus !== 400,
    publicNote,
  );

  // ── 4. the rate limit ────────────────────────────────────────────────────
  step('The rate limit');

  let sawTooMany = false;
  let lastStatus = 0;
  for (let i = 0; i < 8; i++) {
    const res = await fetch('http://127.0.0.1:' + RATE_PORT + '/api/clips', {
      headers: { 'X-Clipforge-Key': KEY },
      signal: AbortSignal.timeout(8000),
    });
    lastStatus = res.status;
    if (res.status === 429) { sawTooMany = true; break; }
  }
  record('the limit answers 429 once it is passed', sawTooMany, 'the last status was ' + lastStatus);

  // ── 5. the workflow engine ───────────────────────────────────────────────
  step('The workflow engine');

  let wfRes = await fetch('http://127.0.0.1:' + WF_PORT + '/api/v1/workflows?limit=1', {
    signal: AbortSignal.timeout(8000),
  });
  record('GET /api/v1/workflows with no key is 401', wfRes.status === 401, 'got ' + wfRes.status);

  wfRes = await fetch('http://127.0.0.1:' + WF_PORT + '/api/v1/workflows?limit=1', {
    headers: { 'X-N8N-API-KEY': WF_KEY },
    signal: AbortSignal.timeout(8000),
  });
  record('GET /api/v1/workflows with the key is 200', wfRes.status === 200, 'got ' + wfRes.status);

  wfRes = await fetch('http://127.0.0.1:' + WF_PORT + '/webhook/clipforge-clip-ready', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'clipforge.clip.ready' }),
    signal: AbortSignal.timeout(15000),
  });
  record('the webhook with no secret is 401', wfRes.status === 401, 'got ' + wfRes.status);

  wfRes = await fetch('http://127.0.0.1:' + WF_PORT + '/webhook/clipforge-clip-ready', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Clipforge-Webhook-Secret': SECRET },
    body: JSON.stringify({ event: 'clipforge.clip.ready' }),
    signal: AbortSignal.timeout(15000),
  });
  record('the webhook with the secret gets past the guard', wfRes.status !== 401, 'got ' + wfRes.status);

  // ── 6. the signed webhook ────────────────────────────────────────────────
  step('The signed webhook from the API');

  const clips = await api('/api/clips', { key: KEY });
  const clipId = clips.json && clips.json.items && clips.json.items[0] && clips.json.items[0].id;
  if (!clipId) {
    record('there is a clip to publish', false, 'the fixture has no clips');
  } else {
    const enq = await api('/api/publish/queue', {
      method: 'POST', key: KEY,
      body: { clipId, provider: 'n8n', integrationId: 'probe-integration' },
    });
    record(
      'the publish was queued',
      enq.status === 200 || enq.status === 201 || enq.status === 202,
      'got ' + enq.status,
    );
    await new Promise((r) => setTimeout(r, 2500));
    const call = sinkCalls.find((c) => String(c.url).includes('clipforge-clip-ready'));
    record(
      'the API signed the webhook with the secret',
      !!call && call.headers['x-clipforge-webhook-secret'] === SECRET,
      call
        ? 'the header was ' + JSON.stringify(call.headers['x-clipforge-webhook-secret'])
        : 'the sink never received the webhook (it saw ' + sinkCalls.length + ' calls)',
    );
  }

  // ── the summary ──────────────────────────────────────────────────────────
  const failed = results.filter((r) => !r.ok);
  console.log(
    '\n' + (failed.length === 0 ? '\u2705' : '\u274c') +
      ' ' + (results.length - failed.length) + '/' + results.length + ' security probes passed',
  );
  for (const f of failed) console.log('   \u274c ' + f.name);

  sink.close();
  for (const p of procs) { try { p.proc.kill('SIGTERM'); } catch { /* already gone */ } }
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\u274c ' + err.message);
  for (const p of procs) { try { p.proc.kill('SIGTERM'); } catch { /* already gone */ } }
  process.exit(1);
});