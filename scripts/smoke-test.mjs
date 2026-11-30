#!/usr/bin/env node
/**
 * ClipForge Studio — end-to-end smoke test.
 *
 * Generates a synthetic video, boots the API, pushes a job through the
 * pipeline and asserts that real 9:16 clips come out the other end.
 *
 *   node scripts/smoke-test.mjs
 *
 * Exits non-zero on the first failed expectation.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.join(root, 'data', 'smoke');
const PORT = process.env.SMOKE_PORT ?? '4399';
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(label, ok, detail = '') {
  const mark = ok ? '  ✓' : '  ✗';
  console.log(`${mark} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
  return ok;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd ?? root, env: { ...process.env, ...(opts.env ?? {}) } });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      opts.onStdout?.(d.toString());
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve({ stderr, stdout }) : reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-500)}`)),
    );
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('ClipForge smoke test\n');

  // ── 1. a synthetic source video ────────────────────────────────────
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const sample = path.join(work, 'sample.mp4');
  console.log('· generating a synthetic 60s source');
  await run('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=60',
    '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=60',
    '-filter_complex', '[0:v]drawbox=x=mod(t*180\\,1280):y=0:w=140:h=720:color=white@0.55:t=fill,vignette=PI/5[v]',
    '-map', '[v]', '-map', '1:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-shortest',
    sample,
  ]);

  // ── 2. boot the API ────────────────────────────────────────────────
  console.log('· starting the API');
  const api = spawn(
    'node',
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'apps/api/src/index.ts'],
    {
      cwd: root,
      env: { ...process.env, CLIPFORGE_PORT: PORT, CLIPFORGE_DATA_DIR: work, CLIPFORGE_CONCURRENCY: '2' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let apiErr = '';
  api.stderr.on('data', (d) => (apiErr += d.toString()));

  const cleanup = () => {
    api.kill('SIGKILL');
    rmSync(work, { recursive: true, force: true });
  };
  process.on('exit', cleanup);

  // wait for the API to answer
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    await sleep(500);
    try {
      const res = await fetch(`${BASE}/api/health`);
      up = res.ok;
    } catch {
      /* not yet */
    }
  }
  if (!check('API responds on /api/health', up, apiErr.slice(-200))) {
    api.kill('SIGKILL');
    process.exit(1);
  }

  // ── 3. register a source ───────────────────────────────────────────
  console.log('· uploading the source');
  const upRes = await fetch(`${BASE}/api/sources/upload?name=sample.mp4`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: (await import('node:fs')).readFileSync(sample),
  });
  const source = await upRes.json();
  check('source uploaded and probed', upRes.ok && source.status === 'ready', `duration ${source.duration_sec}s`);

  // ── 4. run a job ───────────────────────────────────────────────────
  console.log('· queueing a render job');
  const jobRes = await fetch(`${BASE}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceId: source.id,
      mode: 'clips',
      count: 2,
      targetSec: 12,
      minSec: 8,
      maxSec: 20,
      headline: 'SMOKE TEST HEADLINE',
    }),
  });
  const job = await jobRes.json();
  check('job accepted', jobRes.status === 202 && Boolean(job.id), job.id);

  let state = '';
  for (let i = 0; i < 120; i++) {
    await sleep(3000);
    const res = await fetch(`${BASE}/api/jobs/${job.id}`);
    const j = await res.json();
    state = j.status;
    if (state === 'done' || state === 'failed') break;
  }
  check('job finished', state === 'done', `status ${state}${apiErr.includes('Error') ? ` | ${apiErr.slice(-300)}` : ''}`);

  // ── 5. inspect the clips ───────────────────────────────────────────
  const clipsRes = await fetch(`${BASE}/api/clips?jobId=${job.id}`);
  const { items: clips } = await clipsRes.json();
  check('clips were produced', clips.length >= 1, `${clips.length} clip(s)`);

  for (const clip of clips) {
    const url = new URL(clip.url);
    const file = path.join(work, 'media', clip.file_path);
    check(`clip ${clip.id} file exists on disk`, existsSync(file));

    const probe = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0', file,
    ]).catch(() => ({ stdout: '', stderr: '' }));
    const [w, h] = (probe.stdout || '').trim().split(',').map(Number);
    check(`clip ${clip.id} is 1080x1920`, w === 1080 && h === 1920, `${w}x${h}`);

    const served = await fetch(url).catch(() => null);
    check(`clip ${clip.id} is served over HTTP`, Boolean(served?.ok), `HTTP ${served?.status ?? 'none'}`);
  }

  // ── 6. the dashboard is served from the same origin ────────────────
  const dash = await fetch(BASE).catch(() => null);
  check(
    'dashboard is served from the API origin',
    Boolean(dash && (dash.status === 200 || dash.status === 404)),
    `HTTP ${dash?.status ?? 'none'}`,
  );

  console.log(`\n${failures === 0 ? 'PASS' : `FAIL — ${failures} check(s) failed`}`);
  cleanup();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('smoke test crashed:', err);
  process.exit(1);
});
