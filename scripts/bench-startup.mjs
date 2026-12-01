#!/usr/bin/env node
/**
 * Cold-start measurement: time from process exec to the first successful
 * /api/health response.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';

const c = {
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

async function waitHealthy(base, timeoutMs) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return performance.now() - t0;
    } catch {}
    await new Promise((r) => setTimeout(r, 5));
  }
  return null;
}

async function main() {
  console.log(c.bold('\ncold start — process exec → first healthy HTTP response\n'));

  // ---- Rust ---------------------------------------------------------------
  const bin = '/workspace/rust-probe/target/release/clipforge-probe';
  if (fs.existsSync(bin)) {
    const t0 = performance.now();
    const child = spawn(bin, [], {
      env: {
        ...process.env,
        PROBE_DB: '/tmp/probe.db',
        PROBE_MEDIA: '/workspace/ClipForge-Studio/data/media',
        PROBE_PUBLIC: '/workspace/ClipForge-Studio/apps/dashboard/dist',
        PROBE_PUBLIC_URL: 'http://127.0.0.1:4319',
        PROBE_PORT: '4319',
      },
      stdio: 'ignore',
    });
    const ms = await waitHealthy('http://127.0.0.1:4319', 20000);
    console.log(`  ${'rust probe'.padEnd(26)} ${ms === null ? 'failed' : c.green(ms.toFixed(0).padStart(6) + ' ms')}`);
    child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 800));
  } else {
    console.log(`  ${'rust probe'.padEnd(26)} ${c.dim('binary not built')}`);
  }

  // ---- Node ---------------------------------------------------------------
  try {
    execFileSync('pkill', ['-f', 'apps/api/src/index.ts']);
  } catch {}
  await new Promise((r) => setTimeout(r, 1200));

  const t0 = performance.now();
  const child = spawn(
    'node',
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'apps/api/src/index.ts'],
    {
      cwd: '/workspace/ClipForge-Studio',
      env: { ...process.env, CLIPFORGE_PORT: '4318' },
      stdio: 'ignore',
    },
  );
  const ms = await waitHealthy('http://127.0.0.1:4318', 30000);
  console.log(`  ${'node api'.padEnd(26)} ${ms === null ? 'failed' : c.green(ms.toFixed(0).padStart(6) + ' ms')}`);
  console.log(
    c.dim('\n  note: the node figure runs TypeScript straight from source (--experimental-strip-types),'),
  );
  console.log(c.dim('  which is what the dev setup does. A compiled build starts a little faster.\n'));
}

await main();
