import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { createLogger } from '../lib/logger.ts';
import { buildHashtags } from './types.ts';
import type {
  Integration,
  IntegrationStatus,
  PublishRequest,
  PublishResult,
} from './types.ts';

const log = createLogger('postiz');

/**
 * Postiz social-publishing bridge.
 *
 * Postiz owns the social accounts and the publishing schedule. ClipForge
 * hands finished clips over — it never talks to a social network directly.
 *
 * Two transports, matching Postiz' own API:
 *   • the public agent endpoint `POST /api/public/agent`, authenticated with
 *     `AGENT_API_KEY` (this is the path designed for AI agents);
 *   • the authenticated `POST /api/posts`, which takes the full
 *     `CreatePostDto` (type, date, tags, per-channel integration + media).
 *
 * The media itself has to live inside Postiz, so the clip is uploaded to
 * `POST /api/media/upload-simple` first and the returned media id/path is
 * what goes into the post.
 */
export class PostizIntegration implements Integration {
  readonly name = 'postiz';

  private base(): string {
    return config.postiz.url.replace(/\/$/, '');
  }

  async check(): Promise<IntegrationStatus> {
    const checkedAt = new Date().toISOString();
    if (!config.postiz.agentApiKey && !config.postiz.apiKey) {
      return {
        name: this.name,
        enabled: false,
        status: 'unconfigured',
        detail: 'set POSTIZ_AGENT_API_KEY (agent mode) or POSTIZ_API_KEY (full post mode)',
        checkedAt,
      };
    }
    try {
      // /api/integrations/ is the no-auth route that lists connected channels.
      const res = await fetch(`${this.base()}/api/integrations/`, {
        signal: AbortSignal.timeout(config.postiz.timeoutMs),
      });
      if (!res.ok && res.status !== 401 && res.status !== 403) {
        return {
          name: this.name,
          enabled: true,
          status: 'error',
          detail: `HTTP ${res.status} from ${this.base()}`,
          checkedAt,
        };
      }
      let channels = 0;
      if (res.ok) {
        const body = (await res.json()) as unknown;
        channels = Array.isArray(body) ? body.length : 0;
      }
      return {
        name: this.name,
        enabled: true,
        status: 'ok',
        detail: `reachable — ${channels} connected channel(s)`,
        checkedAt,
      };
    } catch (err) {
      return {
        name: this.name,
        enabled: true,
        status: 'unreachable',
        detail: (err as Error).message,
        checkedAt,
      };
    }
  }

  /** Upload a clip so Postiz can serve it to the social networks. */
  private async uploadMedia(filePath: string): Promise<{ id: string; path: string } | null> {
    if (!fs.existsSync(filePath)) return null;
    const form = new FormData();
    const buf = fs.readFileSync(filePath);
    form.append('file', new Blob([new Uint8Array(buf)]), path.basename(filePath));

    const res = await fetch(`${this.base()}/api/media/upload-simple`, {
      method: 'POST',
      body: form,
      headers: config.postiz.apiKey ? { Authorization: `Bearer ${config.postiz.apiKey}` } : undefined,
      signal: AbortSignal.timeout(5 * 60 * 1000),
    });
    if (!res.ok) {
      log.warn(`media upload failed: HTTP ${res.status}`);
      return null;
    }
    const body = (await res.json()) as { id?: string; path?: string };
    if (!body.id) return null;
    return { id: body.id, path: body.path ?? body.id };
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    const tags = buildHashtags(req.hashtags);

    // Transport A — the agent endpoint. Text-only, no media upload required.
    if (config.postiz.agentApiKey) {
      const text = [
        `Create a ${req.target.provider} post.`,
        `Title: ${req.title}`,
        `Caption: ${req.caption}`,
        tags ? `Hashtags: ${tags}` : '',
        req.fileUrl ? `Video: ${req.fileUrl}` : '',
        req.publishAt ? `Schedule for: ${req.publishAt}` : 'Publish now.',
      ]
        .filter(Boolean)
        .join('\n');

      try {
        const res = await fetch(`${this.base()}/api/public/agent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, apiKey: config.postiz.agentApiKey }),
          signal: AbortSignal.timeout(config.postiz.timeoutMs),
        });
        if (!res.ok) {
          return { ok: false, error: `Postiz agent returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` };
        }
        const body = (await res.json().catch(() => ({}))) as { id?: string };
        return { ok: true, remoteId: body.id };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }

    // Transport B — the full post DTO, needs a bearer token and a media upload.
    if (config.postiz.apiKey) {
      const media = await this.uploadMedia(req.fileUrl.replace(/^file:\/\//, ''));
      const payload = {
        type: req.publishAt ? 'schedule' : 'now',
        shortLink: false,
        date: req.publishAt ?? new Date().toISOString(),
        tags: [],
        posts: [
          {
            integration: { id: req.target.integrationId },
            value: [
              {
                content: [req.title, req.caption, tags].filter(Boolean).join('\n\n'),
                image: media ? [{ id: media.id, path: media.path }] : [],
              },
            ],
            settings: {},
          },
        ],
      };
      try {
        const res = await fetch(`${this.base()}/api/posts`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.postiz.apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(config.postiz.timeoutMs),
        });
        if (!res.ok) {
          return { ok: false, error: `Postiz posts API returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` };
        }
        const body = (await res.json().catch(() => ({}))) as { id?: string };
        return { ok: true, remoteId: body.id };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }

    return { ok: false, error: 'Postiz is not configured (no POSTIZ_AGENT_API_KEY / POSTIZ_API_KEY)' };
  }
}
