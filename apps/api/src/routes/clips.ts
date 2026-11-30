import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { config } from '../config.ts';
import { all, get, run as dbRun } from '../db/index.ts';
import { clipforgeUrl } from '../integrations/types.ts';

export const clipsRouter = Router();

export interface ClipRow {
  id: string;
  job_id: string;
  source_id: string;
  kind: string;
  aspect: string;
  start_sec: number;
  end_sec: number;
  duration_sec: number;
  score: number;
  hook: string;
  title: string;
  caption: string;
  hashtags: string;
  file_path: string | null;
  thumb_path: string | null;
  srt_path: string | null;
  engine: string;
  published: number;
  meta: string;
  created_at: string;
}

function decorate(c: ClipRow) {
  return {
    ...c,
    hashtags: (() => {
      try {
        return JSON.parse(c.hashtags) as string[];
      } catch {
        return [];
      }
    })(),
    url: c.file_path ? `${clipforgeUrl()}/media/${c.file_path}` : null,
    thumbnailUrl: c.thumb_path ? `${clipforgeUrl()}/media/${c.thumb_path}` : null,
    subtitleUrl: c.srt_path ? `${clipforgeUrl()}/media/${c.srt_path}` : null,
  };
}

clipsRouter.get('/', (req, res) => {
  const { jobId, sourceId, kind } = req.query as Record<string, string | undefined>;
  const where: string[] = [];
  const params: unknown[] = [];
  if (jobId) {
    where.push('job_id = ?');
    params.push(jobId);
  }
  if (sourceId) {
    where.push('source_id = ?');
    params.push(sourceId);
  }
  if (kind) {
    where.push('kind = ?');
    params.push(kind);
  }
  const sql = `SELECT * FROM clips ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 300`;
  res.json({ items: all<ClipRow>(sql, ...params).map(decorate) });
});

clipsRouter.get('/:id', (req, res) => {
  const clip = get<ClipRow>('SELECT * FROM clips WHERE id = ?', req.params.id);
  if (!clip) return res.status(404).json({ error: 'clip not found' });
  res.json(decorate(clip));
});

clipsRouter.patch('/:id', (req, res) => {
  const clip = get<ClipRow>('SELECT * FROM clips WHERE id = ?', req.params.id);
  if (!clip) return res.status(404).json({ error: 'clip not found' });
  const { title, caption, hashtags } = req.body as {
    title?: string;
    caption?: string;
    hashtags?: string[];
  };
  dbRun(
    'UPDATE clips SET title = ?, caption = ?, hashtags = ? WHERE id = ?',
    title ?? clip.title,
    caption ?? clip.caption,
    JSON.stringify(hashtags ?? (JSON.parse(clip.hashtags) as string[])),
    req.params.id,
  );
  res.json(decorate(get<ClipRow>('SELECT * FROM clips WHERE id = ?', req.params.id)!));
});

clipsRouter.delete('/:id', (req, res) => {
  const clip = get<ClipRow>('SELECT * FROM clips WHERE id = ?', req.params.id);
  if (clip?.file_path) {
    const abs = path.join(config.paths.media, clip.file_path);
    fs.rmSync(abs, { force: true });
  }
  dbRun('DELETE FROM clips WHERE id = ?', req.params.id);
  res.json({ ok: true });
});
