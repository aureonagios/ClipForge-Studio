import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.ts';
import { all, get, run as dbRun } from '../db/index.ts';
import { newId, nowIso } from '../lib/ids.ts';
import { createLogger } from '../lib/logger.ts';
import { ingestUrl, ingestUpload, detectPlatform } from '../pipeline/ingest.ts';
import { probe } from '../pipeline/ffmpeg.ts';

const log = createLogger('sources');
export const sourcesRouter = Router();

export interface SourceRow {
  id: string;
  kind: string;
  url: string | null;
  title: string;
  platform: string | null;
  duration_sec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  has_audio: number;
  file_path: string | null;
  poster_path: string | null;
  status: string;
  error: string | null;
  meta: string;
  created_at: string;
}

const createSchema = z.object({
  url: z.string().url(),
  title: z.string().max(200).optional(),
});

sourcesRouter.get('/', (_req, res) => {
  const rows = all<SourceRow>('SELECT * FROM sources ORDER BY created_at DESC');
  res.json({ items: rows });
});

sourcesRouter.get('/:id', (req, res) => {
  const row = get<SourceRow>('SELECT * FROM sources WHERE id = ?', req.params.id);
  if (!row) return res.status(404).json({ error: 'source not found' });
  res.json(row);
});

/**
 * Register a remote video. The download happens inline so the caller gets a
 * real, probed source back instead of a promise.
 */
sourcesRouter.post('/', async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'invalid body', detail: parsed.error.flatten() });
  }
  const { url } = parsed.data;
  const id = newId('src');
  const dir = path.join(config.paths.uploads, id);

  dbRun(
    `INSERT INTO sources (id, kind, url, title, platform, status, meta, created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    id,
    'url',
    url,
    parsed.data.title ?? detectPlatform(url) ?? 'Untitled source',
    detectPlatform(url),
    'fetching',
    '{}',
    nowIso(),
  );

  try {
    const ingested = await ingestUrl(url, dir);
    const info = await probe(ingested.file);
    dbRun(
      `UPDATE sources SET title = ?, platform = ?, duration_sec = ?, width = ?, height = ?,
         fps = ?, has_audio = ?, file_path = ?, status = ? WHERE id = ?`,
      parsed.data.title ?? ingested.title,
      ingested.platform,
      info.durationSec,
      info.width,
      info.height,
      info.fps,
      info.hasAudio ? 1 : 0,
      ingested.file,
      'ready',
      id,
    );
    res.json(get<SourceRow>('SELECT * FROM sources WHERE id = ?', id));
  } catch (err) {
    const message = (err as Error).message;
    log.error(`source ${id} failed: ${message}`);
    dbRun('UPDATE sources SET status = ?, error = ? WHERE id = ?', 'failed', message, id);
    res.status(502).json({ error: message, id });
  }
});

/** Upload a video file. */
sourcesRouter.post('/upload', async (req, res) => {
  const id = newId('src');
  const dir = path.join(config.paths.uploads, id);
  fs.mkdirSync(dir, { recursive: true });

  const originalName = (req.query.name as string) ?? 'upload.mp4';
  const tmp = path.join(dir, `raw${path.extname(originalName) || '.mp4'}`);

  try {
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(tmp);
      req.pipe(out);
      out.on('finish', () => resolve());
      out.on('error', reject);
      req.on('error', reject);
    });

    const ingested = await ingestUpload(tmp, dir, originalName);
    fs.rmSync(tmp, { force: true });
    const info = await probe(ingested.file);

    dbRun(
      `INSERT INTO sources (id, kind, url, title, platform, duration_sec, width, height, fps,
         has_audio, file_path, status, meta, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      'upload',
      null,
      path.basename(originalName, path.extname(originalName)),
      null,
      info.durationSec,
      info.width,
      info.height,
      info.fps,
      info.hasAudio ? 1 : 0,
      ingested.file,
      'ready',
      '{}',
      nowIso(),
    );
    res.json(get<SourceRow>('SELECT * FROM sources WHERE id = ?', id));
  } catch (err) {
    const message = (err as Error).message;
    dbRun('UPDATE sources SET status = ?, error = ? WHERE id = ?', 'failed', message, id);
    res.status(500).json({ error: message, id });
  }
});

sourcesRouter.delete('/:id', (req, res) => {
  dbRun('DELETE FROM sources WHERE id = ?', req.params.id);
  res.json({ ok: true });
});
