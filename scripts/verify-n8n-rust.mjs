#!/usr/bin/env node
/**
 * Verify that the *existing* TypeScript n8n adapter drives the new Rust
 * workflow engine without a single change.
 *
 *   1. start a mock Postiz server
 *   2. start the Rust engine (port 5678 by default — n8n's own port)
 *   3. point N8N_URL / N8N_API_KEY / N8N_WEBHOOK_URL at it
 *   4. import the real `N8nIntegration` class and use it:
 *        check()        → must report "ok"
 *        listWorkflows()→ must list the shipped ClipForge workflows
 *        publish()      → must POST the clip to the webhook and get an id back
 *   5. check that the workflow actually ran and reached Postiz
 *
 * Usage:  node --experimental-strip-types scripts/verify-n8n-rust.mjs
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const API_KEY = 'clipforge-verify-key';
const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const PORT = portArg >= 0 ? Number(args[portArg + 1]) : 5678;

const log = (...m) => console.log('  ', ...m);
const step = (m) => console.log(`\n▶ ${m}`);

// ─────────────────────────────────────────────────────────────────────────────
// 1. a mock Postiz so the workflow has somewhere to publish to
// ─────────────────────────────────────────────────────────────────────────────
const received = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      /* not json */
    }
    received.push({ url: req.url, method: req.method, body: parsed });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'post_mock_1' }));
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;
const mockUrl = `http://127.0.0.1:${mockPort}`;

// ─────────────────────────────────────────────────────────────────────────────
// 2. start the Rust engine
// ─────────────────────────────────────────────────────────────────────────────
const binary = [
  path.join(repoRoot, 'apps/rust/target/release/clipforge-wfapi'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-wfapi'),
].find((p) => existsSync(p));
if (!binary) {
  console.error('❌ the Rust engine is not built — run `npm run wf:build` first');
  process.exit(1);
}
const dbPath = path.join(repoRoot, 'data', 'verify-n8n-rust.db');
const engine = spawn(binary, [], {
  env: {
    ...process.env,
    CLIPFORGE_WF_PORT: String(PORT),
    CLIPFORGE_WF_DB: dbPath,
    CLIPFORGE_WF_API_KEY: API_KEY,
    // The shipped workflow resolves Postiz from its own environment.
    POSTIZ_URL: mockUrl,
    POSTIZ_AGENT_API_KEY: 'agent-key-verify',
    SLACK_WEBHOOK_URL: `${mockUrl}/slack`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let engineLog = '';
engine.stdout.on('data', (d) => (engineLog += d.toString()));
engine.stderr.on('data', (d) => (engineLog += d.toString()));

const base = `http://127.0.0.1:${PORT}`;
async function waitForHealth(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (engine.exitCode !== null) {
      throw new Error(`the Rust engine exited early (${engine.exitCode}):\n${engineLog}`);
    }
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`the Rust engine did not become healthy in ${timeoutMs}ms:\n${engineLog}`);
}

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  ✅ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`  ❌ ${name}\n     ${err.message}`);
  }
}

let exitCode = 1;
try {
  step('Starting the Rust workflow engine');
  await waitForHealth();
  log(`engine healthy at ${base}`);

  // The adapter reads its configuration from the environment at import time,
  // so these have to be set before the module is loaded.
  process.env.N8N_URL = base;
  process.env.N8N_API_KEY = API_KEY;
  process.env.N8N_WEBHOOK_URL = `${base}/webhook/clipforge-clip-ready`;

  const { N8nIntegration } = await import(
    path.join(repoRoot, 'apps/api/src/integrations/n8n.ts')
  );
  const n8n = new N8nIntegration();

  step('N8nIntegration.check()');
  const status = await n8n.check();
  check('check() reports ok', () => {
    assert.equal(status.status, 'ok', `status was "${status.status}" (${status.detail})`);
    assert.equal(status.name, 'n8n');
    assert.match(status.detail, /workflow\(s\) visible/);
  });
  log(`status: ${status.status} — ${status.detail}`);

  step('N8nIntegration.listWorkflows()');
  const workflows = await n8n.listWorkflows();
  check('listWorkflows() returns the shipped workflows', () => {
    assert.ok(Array.isArray(workflows));
    assert.ok(workflows.length >= 2, `only ${workflows.length} workflow(s)`);
    const names = workflows.map((w) => w.name);
    assert.ok(
      names.some((n) => n.includes('publish a finished clip')),
      `publish workflow missing: ${names.join(' | ')}`,
    );
    assert.ok(
      names.some((n) => n.includes('approve before publishing')),
      `approve workflow missing: ${names.join(' | ')}`,
    );
    for (const w of workflows) {
      assert.equal(typeof w.id, 'string');
      assert.equal(typeof w.name, 'string');
      assert.equal(typeof w.active, 'boolean');
    }
  });
  log(`${workflows.length} workflow(s): ${workflows.map((w) => w.name).join(' | ')}`);

  step('N8nIntegration.publish() — a short clip');
  const published = await n8n.publish({
    clipId: 'clip_verify_1',
    fileUrl: 'http://localhost:4318/media/clip_verify_1.mp4',
    title: 'Rust engine verification',
    caption: 'The old adapter is talking to the new engine.',
    hashtags: ['#clipforge'],
    target: { provider: 'tiktok', integrationId: 'ig_verify' },
    kind: 'short',
  });
  check('publish() succeeds and returns a remote id', () => {
    assert.equal(published.ok, true, published.error);
    assert.ok(published.remoteId, 'no execution id came back');
    assert.match(published.remoteId, /^exec_/);
  });
  log(`remoteId: ${published.remoteId}`);

  step('The workflow really ran');
  await new Promise((r) => setTimeout(r, 400));
  const execRes = await fetch(`${base}/api/v1/executions/${published.remoteId}`, {
    headers: { 'X-N8N-API-KEY': API_KEY },
  });
  const execution = await execRes.json();
  check('the execution finished successfully', () => {
    assert.equal(execRes.ok, true, `HTTP ${execRes.status}`);
    assert.equal(execution.status, 'success', `status was ${execution.status}`);
    const steps = execution.data?.steps ?? [];
    assert.ok(steps.length > 0, 'no steps were recorded');
    assert.ok(
      steps.some((s) => s.node === 'Clip ready'),
      'the webhook node did not run',
    );
    const short = steps.find((s) => s.node === 'Only short clips');
    assert.ok(short && short.items_out === 1, 'the short-clip branch did not fire');
  });
  log(`steps: ${(execution.data?.steps ?? []).map((s) => `${s.node}(${s.items_out})`).join(' → ')}`);

  check('the clip reached Postiz with the resolved text', () => {
    const agent = received.find((r) => r.url === '/api/public/agent');
    assert.ok(agent, 'the Postiz endpoint was never called');
    assert.equal(agent.body.apiKey, 'agent-key-verify');
    assert.match(agent.body.text, /Rust engine verification/);
    assert.match(agent.body.text, /tiktok/);
    assert.match(agent.body.text, /clip_verify_1\.mp4/);
  });
  log(`postiz text: ${JSON.stringify(received.find((r) => r.url === '/api/public/agent')?.body.text)}`);

  step('N8nIntegration.publish() — a long cut takes the other branch');
  const publishedLong = await n8n.publish({
    clipId: 'clip_verify_2',
    fileUrl: 'http://localhost:4318/media/clip_verify_2.mp4',
    title: 'The long version',
    caption: 'Full-length cut.',
    hashtags: [],
    target: { provider: 'youtube', integrationId: 'yt_verify' },
    kind: 'long',
  });
  check('the long cut published successfully', () => {
    assert.equal(publishedLong.ok, true, publishedLong.error);
    assert.ok(publishedLong.remoteId);
  });
  await new Promise((r) => setTimeout(r, 400));
  check('the long cut went to the team channel, not to Postiz', () => {
    const slack = received.find((r) => r.url === '/slack');
    assert.ok(slack, 'the Slack endpoint was never called');
    assert.match(slack.body.text, /Long cut ready: The long version/);
    assert.match(slack.body.text, /clip_verify_2\.mp4/);
    assert.equal(
      received.filter((r) => r.url === '/api/public/agent').length,
      1,
      'the long cut must not be published to Postiz',
    );
  });

  step('The API refuses a wrong key');
  const badKey = await fetch(`${base}/api/v1/workflows?limit=1`, {
    headers: { 'X-N8N-API-KEY': 'wrong' },
  });
  check('a wrong API key is rejected', () => {
    assert.equal(badKey.status, 401);
  });

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${failed.length === 0 ? '✅ PASS' : '❌ FAIL'} — ${results.length - failed.length}/${results.length} checks passed`,
  );
  exitCode = failed.length === 0 ? 0 : 1;
} catch (err) {
  console.error(`\n❌ ${err.message}`);
  if (engineLog) console.error(`\n--- engine log ---\n${engineLog}`);
  exitCode = 1;
} finally {
  engine.kill('SIGTERM');
  mock.close();
  process.exit(exitCode);
}
