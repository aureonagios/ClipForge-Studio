#!/usr/bin/env node
/**
 * The Conway Automaton, wired into the ClipForge agent — proved with real calls.
 *
 * Conway Research's automaton is a whole agent runtime of its own. ClipForge
 * borrows one piece of it: the general harness — the worker loop with its own
 * shell, its own files and its own safety rules.
 *
 * This harness proves the whole path:
 *
 *   • the studio agent is offered the automaton tools when it is wired in,
 *   • it hands a job over and gets the answer back,
 *   • the automaton really ran its own tools (not a canned reply),
 *   • the automaton reports its own status,
 *   • with no automaton the tools are not offered at all, and the API is fine.
 *
 * Usage:  node scripts/verify-automaton.mjs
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

const API_PORT = 4714;
const API2_PORT = 4713;
const LLM_PORT = 4712;
const AUTO_PORT = 4711;
const MARKER = 'clipforge-automaton-ok';

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log('  ' + (ok ? '\u2705' : '\u274c') + ' ' + name + (ok ? '' : '\n     ' + detail));
}
const step = (m) => console.log('\n\u25b6 ' + m);
const log = (...m) => console.log('  ', ...m);

function toolCall(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

// ── the automaton ─────────────────────────────────────────────────────────
const automatonRoot = process.env.AUTOMATON_ROOT || path.join(repoRoot, 'vendor', 'automaton');
const automatonBuilt = path.join(automatonRoot, 'dist', 'index.js');
const bridge = path.join(repoRoot, 'apps', 'automaton-bridge', 'src', 'run.mjs');
if (!fs.existsSync(automatonBuilt)) {
  console.error('\u274c the Conway Automaton is not built at ' + automatonRoot);
  console.error('   run: npm run automaton:fetch');
  process.exit(1);
}
if (!fs.existsSync(bridge)) {
  console.error('\u274c the bridge is missing at ' + bridge);
  process.exit(1);
}

const automatonCalls = [];

/// The model the automaton itself talks to. It answers with an `exec` call
/// first, so the automaton really runs its own shell.
function startAutomatonModel() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch {}
        const messages = parsed.messages || [];
        const toolResults = messages.filter((m) => m.role === 'tool');
        automatonCalls.push({
          tools: (parsed.tools || []).map((t) => t.function.name),
          toolCalls: (parsed.messages || []).length,
          results: toolResults.length,
        });
        let message;
        if (toolResults.length === 0) {
          message = {
            role: 'assistant',
            content: '',
            tool_calls: [toolCall('a1', 'exec', { command: 'echo ' + MARKER })],
          };
        } else {
          const said = toolResults.map((m) => String(m.content || '')).join(' ').trim();
          message = {
            role: 'assistant',
            content: '',
            tool_calls: [toolCall('a2', 'task_done', { summary: 'The command printed: ' + said, success: true })],
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-auto',
          object: 'chat.completion',
          model: parsed.model || 'mock',
          choices: [{ index: 0, message, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }));
      });
    });
    srv.on('error', reject);
    srv.listen(AUTO_PORT, '127.0.0.1', () => resolve(srv));
  });
}

// ── the studio agent's model ───────────────────────────────────────────────
const llmCalls = [];

function startMockLlm() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch {}
        const messages = parsed.messages || [];
        llmCalls.push(parsed);
        const toolResults = messages.filter((m) => m.role === 'tool');
        const toolText = toolResults.map((m) => String(m.content || '')).join('\n');
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        const question = lastUser ? String(lastUser.content || '') : '';

        let message;
        if (toolResults.some((m) => m.name === 'finish')) {
          message = { role: 'assistant', content: 'Done.' };
        } else if (toolResults.length === 0) {
          const wanted = question.includes('status') ? 'automaton_status' : 'automaton_run';
          const args = wanted === 'automaton_status' ? {} : { prompt: 'Run the probe command and tell me what it printed.' };
          message = {
            role: 'assistant',
            content: '',
            tool_calls: [toolCall('c1', wanted, args)],
          };
        } else {
          message = {
            role: 'assistant',
            content: '',
            tool_calls: [toolCall('c2', 'finish', { summary: toolText.slice(0, 400) })],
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
  console.error('\u274c build first: npm run api:build');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-automaton-'));
const apiDir = path.join(tmp, 'api');
const autoHome = path.join(tmp, 'automaton');
fs.mkdirSync(apiDir, { recursive: true });
fs.mkdirSync(autoHome, { recursive: true });

const procs = [];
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

async function waitFor(port, route, name, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const p of procs) {
      if (p.proc.exitCode !== null) {
        throw new Error(p.name + ' exited early (' + p.proc.exitCode + ')\n' + p.log());
      }
    }
    try {
      const res = await fetch('http://127.0.0.1:' + port + route);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(name + ' did not come up in ' + timeoutMs + 'ms');
}

const apiBase = 'http://127.0.0.1:' + API_PORT;

async function chat(base, content) {
  const res = await fetch(base + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content }] }),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function main() {
  console.log('\nThe Conway Automaton, inside the ClipForge agent\n');

  const autoSrv = await startAutomatonModel();
  const llmSrv = await startMockLlm();

  step('Starting the Rust API with the automaton wired in');
  start('api', apiBin, [], {
    CLIPFORGE_PORT: String(API_PORT),
    CLIPFORGE_HOST: '127.0.0.1',
    CLIPFORGE_DATA_DIR: apiDir,
    CLIPFORGE_LLM_BASE_URL: 'http://127.0.0.1:' + LLM_PORT + '/v1',
    CLIPFORGE_LLM_API_KEY: 'mock-key',
    CLIPFORGE_LLM_MODEL: 'mock-model',
    CLIPFORGE_AUTOMATON_BRIDGE: bridge,
    CLIPFORGE_AUTOMATON_TIMEOUT_MS: '60000',
    AUTOMATON_ROOT: automatonRoot,
    AUTOMATON_HOME: autoHome,
    AUTOMATON_LLM_BASE_URL: 'http://127.0.0.1:' + AUTO_PORT + '/v1',
    AUTOMATON_LLM_MODEL: 'mock-model',
  });
  await waitFor(API_PORT, '/api/health', 'the API', 30000);
  log('api \u2192 ' + apiBase);

  step('Handing a job over');
  const before = llmCalls.length;
  const chat1 = await chat(apiBase, 'Use the automaton to run the probe command.');
  const offered = ((llmCalls[before] || {}).tools || []).map((t) => t.function.name);
  record('the automaton tools are in the tool list', offered.includes('automaton_run') && offered.includes('automaton_status'), JSON.stringify(offered));
  record('POST /api/chat \u2192 200', chat1.status === 200, 'status ' + chat1.status);
  const names = (chat1.json.toolCalls || []).map((c) => c.tool);
  record('the studio agent called the automaton', names.includes('automaton_run'), JSON.stringify(names));
  record('it finished with a summary', names.includes('finish'), JSON.stringify(names));

  step('The automaton really ran its own tools');
  record('the automaton was asked for its own tool set', automatonCalls.length >= 1 && automatonCalls[0].tools.includes('exec'), JSON.stringify(automatonCalls[0] || {}));
  record('the automaton has a shell and files of its own', automatonCalls.length >= 1 && automatonCalls[0].tools.includes('read_file') && automatonCalls[0].tools.includes('write_file'), JSON.stringify(automatonCalls[0] || {}));
  const said = String(chat1.json.reply || '') + JSON.stringify(chat1.json.toolCalls || []);
  record('its answer came back to the studio', said.includes(MARKER), said.slice(0, 300));

  step('Asking the automaton how it is');
  const chat2 = await chat(apiBase, 'Ask the automaton for its status.');
  const statusText = String(chat2.json.reply || '') + JSON.stringify(chat2.json.toolCalls || []);
  record('the automaton reported its state', statusText.includes('"state"') || statusText.includes('state'), statusText.slice(0, 300));

  step('A studio with no automaton');
  start('api2', apiBin, [], {
    CLIPFORGE_PORT: String(API2_PORT),
    CLIPFORGE_HOST: '127.0.0.1',
    CLIPFORGE_DATA_DIR: apiDir,
    CLIPFORGE_LLM_BASE_URL: 'http://127.0.0.1:' + LLM_PORT + '/v1',
    CLIPFORGE_LLM_API_KEY: 'mock-key',
    CLIPFORGE_LLM_MODEL: 'mock-model',
  });
  await waitFor(API2_PORT, '/api/health', 'the second API', 30000);
  const before2 = llmCalls.length;
  const chat3 = await chat('http://127.0.0.1:' + API2_PORT, 'Use the automaton to run the probe command.');
  record('the second studio answers', chat3.status === 200, 'status ' + chat3.status);
  const secondTools = ((llmCalls[before2] || {}).tools || []).map((t) => t.function.name);
  record('without the automaton the tools are not offered', !secondTools.includes('automaton_run'), JSON.stringify(secondTools));

  step('An automaton that is not installed');
  const broken = spawn(process.execPath, [bridge, '--status'], {
    cwd: repoRoot,
    env: Object.assign({}, process.env, { AUTOMATON_ROOT: path.join(tmp, 'nowhere') }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let brokenOut = '';
  broken.stdout.on('data', (d) => (brokenOut += d.toString()));
  const brokenCode = await new Promise((resolve) => broken.on('exit', resolve));
  record('it says it is not installed', brokenCode === 2 && brokenOut.includes('not installed'), 'exit ' + brokenCode + ' ' + brokenOut.slice(0, 200));

  const failed = results.filter((r) => !r.ok);
  console.log(
    '\n' + (failed.length === 0 ? '\u2705 PASS' : '\u274c FAIL') +
      ' \u2014 ' + (results.length - failed.length) + '/' + results.length + ' automaton checks passed',
  );
  return failed.length === 0 ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error('\n\u274c ' + err.message);
  for (const p of procs) {
    if (p.log().trim()) console.error('\n--- ' + p.name + ' log ---\n' + p.log().trim().split('\n').slice(-20).join('\n'));
  }
} finally {
  for (const p of procs) p.proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
