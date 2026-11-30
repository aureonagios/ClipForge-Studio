import { Router } from 'express';
import { config } from '../config.ts';
import { listEngines } from '../engines/index.ts';
import { queue } from '../queue/index.ts';
import { all, get } from '../db/index.ts';

export const healthRouter = Router();

healthRouter.get('/health', async (_req, res) => {
  res.json({
    ok: true,
    service: 'clipforge-studio',
    version: '1.0.0',
    uptimeSec: Math.round(process.uptime()),
    now: new Date().toISOString(),
  });
});

healthRouter.get('/status', async (_req, res) => {
  const [engines, jobs, pending] = await Promise.all([
    listEngines(),
    all<{ status: string; n: number }>(
      'SELECT status, COUNT(*) as n FROM jobs GROUP BY status',
    ),
    Promise.resolve(queue.stats),
  ]);

  res.json({
    ok: true,
    engines,
    queue: pending,
    jobs: Object.fromEntries(jobs.map((j) => [j.status, j.n])),
    mediaDir: config.paths.media,
    db: get<{ n: number }>('SELECT COUNT(*) as n FROM clips')?.n ?? 0,
  });
});
