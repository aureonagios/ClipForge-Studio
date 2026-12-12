#!/usr/bin/env node
/**
 * The agent — end to end.
 *
 * A small mock speaks the OpenAI chat-completions protocol and asks the agent
 * to do real work: look at the clips, then forge a job from a source. The
 * point is not the language model — it is that the tools really run against
 * the real database, and that the answers come back through the loop.
 *
 * Usage:  node scripts/verify-agent.mjs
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

const API_PORT = 4718;
const LLM_PORT = 4719;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log('  ' + (ok ? '✅' : '❌') + ' ' + name + (ok ? '' : '\n     ' + detail));
}
const step = (m) => console.log('\n▶ ' + m);
const log = (...m) => console.log('  ', ...m);

// ── the mock model ──────────────────────────────────────────────────────────
const llmCalls = [];
const seen = { clips: false, sources: false };

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

function startMockLlm() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {}
        const messages = parsed.messages || [];
        llmCalls.push(parsed);
        const toolResults = messages.filter((m) => m.role === 'tool');
        const toolText = toolResults.map((m) => String(m.content || '')).join('\n');

        let message;
        const finished = toolResults.some((m) => m.name === 'finish');
        if (finished) {
          // The agent called finish — answer with plain text and no more tools.
          message = {
            role: 'assistant',
            content: 'I looked at the studio and started a render.',
          };
        } else if (toolResults.length === 0) {
          // First turn: look around.
          message = {
            role: 'assistant',
            content: '',
            tool_calls: [toolCall('call_1', 'list_sources', {}), toolCall('call_2', 'list_clips', {})],
          };
        } else if (toolResults.length < 3) {
          // Second turn: start a render from the first source we saw.
          const sourceMatch = toolText.match(/"id":\s*"(src_[a-z0-9]+)"/);
          const sourceId = sourceMatch ? sourceMatch[1] : '';
          message = {
            role: 'assistant',
            content: '',
            tool_calls: [toolCall('call_3', 'forge_clips', { sourceId, mode: 'clips', count: 2, targetSec: 20 })],
          };
        } else {
          // Third turn: report back.
          message = {
            role: 'assistant',
            content: 'I looked at the studio and started a render.',
            tool_calls: [toolCall('call_4', 'finish', { summary: 'looked around, started a render' })],
          };
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          model: parsed.model || 'mock',
          choices: [{ index: 0, message, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }));
      });
    });
    srv.on('error', reject);
    srv.listen(LLM_PORT, '127.0.0.1', () => resolve(srv));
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

// ── the database ────────────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-agent-'));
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

async function waitFor(port, path, name, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const p of procs) {
      if (p.proc.exitCode !== null) {
        throw new Error(p.name + ' exited early (' + p.proc.exitCode + ')\n' + p.log());
      }
    }
    try {
      const res = await fetch('http://127.0.0.1:' + port + path);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(name + ' did not come up in ' + timeoutMs + 'ms');
}

const apiBase = 'http://127.0.0.1:' + API_PORT;

async function main() {
  console.log('\nThe ClipForge agent — chat, tools and sub-agents\n');

  const llmSrv = await startMockLlm();

  step('Starting the Rust API with the mock model');
  start('api', apiBin, [], {
    CLIPFORGE_PORT: String(API_PORT),
    CLIPFORGE_DATA_DIR: apiDir,
    CLIPFORGE_PUBLIC_URL: 'http://localhost:4318',
    CLIPFORGE_LLM_BASE_URL: 'http://127.0.0.1:' + LLM_PORT + '/v1',
    CLIPFORGE_LLM_API_KEY: 'mock-key',
    CLIPFORGE_LLM_MODEL: 'mock-model',
  });
  await waitFor(API_PORT, '/api/health', 'the API', 30000);
  log('api → ' + apiBase + ' · model → http://127.0.0.1:' + LLM_PORT + '/v1');

  step('The system view — everything in one place');
  const system = await (await fetch(apiBase + '/api/system')).json();
  record('the system view answers', system.ok === true, JSON.stringify(system).slice(0, 200));
  record('it knows the database', typeof system.database?.clips === 'number', JSON.stringify(system.database));
  record('it knows the render engines', Array.isArray(system.engines) && system.engines.length > 0, JSON.stringify(system.engines));
  record('it knows the publish scheduler', system.scheduler?.enabled === true, JSON.stringify(system.scheduler));
  record('it knows the agent', system.agent?.llm?.configured === true, JSON.stringify(system.agent));
  record('it reports the security posture', system.security?.keyRequired === false, JSON.stringify(system.security));

  step('Talking to the agent');
  const chat = await fetch(apiBase + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'What is in the studio? Start a render if you can.' }],
    }),
  });
  record('POST /api/chat → 200', chat.status === 200, 'status ' + chat.status);
  const answer = await chat.json();

  record('the agent used the tools', Array.isArray(answer.toolCalls) && answer.toolCalls.length >= 3, JSON.stringify(answer.toolCalls));
  const names = (answer.toolCalls || []).map((c) => c.tool);
  record('it looked at the sources', names.includes('list_sources'), JSON.stringify(names));
  record('it looked at the clips', names.includes('list_clips'), JSON.stringify(names));
  record('it started a render', names.includes('forge_clips'), JSON.stringify(names));
  record('it finished with a summary', names.includes('finish'), JSON.stringify(names));
  record('it has a reply for the user', typeof answer.reply === 'string' && answer.reply.length > 0, JSON.stringify(answer.reply));

  step('The tools really ran');
  const jobs = await (await fetch(apiBase + '/api/jobs')).json();
  const newest = (jobs.items || [])[0];
  record('a render job was actually created', Boolean(newest), JSON.stringify(jobs.items).slice(0, 200));
  record('the job belongs to a real source', Boolean(newest && newest.source_id && newest.source_id.startsWith('src_')), JSON.stringify(newest));
  record('the job is queued or running', Boolean(newest && ['queued', 'running'].includes(newest.status)), JSON.stringify(newest));

  const modelSawClips = llmCalls.some((c) =>
    (c.messages || []).some((m) => m.role === 'tool' && String(m.content || '').includes('"kind"')),
  );
  record('the model was shown the real clip rows', modelSawClips, 'the tool result never reached the model');

  step('Sub-agents');
  const task = await fetch(apiBase + '/api/agent/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'probe task', prompt: 'List the clips and finish.' }),
  });
  record('POST /api/agent/tasks → 202', task.status === 202, 'status ' + task.status);
  const created = await task.json();
  record('the task is queued', created.status === 'queued', JSON.stringify(created));

  const tasks = await (await fetch(apiBase + '/api/agent/tasks')).json();
  record('the task list shows it', (tasks.items || []).some((t) => t.id === created.id), JSON.stringify(tasks).slice(0, 200));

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
    if (p.log().trim()) console.error('\n--- ' + p.name + ' log ---\n' + p.log().trim().split('\n').slice(-20).join('\n'));
  }
} finally {
  for (const p of procs) p.proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
