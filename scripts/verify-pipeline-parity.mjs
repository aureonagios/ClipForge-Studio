#!/usr/bin/env node
/**
 * Prove that the Rust API and the Node API pick the *same* moments and
 * render the *same* clips.
 *
 * The read/write parity test proves the two servers answer the same
 * questions identically. This one proves they do the same *work*: the same
 * source file goes in, and the selected moments, scores, copy and rendered
 * file sizes have to come out the same.
 *
 * Usage:  node scripts/verify-pipeline-parity.mjs [path/to/video.mp4]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const NODE_PORT = 4428;
const RUST_PORT = 4429;

const media =
  process.argv[2] || path.join(repoRoot, '..', 'testmedia', 'sample_stream.mp4');
if (!fs.existsSync(media)) {
  console.error(`❌ no test media at ${media}`);
  process.exit(1);
}

const log = (...m) => console.log('  ', ...m);
const step = (m) => console.log(`\n▶ ${m}`);

// ── two data directories ────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-pipeline-'));
const nodeDir = path.join(tmp, 'node');
const rustDir = path.join(tmp, 'rust');
fs.mkdirSync(nodeDir, { recursive: true });
fs.mkdirSync(rustDir, { recursive: true });

const rustBin = [
  process.env.CLIPFORGE_API_BIN,
  path.join(repoRoot, 'apps/rust/target/release/clipforge-api'),
  path.join(repoRoot, 'apps/rust/target/debug/clipforge-api'),
].filter(Boolean).find((p) => fs.existsSync(p));
if (!rustBin) {
  console.error('❌ the Rust API is not built — run `npm run wf:build`');
  process.exit(1);
}

const servers = [];
function start(name, cmd, args, env) {
  const proc = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout.on('data', (d) => (out += d.toString()));
  proc.stderr.on('data', (d) => (out += d.toString()));
  servers.push({ name, proc, log: () => out });
}

start(
  'node',
  'node',
  ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'apps/api/src/index.ts'],
  { CLIPFORGE_PORT: String(NODE_PORT), CLIPFORGE_DATA_DIR: nodeDir },
);
start('rust', rustBin, [], {
  CLIPFORGE_PORT: String(RUST_PORT),
  CLIPFORGE_DATA_DIR: rustDir,
});

async function waitFor(base, name, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const s of servers) {
      if (s.proc.exitCode !== null) {
        throw new Error(`${name} exited early (${s.proc.exitCode}):\n${s.log()}`);
      }
    }
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${name} did not become healthy`);
}

/** Upload the sample and run one job through an API, returning the clips. */
async function runJob(base, label) {
  const bytes = fs.readFileSync(media);

  const upload = await fetch(`${base}/api/sources/upload?name=${path.basename(media)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });
  const source = await upload.json();
  if (!upload.ok) throw new Error(`${label}: upload failed ${upload.status} ${JSON.stringify(source)}`);

  const created = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceId: source.id, mode: 'clips', count: 1 }),
  });
  const job = await created.json();
  if (created.status !== 202) throw new Error(`${label}: job not accepted ${JSON.stringify(job)}`);

  const started = Date.now();
  let last = null;
  while (Date.now() - started < 600_000) {
    const res = await fetch(`${base}/api/jobs/${job.id}`);
    last = await res.json();
    if (last.status === 'done' || last.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const elapsed = Date.now() - started;
  return { job: last, elapsed, dir: path.join(base === `http://127.0.0.1:${NODE_PORT}` ? nodeDir : rustDir, 'media') };
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? '✅' : '❌'} ${name}${ok ? '' : `\n     ${detail}`}`);
}

function clipFiles(dir, jobId) {
  const out = [];
  const jobDir = path.join(dir, jobId);
  if (!fs.existsSync(jobDir)) return out;
  for (const f of fs.readdirSync(jobDir)) {
    if (f.endsWith('.mp4')) out.push({ name: f, bytes: fs.statSync(path.join(jobDir, f)).size });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

let exitCode = 1;
try {
  step('Starting both APIs');
  await waitFor(`http://127.0.0.1:${NODE_PORT}`, 'the Node API');
  await waitFor(`http://127.0.0.1:${RUST_PORT}`, 'the Rust API');

  step('Running the same job through the Node API');
  const node = await runJob(`http://127.0.0.1:${NODE_PORT}`, 'node');
  log(`status ${node.job.status} in ${(node.elapsed / 1000).toFixed(1)}s`);

  step('Running the same job through the Rust API');
  const rust = await runJob(`http://127.0.0.1:${RUST_PORT}`, 'rust');
  log(`status ${rust.job.status} in ${(rust.elapsed / 1000).toFixed(1)}s`);

  step('Comparing the results');
  const nodeClips = node.job.clips ?? [];
  const rustClips = rust.job.clips ?? [];

  record('both runs finished', node.job.status === 'done' && rust.job.status === 'done',
    `node=${node.job.status} (${node.job.error ?? ''}) rust=${rust.job.status} (${rust.job.error ?? ''})`);
  record('the same number of clips', nodeClips.length === rustClips.length,
    `${nodeClips.length} vs ${rustClips.length}`);

  const pick = (c) => ({
    kind: c.kind,
    aspect: c.aspect,
    start_sec: c.start_sec,
    end_sec: c.end_sec,
    duration_sec: c.duration_sec,
    score: c.score,
    hook: c.hook,
    title: c.title,
    caption: c.caption,
    hashtags: c.hashtags,
    engine: c.engine,
  });

  for (let i = 0; i < Math.min(nodeClips.length, rustClips.length); i++) {
    const a = JSON.stringify(pick(nodeClips[i]));
    const b = JSON.stringify(pick(rustClips[i]));
    record(`clip ${i + 1} is identical`, a === b, `\n       node: ${a}\n       rust: ${b}`);
  }

  const nodeFiles = clipFiles(node.dir, node.job.id);
  const rustFiles = clipFiles(rust.dir, rust.job.id);
  record('the same files were produced', nodeFiles.length === rustFiles.length,
    `${nodeFiles.map((f) => f.name).join(',')} vs ${rustFiles.map((f) => f.name).join(',')}`);
  for (let i = 0; i < Math.min(nodeFiles.length, rustFiles.length); i++) {
    const a = nodeFiles[i];
    const b = rustFiles[i];
    const delta = Math.abs(a.bytes - b.bytes) / Math.max(1, a.bytes);
    record(`${a.name} is the same size (±2%)`, delta < 0.02,
      `${a.bytes} vs ${b.bytes} bytes (${(delta * 100).toFixed(2)}%)`);
  }

  log(`node render: ${(node.elapsed / 1000).toFixed(1)}s · rust render: ${(rust.elapsed / 1000).toFixed(1)}s`);

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${failed.length === 0 ? '✅ PASS' : '❌ FAIL'} — ${results.length - failed.length}/${results.length} checks passed`,
  );
  exitCode = failed.length === 0 ? 0 : 1;
} catch (err) {
  console.error(`\n❌ ${err.message}`);
  for (const s of servers) {
    if (s.proc.exitCode !== null) console.error(`\n--- ${s.name} log ---\n${s.log()}`);
  }
  exitCode = 1;
} finally {
  for (const s of servers) s.proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(exitCode);
}
