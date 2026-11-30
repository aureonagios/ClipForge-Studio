import { Router } from 'express';
import { z } from 'zod';
import { all, get, run as dbRun } from '../db/index.ts';
import { newId, nowIso } from '../lib/ids.ts';
import { scheduleJob } from '../queue/index.ts';

export const jobsRouter = Router();

export interface JobRow {
  id: string;
  source_id: string;
  status: string;
  mode: string;
  params: string;
  progress: number;
  stage: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const createSchema = z.object({
  sourceId: z.string().min(1),
  mode: z.enum(['clips', 'long', 'both']).default('clips'),
  count: z.number().int().min(1).max(10).optional(),
  targetSec: z.number().min(8).max(180).optional(),
  minSec: z.number().min(5).max(120).optional(),
  maxSec: z.number().min(10).max(300).optional(),
  aspect: z.enum(['9:16', '4:5', '1:1', '16:9']).optional(),
  engine: z.enum(['auto', 'ffmpeg', 'digiclip']).optional(),
  headline: z.string().max(120).optional(),
  progressBar: z.boolean().optional(),
  fit: z.enum(['blur', 'crop']).optional(),
  subtitleFile: z.string().nullable().optional(),
  generateLong: z.boolean().optional(),
  publishTargets: z
    .array(
      z.object({
        provider: z.string().min(1),
        integrationId: z.string().min(1),
        account: z.string().optional(),
      }),
    )
    .optional(),
});

jobsRouter.get('/', (_req, res) => {
  const rows = all<JobRow>('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 200');
  res.json({ items: rows });
});

jobsRouter.get('/:id', (req, res) => {
  const job = get<JobRow>('SELECT * FROM jobs WHERE id = ?', req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  const clips = all('SELECT * FROM clips WHERE job_id = ? ORDER BY created_at', req.params.id);
  res.json({ ...job, clips });
});

jobsRouter.post('/', (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'invalid body', detail: parsed.error.flatten() });
  }
  const body = parsed.data;

  const source = get<{ id: string; status: string }>(
    'SELECT id, status FROM sources WHERE id = ?',
    body.sourceId,
  );
  if (!source) return res.status(404).json({ error: 'source not found' });
  if (source.status !== 'ready') {
    return res.status(409).json({ error: `source is ${source.status}, not ready` });
  }

  const id = newId('job');
  const now = nowIso();
  dbRun(
    `INSERT INTO jobs (id, source_id, status, mode, params, progress, stage, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    id,
    body.sourceId,
    'queued',
    body.mode,
    JSON.stringify(body),
    0,
    'queued',
    now,
    now,
  );

  scheduleJob(id);
  res.status(202).json(get<JobRow>('SELECT * FROM jobs WHERE id = ?', id));
});

jobsRouter.post('/:id/cancel', (req, res) => {
  const job = get<JobRow>('SELECT * FROM jobs WHERE id = ?', req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  if (!['queued', 'running'].includes(job.status)) {
    return res.status(409).json({ error: `job is ${job.status}` });
  }
  dbRun(
    "UPDATE jobs SET status = 'cancelled', stage = 'cancelled', updated_at = ? WHERE id = ?",
    nowIso(),
    req.params.id,
  );
  res.json({ ok: true });
});
