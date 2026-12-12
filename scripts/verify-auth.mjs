#!/usr/bin/env node
/**
 * The accounts — proved with live requests.
 *
 * A studio that has one shared key is not a product; a studio where every
 * person has an account is. This harness checks the whole thing:
 *
 *   • the sign-up page is open on a fresh studio, and the first account
 *     turns the studio into a place with people in it
 *   • the right password signs you in, the wrong one does not
 *   • the session cookie authenticates the whole session
 *   • without a session the API says no — except to the owner, who has the
 *     key
 *   • two people never see each other's rows
 *
 * Usage:  node scripts/verify-auth.mjs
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

const API_PORT = 4538;
const KEY = 'verify-auth-key';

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

/// The binary to test — release when it is not older than the source.
///
/// A stale release binary silently skips every new feature, and the test
/// passes against a build that does not have it. So: release only if it is
/// newer than the newest source file.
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-auth-'));
const dataDir = path.join(tmp, 'api');
fs.mkdirSync(dataDir, { recursive: true });
const seed = path.join(repoRoot, 'data', 'clipforge.db');
if (fs.existsSync(seed)) {
  for (const suffix of ['', '-wal', '-shm']) {
    const from = seed + suffix;
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dataDir, 'clipforge.db' + suffix));
  }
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

async function waitFor(port, timeoutMs = 25000) {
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

/// A tiny cookie jar — one jar per person.
function jar() {
  const jar = { cookie: '' };
  jar.absorb = (res) => {
    const raw = res.headers.getSetCookie
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
    for (const c of raw) {
      if (!c) continue;
      const pair = c.split(';')[0];
      if (pair.startsWith('clipforge_session=') || pair.startsWith('clipforge_key=')) {
        jar.cookie = pair;
      }
    }
  };
  jar.clear = () => { jar.cookie = ''; };
  return jar;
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

  // ── 1. the fresh studio ──────────────────────────────────────────────────
  step('A fresh studio');

  let r = await call('/api/auth/status');
  record(
    'the status is open before anybody signs up',
    r.status === 200 && r.json.mode === 'open' && r.json.required === false,
    'got ' + r.status + ' ' + r.text.slice(0, 160),
  );
  record(
    'the studio offers email sign-in',
    r.json && Array.isArray(r.json.providers) && r.json.providers.some((p) => p.id === 'email'),
    JSON.stringify(r.json && r.json.providers),
  );
  record(
    'Google is not offered when it is not configured',
    r.json && !r.json.providers.some((p) => p.id === 'google'),
    JSON.stringify(r.json && r.json.providers),
  );

  r = await call('/api/auth/google/start');
  record('Google sign-in answers 404 when it is not set up', r.status === 404, 'got ' + r.status);

  // ── 2. the first account ─────────────────────────────────────────────────
  step('The first account');

  const alice = jar();
  r = await call('/api/auth/register', { method: 'POST', body: { email: 'alice@example.com', password: 'correct-horse-battery', name: 'Alice' } });
  alice.absorb(r);
  record(
    'an account can be created',
    r.status === 201 && r.json.user && r.json.user.email === 'alice@example.com',
    'got ' + r.status + ' ' + r.text.slice(0, 200),
  );
  record('the account gets a session cookie', !!alice.cookie, 'no cookie came back');

  r = await call('/api/auth/status', { cookie: alice.cookie });
  record(
    'the studio now needs people to sign in',
    r.json && r.json.mode === 'users' && r.json.required === true,
    'got ' + r.status + ' ' + r.text.slice(0, 200),
  );
  record(
    'the status knows who is signed in',
    r.json && r.json.signedIn === true && r.json.user.email === 'alice@example.com',
    'got ' + r.status + ' ' + r.text.slice(0, 200),
  );

  r = await call('/api/auth/me', { cookie: alice.cookie });
  record(
    'the session knows who it is',
    r.json && r.json.signedIn === true && r.json.user.email === 'alice@example.com',
    'got ' + r.status + ' ' + r.text.slice(0, 160),
  );

  r = await call('/api/auth/register', { method: 'POST', body: { email: 'alice@example.com', password: 'another-password', name: 'Alice again' } });
  record('the same email cannot be taken twice', r.status === 409, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  r = await call('/api/auth/register', { method: 'POST', body: { email: 'short@example.com', password: 'abc', name: 'Short' } });
  record('a short password is refused', r.status === 400, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  r = await call('/api/auth/register', { method: 'POST', body: { email: 'not-an-email', password: 'correct-horse-battery' } });
  record('a bad email is refused', r.status === 400, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  // ── 3. the lock ──────────────────────────────────────────────────────────
  step('The lock');

  r = await call('/api/clips');
  record('a call with no session and no key is 401', r.status === 401, 'got ' + r.status);

  r = await call('/api/clips', { cookie: alice.cookie });
  record('the session opens the studio', r.status === 200, 'got ' + r.status);

  r = await call('/api/clips', { key: KEY });
  record("the owner's key opens it too", r.status === 200, 'got ' + r.status);

  r = await call('/api/clips', { key: 'wrong-key' });
  record('a wrong key is refused', r.status === 401, 'got ' + r.status);

  // ── 4. signing in ────────────────────────────────────────────────────────
  step('Signing in');

  const bob = jar();
  r = await call('/api/auth/signin', { method: 'POST', body: { email: 'alice@example.com', password: 'wrong-password' } });
  record('the wrong password is refused', r.status === 401, 'got ' + r.status + ' ' + r.text.slice(0, 120));

  r = await call('/api/auth/signin', { method: 'POST', body: { email: 'nobody@example.com', password: 'correct-horse-battery' } });
  record('an unknown email is refused the same way', r.status === 401, 'got ' + r.status);

  r = await call('/api/auth/signin', { method: 'POST', body: { email: 'alice@example.com', password: 'correct-horse-battery' } });
  bob.absorb(r);
  record(
    'the right password signs you in',
    r.status === 200 && !!bob.cookie && r.json.user.email === 'alice@example.com',
    'got ' + r.status + ' ' + r.text.slice(0, 160),
  );

  r = await call('/api/auth/logout', { method: 'POST', cookie: bob.cookie });
  record('signing out works', r.status === 200, 'got ' + r.status);

  r = await call('/api/clips', { cookie: bob.cookie });
  record('the old cookie stops working', r.status === 401, 'got ' + r.status);

  // ── 5. two people ────────────────────────────────────────────────────────
  step('Two people in one studio');

  const carol = jar();
  r = await call('/api/auth/register', { method: 'POST', body: { email: 'carol@example.com', password: 'correct-horse-battery', name: 'Carol' } });
  carol.absorb(r);
  record('a second person can sign up', r.status === 201, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  r = await call('/api/agent/tasks', { method: 'POST', cookie: alice.cookie, body: { title: 'alice only', prompt: 'do the thing alice asked for' } });
  record('a person can make a task', r.status === 202, 'got ' + r.status + ' ' + r.text.slice(0, 160));
  const aliceTask = r.json && r.json.id;

  r = await call('/api/agent/tasks', { cookie: alice.cookie });
  const mine = (r.json && r.json.items) || [];
  record(
    "the person sees their own task",
    mine.some((t) => t.id === aliceTask),
    'the list had ' + mine.length + ' task(s)',
  );

  r = await call('/api/agent/tasks', { cookie: carol.cookie });
  const theirs = (r.json && r.json.items) || [];
  record(
    "the other person does not see it",
    !theirs.some((t) => t.id === aliceTask),
    'the other list had ' + theirs.length + ' task(s)',
  );

  r = await call('/api/agent/tasks', { key: KEY });
  const all = (r.json && r.json.items) || [];
  record(
    "the owner's key sees everything",
    all.some((t) => t.id === aliceTask),
    'the list had ' + all.length + ' task(s)',
  );

  const failed = results.filter((r) => !r.ok);
  console.log(
    '\n' + (failed.length === 0 ? '\u2705' : '\u274c') +
      ' ' + (results.length - failed.length) + '/' + results.length + ' account probes passed',
  );
  for (const f of failed) console.log('   \u274c ' + f.name);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\u274c ' + err.message);
  for (const p of procs) { try { p.proc.kill('SIGTERM'); } catch { /* gone */ } }
  process.exit(1);
});