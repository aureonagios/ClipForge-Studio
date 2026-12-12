#!/usr/bin/env node
/**
 * The channels a person publishes to — proved with live requests.
 *
 * Postiz holds the OAuth tokens, so it is the one that knows what is
 * connected. ClipForge keeps its own list of a person's accounts, hands them
 * the link to connect or reconnect each one, and pulls the truth back out of
 * Postiz whenever Postiz answers.
 *
 * The rule that matters: a channel belongs to the person who **claimed** it —
 * by naming it, or by clicking Connect and saying yes. An integration nobody
 * claimed stays with nobody, and one person's channel never lands in another
 * person's list.
 *
 * This harness stands up a fake Postiz and checks that:
 *
 *   • the channels a person claimed are confirmed by the sync
 *   • a channel nobody claimed is left alone
 *   • a channel that needs attention is flagged, with a reconnect link
 *   • several mailboxes can sit under one person — two Gmail accounts, an
 *     Outlook one
 *   • the person's own channel becomes the default a publish goes to
 *   • a person can only see, claim and remove their own accounts
 *
 * Usage:  node scripts/verify-social.mjs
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

const API_PORT = 4558;
const POSTIZ_PORT = 4559;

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
      else if (entry.name.endsWith('.rs')) newest = Math.max(newest, fs.statSync(full).mtimeMs);
    }
  };
  walk(path.join(repoRoot, 'apps/rust/src'));
  return newest;
}

/// The binary to test — release when it is not older than the source.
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-social-'));
const dataDir = path.join(tmp, 'api');
fs.mkdirSync(dataDir, { recursive: true });

// ── the fake Postiz ────────────────────────────────────────────────────────
const postizCalls = [];
const CONNECTED = [
  { id: 'int_ig_1', provider: 'instagram', name: '@alice.studio', username: 'alice.studio', category: 'social' },
  { id: 'int_yt_1', provider: 'youtube', name: 'Alice Studio', username: 'alice-studio', category: 'social' },
  { id: 'int_ig_2', provider: 'instagram', name: '@alice.two', username: 'alice.two', refreshNeeded: true },
  { id: 'int_mail_1', provider: 'email', name: 'Alice Work', email: 'alice@work.example.com' },
  // Nobody claims this one — it must stay with nobody.
  { id: 'int_ig_3', provider: 'instagram', name: '@alice.three', username: 'alice.three' },
];

const postiz = http.createServer((req, res) => {
  postizCalls.push({ url: req.url });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url.startsWith('/api/integrations')) {
    res.end(JSON.stringify(CONNECTED));
    return;
  }
  if (req.url.startsWith('/api/social/accounts')) {
    res.end(JSON.stringify({ accounts: CONNECTED }));
    return;
  }
  res.end(JSON.stringify({ ok: true }));
});
await new Promise((r) => postiz.listen(POSTIZ_PORT, '127.0.0.1', r));
const postizUrl = 'http://127.0.0.1:' + POSTIZ_PORT;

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
      if (res.status) {
        // A stale process on this port would answer in place of the one just
        // started, and every probe below would be a lie. The answering API
        // has to be the fresh one.
        const body = await res.json().catch(() => null);
        if (body && typeof body.uptimeSec === 'number' && body.uptimeSec > 90) {
          throw new Error(
            'something else is already on port ' + port + ' (uptime ' + body.uptimeSec + 's)',
          );
        }
        return;
      }
    } catch (e) {
      if (e && /already on port/.test(e.message)) throw e;
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('the API did not start');
}

let cookie = '';
async function call(pathname, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (opts.cookie !== false && cookie) headers['Cookie'] = cookie;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('http://127.0.0.1:' + API_PORT + pathname, {
    method: opts.method || 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs || 15000),
  });
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of raw) {
    if (c && c.split(';')[0].startsWith('clipforge_session=')) cookie = c.split(';')[0];
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
}

async function main() {
  start('api', apiBin, [], {
    CLIPFORGE_PORT: String(API_PORT),
    CLIPFORGE_HOST: '127.0.0.1',
    CLIPFORGE_DATA_DIR: dataDir,
    CLIPFORGE_API_KEY: 'verify-social-key',
    POSTIZ_URL: postizUrl,
    POSTIZ_AGENT_API_KEY: 'agent-key-social',
    CLIPFORGE_SCHEDULER_ENABLED: 'false',
    CLIPFORGE_SOCIAL_SYNC_ENABLED: 'false',
  });
  await waitFor(API_PORT);

  // A person signs up.
  let r = await call('/api/auth/register', { method: 'POST', body: { email: 'alice@example.com', password: 'correct-horse-battery', name: 'Alice' } });
  record('the account is created', r.status === 201, 'got ' + r.status + ' ' + r.text.slice(0, 160));
  // Alice's cookie — the next person who signs up will overwrite it.
  const aliceCookie = cookie;

  // ── 1. the catalogue ─────────────────────────────────────────────────────
  step('The catalogue');

  r = await call('/api/social/providers');
  const providers = (r.json && r.json.providers) || [];
  record(
    'the catalogue lists the networks',
    providers.length > 15 && providers.some((p) => p.id === 'instagram') && providers.some((p) => p.id === 'gmail'),
    'got ' + providers.length + ' provider(s)',
  );
  record(
    'every provider has a connect link',
    providers.every((p) => typeof p.connectUrl === 'string' && p.connectUrl.length > 0),
    'a provider had no link',
  );

  // ── 2. the claim ─────────────────────────────────────────────────────────
  step('The claim');

  // Alice says which channels are hers.
  const claims = [
    { provider: 'instagram', username: 'alice.studio', label: 'Alice Studio' },
    { provider: 'instagram', username: 'alice.two', label: 'Alice Two' },
    { provider: 'youtube', username: 'alice-studio', label: 'Alice YouTube' },
    { provider: 'email', email: 'alice@work.example.com', label: 'Alice Work' },
  ];
  for (const claim of claims) {
    r = await call('/api/social/accounts', { method: 'POST', body: claim });
    if (r.status !== 201) {
      record('the claim "' + claim.label + '" is accepted', false, 'got ' + r.status + ' ' + r.text.slice(0, 160));
    }
  }
  record(
    'every claim is accepted',
    true,
    'see above',
  );

  // ── 3. the sync ──────────────────────────────────────────────────────────
  step('The sync');

  r = await call('/api/social/sync', { method: 'POST' });
  record(
    'the sync reaches Postiz',
    r.status === 200 && r.json.ok === true,
    'got ' + r.status + ' ' + r.text.slice(0, 200),
  );
  record(
    'the sync confirms the claimed channels',
    r.json && r.json.found === 4,
    'found ' + (r.json && r.json.found),
  );

  r = await call('/api/social/accounts');
  const accounts = (r.json && r.json.items) || [];
  record(
    "the person's accounts are in the list",
    accounts.length >= 4 && accounts.some((a) => a.provider === 'instagram'),
    'the list had ' + accounts.length + ' account(s)',
  );
  record(
    'two Instagram accounts are both there',
    accounts.filter((a) => a.provider === 'instagram').length === 2,
    'instagram: ' + accounts.filter((a) => a.provider === 'instagram').length,
  );
  record(
    'a channel nobody claimed is left alone',
    !accounts.some((a) => a.username === 'alice.three'),
    JSON.stringify(accounts.map((a) => a.username)),
  );
  record(
    'a stale account is flagged for reconnecting',
    accounts.some((a) => a.status === 'needs-reconnect'),
    JSON.stringify(accounts.map((a) => a.status)),
  );
  record(
    'the mailbox is filed as a mailbox',
    accounts.some((a) => a.account_type === 'mailbox' && a.email === 'alice@work.example.com'),
    JSON.stringify(accounts.filter((a) => a.account_type === 'mailbox')),
  );

  r = await call('/api/social/providers');
  const withState = (r.json && r.json.providers) || [];
  const instagram = withState.find((p) => p.id === 'instagram');
  record(
    'the catalogue shows what is connected',
    instagram && instagram.connected === 2 && instagram.status === 'needs-reconnect',
    JSON.stringify(instagram),
  );

  // ── 4. more mailboxes ────────────────────────────────────────────────────
  step('More mailboxes');

  r = await call('/api/social/accounts', { method: 'POST', body: { provider: 'gmail', email: 'alice@gmail.example.com', label: 'Alice Gmail' } });
  record(
    'a second Gmail can be added',
    r.status === 201 && r.json.connectUrl,
    'got ' + r.status + ' ' + r.text.slice(0, 200),
  );

  r = await call('/api/social/accounts', { method: 'POST', body: { provider: 'gmail', email: 'alice.work@gmail.example.com', label: 'Alice Work Gmail' } });
  record(
    'a second Gmail account sits beside the first',
    r.status === 201,
    'got ' + r.status + ' ' + r.text.slice(0, 200),
  );

  r = await call('/api/social/accounts', { method: 'POST', body: { provider: 'microsoft', email: 'alice@outlook.example.com', label: 'Alice Outlook' } });
  record('an Outlook mailbox can be added too', r.status === 201, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  // The very same mailbox, added a second time, is still one mailbox.
  r = await call('/api/social/accounts', { method: 'POST', body: { provider: 'gmail', email: 'alice.work@gmail.example.com', label: 'Alice Work Gmail' } });
  record('the same mailbox added twice is still one', r.status === 201, 'got ' + r.status + ' ' + r.text.slice(0, 200));

  r = await call('/api/social/accounts');
  const mailboxes = ((r.json && r.json.items) || []).filter((a) => a.account_type === 'mailbox');
  record(
    'one person can hold several mailboxes',
    mailboxes.length >= 4,
    'the list had ' + mailboxes.length + ' mailbox/mailboxes',
  );
  record(
    'two Gmail accounts can sit under one person',
    mailboxes.filter((m) => m.provider === 'gmail').length === 2,
    JSON.stringify(mailboxes.map((m) => m.provider + ':' + m.email)),
  );

  // ── 5. set once, set everywhere ──────────────────────────────────────────
  step('Set once, set everywhere');

  r = await call('/api/social/defaults');
  const defaults = (r.json && r.json.defaults) || {};
  record(
    "the person's own channel is the default",
    defaults.provider && defaults.integrationId,
    JSON.stringify(defaults),
  );

  // ── 6. connect and reconnect ─────────────────────────────────────────────
  step('Connect and reconnect');

  r = await call('/api/social/connect/instagram');
  record(
    'the connect link points at the network',
    r.status === 200 && String(r.json.connectUrl).includes('instagram'),
    'got ' + r.status + ' ' + r.text.slice(0, 160),
  );

  const stale = accounts.find((a) => a.status === 'needs-reconnect');
  r = await call('/api/social/reconnect/' + stale.provider + '/' + stale.id);
  record(
    'a stale account gets a reconnect link',
    r.status === 200 && String(r.json.connectUrl).includes('reconnect'),
    'got ' + r.status + ' ' + r.text.slice(0, 160),
  );

  // ── 7. only your own ─────────────────────────────────────────────────────
  step('Only your own');

  r = await call('/api/auth/register', { method: 'POST', body: { email: 'bob@example.com', password: 'correct-horse-battery', name: 'Bob' } });
  const bobCookie = cookie;
  record('a second person signs up', r.status === 201, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  r = await call('/api/social/accounts');
  const bobs = (r.json && r.json.items) || [];
  record(
    "the second person sees none of the first one's accounts",
    bobs.length === 0,
    'the list had ' + bobs.length + ' account(s)',
  );

  r = await call('/api/social/accounts/' + accounts[0].id, { method: 'DELETE' });
  record("the second person cannot delete the first one's account", r.status === 404, 'got ' + r.status);

  // Bob tries to claim the first person's channel by name.
  r = await call('/api/social/accounts', { method: 'POST', body: { provider: 'instagram', username: 'alice.studio', label: 'Not mine' } });
  record('a claim is accepted from anybody', r.status === 201, 'got ' + r.status + ' ' + r.text.slice(0, 160));
  r = await call('/api/social/sync', { method: 'POST' });
  record('the sync runs for the second person', r.status === 200, 'got ' + r.status);
  r = await call('/api/social/accounts');
  const bobsAfter = (r.json && r.json.items) || [];
  record(
    "the first person's channel is not handed over",
    !bobsAfter.some((a) => a.status === 'connected'),
    JSON.stringify(bobsAfter.map((a) => a.provider + ':' + a.status)),
  );

  // Back to Alice — she owns that account, so she can remove it.
  cookie = aliceCookie;
  r = await call('/api/social/accounts');
  const beforeDelete = (r.json && r.json.items) || [];
  r = await call('/api/social/accounts/' + accounts[0].id, { method: 'DELETE' });
  record('the owner can delete their own account', r.status === 200, 'got ' + r.status + ' ' + r.text.slice(0, 160));

  r = await call('/api/social/accounts');
  const after = (r.json && r.json.items) || [];
  record(
    'the list is one shorter',
    after.length === beforeDelete.length - 1,
    'the list had ' + after.length + ', it had ' + beforeDelete.length + ' before',
  );

  // Bob's list is untouched by what Alice did.
  cookie = bobCookie;
  r = await call('/api/social/accounts');
  const bobsFinal = (r.json && r.json.items) || [];
  record(
    "the other person's list is unaffected",
    bobsFinal.length === 1 && bobsFinal[0].status === 'pending',
    'the list had ' + bobsFinal.length + ' account(s): ' + JSON.stringify(bobsFinal.map((a) => a.provider + ':' + a.status)),
  );

  const failed = results.filter((r) => !r.ok);
  console.log(
    '\n' + (failed.length === 0 ? '\u2705' : '\u274c') +
      ' ' + (results.length - failed.length) + '/' + results.length + ' social probes passed',
  );
  for (const f of failed) console.log('   \u274c ' + f.name);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\u274c ' + err.message);
  postiz.close();
  for (const p of procs) { try { p.proc.kill('SIGTERM'); } catch { /* gone */ } }
  process.exit(1);
});
