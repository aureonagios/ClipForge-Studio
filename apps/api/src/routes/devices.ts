import { Router } from 'express';
import { z } from 'zod';
import { all, get, run as dbRun } from '../db/index.ts';
import { newId, newToken, nowIso } from '../lib/ids.ts';

export const devicesRouter = Router();

export interface DeviceRow {
  id: string;
  name: string;
  platform: string;
  token: string;
  last_seen: string | null;
  created_at: string;
}

const registerSchema = z.object({
  name: z.string().min(1).max(80),
  platform: z.enum(['windows', 'android', 'web', 'macos', 'linux']),
});

/**
 * Devices register here so the dashboard can show which machine is on the
 * queue, and so the desktop / Android clients can poll for work.
 */
devicesRouter.get('/', (_req, res) => {
  const rows = all<DeviceRow>('SELECT * FROM devices ORDER BY created_at DESC');
  res.json({ items: rows.map(({ token, ...rest }) => ({ ...rest, token: undefined })) });
});

devicesRouter.post('/', (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid body', detail: parsed.error.flatten() });

  const id = newId('dev');
  const token = newToken();
  dbRun(
    'INSERT INTO devices (id, name, platform, token, last_seen, created_at) VALUES (?,?,?,?,?,?)',
    id,
    parsed.data.name,
    parsed.data.platform,
    token,
    nowIso(),
    nowIso(),
  );
  res.status(201).json({ id, token, name: parsed.data.name, platform: parsed.data.platform });
});

devicesRouter.post('/:id/heartbeat', (req, res) => {
  const device = get<DeviceRow>('SELECT * FROM devices WHERE id = ?', req.params.id);
  if (!device) return res.status(404).json({ error: 'device not found' });
  dbRun('UPDATE devices SET last_seen = ? WHERE id = ?', nowIso(), req.params.id);
  res.json({ ok: true });
});
