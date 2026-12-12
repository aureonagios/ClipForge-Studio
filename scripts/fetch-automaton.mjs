#!/usr/bin/env node
/**
 * Fetch and build the Conway Automaton.
 *
 * The automaton is third-party code (MIT, Conway Research). It is not
 * committed to this repository -- it is fetched, built and then treated like
 * any other dependency.
 *
 * Usage:  npm run automaton:fetch
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const target = path.join(repoRoot, 'vendor', 'automaton');
const url = process.env.AUTOMATON_REPO || 'https://github.com/Conway-Research/automaton.git';

function run(command, args, cwd) {
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', shell: false });
  if (res.status !== 0) {
    console.error('\n\u274c ' + command + ' ' + args.join(' ') + ' failed');
    process.exit(res.status || 1);
  }
}

if (fs.existsSync(target) && process.argv.includes('--force')) {
  fs.rmSync(target, { recursive: true, force: true });
}

if (!fs.existsSync(path.join(target, 'package.json'))) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  console.log('\u25b6 cloning ' + url);
  run('git', ['clone', '--depth', '1', url, target]);
} else {
  console.log('\u25b6 already fetched at ' + path.relative(repoRoot, target));
}

console.log('\u25b6 installing its dependencies');
run('npm', ['install', '--no-audit', '--no-fund'], target);

console.log('\u25b6 building');
run('npx', ['tsc'], target);
const cli = path.join(target, 'packages', 'cli', 'tsconfig.json');
if (fs.existsSync(cli)) run('npx', ['tsc', '-p', cli], target);

const built = path.join(target, 'dist', 'index.js');
if (!fs.existsSync(built)) {
  console.error('\u274c the build did not produce ' + built);
  process.exit(1);
}
console.log('\u2705 the automaton is built at ' + path.relative(repoRoot, target));
console.log('   point ClipForge at it with:');
console.log('   CLIPFORGE_AUTOMATON_BRIDGE=' + path.join(repoRoot, 'apps/automaton-bridge/src/run.mjs'));

