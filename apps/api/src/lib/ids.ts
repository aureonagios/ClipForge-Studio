import { randomBytes, randomUUID } from 'node:crypto';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** Short, sortable-ish, URL-safe id. */
export function newId(prefix: string): string {
  const bytes = randomBytes(9);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return `${prefix}_${out}`;
}

export function newToken(): string {
  return randomUUID().replace(/-/g, '') + randomBytes(8).toString('hex');
}

export function nowIso(): string {
  return new Date().toISOString();
}
