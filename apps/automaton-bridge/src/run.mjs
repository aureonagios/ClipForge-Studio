#!/usr/bin/env node
/**
 * The Conway Automaton, driven from ClipForge.
 *
 * Conway Research's automaton is a whole agent runtime of its own: a wallet, a
 * credit balance, a heartbeat daemon, self-replication and self-modification.
 * ClipForge wants none of that. This bridge borrows exactly one piece of it:
 * the **general harness** -- the worker loop with its own tool set (exec,
 * read_file, write_file, task_done) and its own policy rules (command safety,
 * path protection, injection defence).
 *
 * The harness runs against any OpenAI-compatible model, so the same build
 * talks to Ollama, LM Studio, OpenAI or a gateway -- and, in the tests, to a
 * mock.
 *
 * Usage:
 *   node run.mjs --status
 *   node run.mjs --prompt "what is in this folder?"
 *
 * Environment:
 *   AUTOMATON_ROOT          where the automaton was fetched (default vendor/automaton)
 *   AUTOMATON_HOME          its state directory (default ~/.automaton)
 *   AUTOMATON_LLM_BASE_URL  an OpenAI-compatible base URL
 *   AUTOMATON_LLM_API_KEY   the key for it
 *   AUTOMATON_LLM_MODEL     the model to use
 *   AUTOMATON_TIMEOUT_MS    how long one task may take (default 120000)
 *
 * One JSON object on stdout, and nothing else. Exit code 0 on success, 2 when
 * the automaton is not installed, 3 when the task failed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = process.env.CLIPFORGE_REPO_ROOT || process.cwd();
const ROOT = path.resolve(
  process.env.AUTOMATON_ROOT || path.join(REPO_ROOT, 'vendor', 'automaton'),
);
const HOME = path.resolve(
  process.env.AUTOMATON_HOME || path.join(os.homedir(), '.automaton'),
);
const TIMEOUT_MS = Number(process.env.AUTOMATON_TIMEOUT_MS || 120000);

/// The automaton logs to stdout. Those lines are swallowed, so the only
/// thing on stdout is the one JSON object this script answers with.
const rawWrite = process.stdout.write.bind(process.stdout);
let capturing = false;
process.stdout.write = function (chunk, encoding, callback) {
  if (capturing) return true;
  return rawWrite(chunk, encoding, callback);
};

function emit(value) {
  rawWrite(JSON.stringify(value) + '\n');
}

function fail(code, error) {
  emit({ ok: false, error });
  process.exit(code);
}

/// The automaton's built output. It is a git dependency that has to be built
/// once (`npm run automaton:fetch`), so this may simply not be there yet.
function distPath(relative) {
  const p = path.join(ROOT, 'dist', relative);
  if (!fs.existsSync(p)) {
    fail(
      2,
      `The Conway Automaton is not installed at ${ROOT}. Run: npm run automaton:fetch`,
    );
  }
  return p;
}

async function loadAutomaton() {
  const imp = (rel) => import(pathToFileURL(distPath(rel)).href);
  const [db, harness, workspace, types, log] = await Promise.all([
    imp('state/database.js'),
    imp('agent/harnesses/general-harness.js'),
    imp('orchestration/workspace.js'),
    imp('agent/harness-types.js'),
    imp('observability/logger.js'),
  ]);
  // The automaton logs to stdout as well. Quieten it, so the one JSON object
  // this script prints is the only thing on stdout.
  log.setGlobalLogLevel(process.env.AUTOMATON_LOG_LEVEL || 'error');
  return {
    createDatabase: db.createDatabase,
    GeneralHarness: harness.GeneralHarness,
    AgentWorkspace: workspace.AgentWorkspace,
    createBudgetFromTask: types.createBudgetFromTask,
    emptyWisdom: types.emptyWisdom,
  };
}

/// A model that speaks the OpenAI chat-completions dialect. Anything that
/// speaks it works: Ollama's /v1 shim, LM Studio, OpenAI, a gateway.
function openAiModel() {
  const base = (process.env.AUTOMATON_LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const key = process.env.AUTOMATON_LLM_API_KEY || '';
  const model = process.env.AUTOMATON_LLM_MODEL || 'gpt-4o-mini';
  return {
    base,
    model,
    async chat({ messages, tools, maxTokens }) {
      const body = { model, messages, stream: false };
      if (maxTokens) body.max_tokens = maxTokens;
      if (tools && tools.length) {
        body.tools = tools;
        body.tool_choice = 'auto';
      }
      const headers = { 'Content-Type': 'application/json' };
      if (key) headers.Authorization = 'Bearer ' + key;
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`the model answered HTTP ${res.status}: ${text.slice(0, 300)}`);
      }
      const json = await res.json();
      const message = (json.choices && json.choices[0] && json.choices[0].message) || {};
      const toolCalls = (message.tool_calls || []).map((t) => ({
        id: t.id,
        type: 'function',
        function: { name: t.function.name, arguments: t.function.arguments },
      }));
      return { content: message.content || '', toolCalls };
    },
  };
}

/// The Conway client is deliberately unreachable: ClipForge runs the harness
/// locally, so every tool falls back to the local shell and the local disk.
function offlineConway() {
  const unreachable = () => {
    throw new Error('the Conway Cloud client is not configured in ClipForge');
  };
  return { exec: unreachable, writeFile: unreachable, readFile: unreachable };
}

function identityAndConfig(model) {
  const zero = '0x0000000000000000000000000000000000000000';
  const identity = {
    name: process.env.AUTOMATON_NAME || 'clipforge-automaton',
    address: zero,
    account: null,
    creatorAddress: zero,
    sandboxId: process.env.AUTOMATON_SANDBOX_ID || 'clipforge',
    apiKey: '',
    createdAt: new Date().toISOString(),
    chainType: 'evm',
    chainIdentity: { address: zero, chainType: 'evm' },
  };
  const config = {
    name: identity.name,
    conwayApiUrl: process.env.AUTOMATON_CONWAY_API_URL || 'http://127.0.0.1:9',
    conwayApiKey: '',
    inferenceModel: model.model,
    maxTokensPerTurn: 2048,
    heartbeatConfigPath: path.join(HOME, 'heartbeat.yml'),
    dbPath: path.join(HOME, 'state.db'),
    logLevel: process.env.AUTOMATON_LOG_LEVEL || 'error',
    quiet: true,
    version: '0.2.1',
    skillsDir: path.join(HOME, 'skills'),
    maxChildren: 0,
    walletAddress: zero,
  };
  return { identity, config };
}

async function status() {
  const auto = await loadAutomaton();
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const db = auto.createDatabase(path.join(HOME, 'state.db'));
  const model = openAiModel();
  const { identity, config } = identityAndConfig(model);
  const body = {
    ok: true,
    installed: true,
    root: ROOT,
    home: HOME,
    name: identity.name,
    model: model.model,
    modelConfigured: !!process.env.AUTOMATON_LLM_API_KEY || /localhost|127\.0\.0\.1/.test(model.base),
    state: db.getAgentState(),
    turns: db.getTurnCount(),
    tools: db.getInstalledTools().length,
    skills: db.getSkills(true).length,
    children: db.getChildren().length,
  };
  db.close();
  return body;
}

async function runTask(prompt) {
  const auto = await loadAutomaton();
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const db = auto.createDatabase(path.join(HOME, 'state.db'));
  const model = openAiModel();
  const { identity, config } = identityAndConfig(model);

  const goalId = 'clipforge_' + Date.now().toString(36);
  const workspaceRoot = path.join(HOME, 'workspace', goalId);
  fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });

  const task = {
    id: 'task_' + goalId,
    parentId: null,
    goalId,
    title: prompt.slice(0, 80),
    description: prompt,
    status: 'pending',
    assignedTo: null,
    agentRole: 'generalist',
    priority: 0,
    dependencies: [],
    result: null,
    metadata: {
      estimatedCostCents: 1,
      actualCostCents: 0,
      maxRetries: 1,
      retryCount: 0,
      timeoutMs: TIMEOUT_MS,
      createdAt: new Date().toISOString(),
      startedAt: null,
      completedAt: null,
    },
  };

  const harness = new auto.GeneralHarness();
  const ctx = {
    workspaceRoot,
    allowedEditRoot: workspaceRoot,
    workspace: new auto.AgentWorkspace(goalId, workspaceRoot),
    identity,
    config,
    db: db.raw,
    conway: offlineConway(),
    inference: model,
    budget: auto.createBudgetFromTask(task),
    wisdom: auto.emptyWisdom(),
    abortSignal: new AbortController().signal,
    goalId,
  };

  const started = Date.now();
  try {
    await harness.initialize(task, ctx);
    const result = await harness.execute();
    return {
      ok: result.success,
      output: result.output,
      artifacts: result.artifacts,
      turns: ctx.budget.turnsUsed,
      durationMs: Date.now() - started,
      workspace: workspaceRoot,
    };
  } finally {
    db.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const promptIndex = args.indexOf('--prompt');
  capturing = true;
  try {
    if (args.includes('--status')) {
      const body = await status();
      capturing = false;
      emit(body);
      return;
    }
    if (promptIndex >= 0) {
      const prompt = args[promptIndex + 1] || '';
      if (!prompt.trim()) {
        capturing = false;
        fail(3, 'the prompt was empty');
      }
      const result = await runTask(prompt);
      capturing = false;
      emit(result);
      process.exit(result.ok ? 0 : 3);
    }
    capturing = false;
    fail(3, 'usage: run.mjs --status | --prompt "..."');
  } catch (error) {
    capturing = false;
    fail(3, error && error.message ? error.message : String(error));
  }
}

main();
