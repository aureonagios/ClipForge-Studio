import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { SCHEMA_SQL } from './schema.ts';

export type Row = Record<string, unknown>;

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (db) return db;
  fs.mkdirSync(config.paths.data, { recursive: true });
  db = new DatabaseSync(config.paths.db);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

export function all<T = Row>(sql: string, ...params: unknown[]): T[] {
  return getDb().prepare(sql).all(...(params as never[])) as T[];
}

export function get<T = Row>(sql: string, ...params: unknown[]): T | undefined {
  return getDb().prepare(sql).get(...(params as never[])) as T | undefined;
}

export function run(sql: string, ...params: unknown[]): void {
  getDb().prepare(sql).run(...(params as never[]));
}

/** Run `fn` inside a transaction. Rolls back on throw. */
export function tx<T>(fn: () => T): T {
  const d = getDb();
  d.exec('BEGIN');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

export function ensureDirs(): void {
  for (const p of [config.paths.data, config.paths.media, config.paths.jobs, config.paths.uploads]) {
    fs.mkdirSync(p, { recursive: true });
  }
}

/** Read a JSON column that may be absent or malformed. */
export function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Absolute path of a file stored relative to the media root. */
export function mediaPath(rel: string | null | undefined): string | null {
  if (!rel) return null;
  return path.isAbsolute(rel) ? rel : path.join(config.paths.media, rel);
}
