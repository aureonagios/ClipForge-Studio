import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.ts';
import { all, get, run as dbRun } from '../db/index.ts';
import { newId, nowIso } from '../lib/ids.ts';
import { createLogger } from '../lib/logger.ts';
import { N8nIntegration } from '../integrations/n8n.ts';
import { PostizIntegration } from '../integrations/postiz.ts';
import { clipforgeUrl } from '../integrations/types.ts';

const log = createLogger('publish');
export const publishRouter = Router();

export interface PublishRow {
  id: string;
  clip_id: string;
  provider: string;
  integration_id: string;
  account: string | null;
  status: string;
  scheduled_at: string | null;
  published_at: string | null;
  remote_id: string | null;
  remote_url: string | null;
  error: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
}

const queueSchema = z.object({
  clipId: z.string().min(1),
  provider: z.string().min(1),
  integrationId: z.string().min(1),
  account: z.string().optional(),
  publishAt: z.string().datetime().optional(),
});

publishRouter.get('/queue', (_req, res) => {
  const rows = all<PublishRow>('SELECT * FROM publish_queue ORDER BY created_at DESC LIMIT 300');
  res.json({ items: rows });
});

publishRouter.post('/queue', async (req, res) => {
  const parsed = queueSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid body', detail: parsed.error.flatten() });

  const clip = get<{ id: string; title: string; caption: string; hashtags: string; file_path: string | null }>(
    'SELECT id, title, caption, hashtags, file_path FROM clips WHERE id = ?',
    parsed.data.clipId,
  );
  if (!clip) return res.status(404).json({ error: 'clip not found' });

  const id = newId('pub');
  const now = nowIso();
  dbRun(
    `INSERT INTO publish_queue (id, clip_id, provider, integration_id, account, status, scheduled_at,
       created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    id,
    clip.id,
    parsed.data.provider,
    parsed.data.integrationId,
    parsed.data.account ?? null,
    'queued',
    parsed.data.publishAt ?? null,
    now,
    now,
  );

  // Deliver straight away unless the user scheduled it for later.
  if (!parsed.data.publishAt) {
    await deliver(id);
  }

  res.status(202).json(get<PublishRow>('SELECT * FROM publish_queue WHERE id = ?', id));
});

/** Push a queued item to Postiz (falling back to the n8n webhook). */
export async function deliver(publishId: string): Promise<PublishRow | undefined> {
  const row = get<PublishRow>('SELECT * FROM publish_queue WHERE id = ?', publishId);
  if (!row) return undefined;

  const clip = get<{
    id: string;
    title: string;
    caption: string;
    hashtags: string;
    file_path: string | null;
    kind: 'short' | 'long';
  }>('SELECT id, title, caption, hashtags, file_path, kind FROM clips WHERE id = ?', row.clip_id);
  if (!clip) {
    dbRun("UPDATE publish_queue SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", 'clip missing', nowIso(), publishId);
    return get<PublishRow>('SELECT * FROM publish_queue WHERE id = ?', publishId);
  }

  let hashtags: string[] = [];
  try {
    hashtags = JSON.parse(clip.hashtags) as string[];
  } catch {
    /* keep empty */
  }

  dbRun("UPDATE publish_queue SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE id = ?", nowIso(), publishId);

  const payload = {
    clipId: clip.id,
    fileUrl: clip.file_path ? `${clipforgeUrl()}/media/${clip.file_path}` : '',
    title: clip.title,
    caption: clip.caption,
    hashtags,
    target: { provider: row.provider, integrationId: row.integration_id, account: row.account ?? undefined },
    publishAt: row.scheduled_at,
    kind: clip.kind,
  };

  const postiz = new PostizIntegration();
  const postizStatus = await postiz.check();

  let result = postizStatus.enabled
    ? await postiz.publish(payload)
    : { ok: false, error: postizStatus.detail ?? 'Postiz is not configured' };

  if (!result.ok) {
    const n8n = new N8nIntegration();
    const n8nStatus = await n8n.check();
    if (n8nStatus.enabled) {
      const viaN8n = await n8n.publish(payload);
      if (viaN8n.ok) result = viaN8n;
      else result = { ok: false, error: `${result.error} | n8n: ${viaN8n.error}` };
    }
  }

  if (result.ok) {
    dbRun(
      "UPDATE publish_queue SET status = 'published', published_at = ?, remote_id = ?, remote_url = ?, error = NULL, updated_at = ? WHERE id = ?",
      nowIso(),
      result.remoteId ?? null,
      result.remoteUrl ?? null,
      nowIso(),
      publishId,
    );
    dbRun('UPDATE clips SET published = 1 WHERE id = ?', clip.id);
    log.info(`published clip ${clip.id} to ${row.provider}`);
  } else {
    dbRun("UPDATE publish_queue SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", result.error ?? 'unknown', nowIso(), publishId);
    log.warn(`publish ${publishId} failed: ${result.error}`);
  }

  return get<PublishRow>('SELECT * FROM publish_queue WHERE id = ?', publishId);
}

publishRouter.post('/queue/:id/retry', async (req, res) => {
  const row = await deliver(req.params.id);
  if (!row) return res.status(404).json({ error: 'publish entry not found' });
  res.json(row);
});

/** Relative path of a clip file — used by the media endpoint. */
export function clipMediaPath(rel: string): string {
  return path.join(config.paths.media, rel);
}
