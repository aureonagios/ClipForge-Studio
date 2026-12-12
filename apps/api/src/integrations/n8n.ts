import { config } from '../config.ts';
import { createLogger } from '../lib/logger.ts';
import type {
  Integration,
  IntegrationStatus,
  PublishRequest,
  PublishResult,
} from './types.ts';

const log = createLogger('n8n');

/**
 * n8n workflow-automation bridge.
 *
 * Two ways to drive n8n, both supported:
 *   • a production webhook (`N8N_WEBHOOK_URL`) — the clip payload is POSTed
 *     to it and the workflow takes it from there;
 *   • the public REST API (`N8N_API_KEY`) — used to list workflows and to
 *     execute one on demand via `POST /api/v1/workflows/:id/execute`.
 *
 * The REST contract comes from the vendored n8n revision: base path
 * `/api/v1`, header `X-N8N-API-KEY`.
 */
export class N8nIntegration implements Integration {
  readonly name = 'n8n';

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.n8n.apiKey) h['X-N8N-API-KEY'] = config.n8n.apiKey;
    return h;
  }

  async check(): Promise<IntegrationStatus> {
    const checkedAt = new Date().toISOString();
    if (!config.n8n.apiKey && !config.n8n.webhookUrl) {
      return {
        name: this.name,
        enabled: false,
        status: 'unconfigured',
        detail: 'set N8N_API_KEY and/or N8N_WEBHOOK_URL',
        checkedAt,
      };
    }
    try {
      const res = await fetch(`${config.n8n.url.replace(/\/$/, '')}/api/v1/workflows?limit=1`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(config.n8n.timeoutMs),
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: unknown[] };
        return {
          name: this.name,
          enabled: true,
          status: 'ok',
          detail: `reachable — ${body.data?.length ?? 0}+ workflow(s) visible`,
          checkedAt,
        };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          name: this.name,
          enabled: true,
          status: 'error',
          detail: `n8n rejected the API key (HTTP ${res.status})`,
          checkedAt,
        };
      }
      return {
        name: this.name,
        enabled: true,
        status: 'error',
        detail: `HTTP ${res.status} from ${config.n8n.url}`,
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

  /** List workflows the API key can see. */
  async listWorkflows(): Promise<Array<{ id: string; name: string; active: boolean }>> {
    if (!config.n8n.apiKey) return [];
    const res = await fetch(`${config.n8n.url.replace(/\/$/, '')}/api/v1/workflows?limit=100`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(config.n8n.timeoutMs),
    });
    if (!res.ok) throw new Error(`n8n responded ${res.status}`);
    const body = (await res.json()) as {
      data?: Array<{ id: string; name: string; active: boolean }>;
    };
    return body.data ?? [];
  }

  /** Fire the configured production webhook with the clip payload. */
  async publish(req: PublishRequest): Promise<PublishResult> {
    const url = config.n8n.webhookUrl;
    if (!url) return { ok: false, error: 'N8N_WEBHOOK_URL is not configured' };

    const payload = {
      event: 'clipforge.clip.ready',
      clip: {
        id: req.clipId,
        title: req.title,
        caption: req.caption,
        hashtags: req.hashtags,
        fileUrl: req.fileUrl,
        // The workflow branches on `clip.kind`: short clips go to Postiz,
        // long cuts go to the team channel.
        kind: req.kind ?? null,
        // The workflows read the provider from the clip. It is also kept at
        // the top level, so both spellings work.
        target: req.target,
      },
      target: req.target,
      publishAt: req.publishAt ?? null,
      source: 'clipforge-studio',
    };

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(config.n8n.timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, error: `n8n webhook returned HTTP ${res.status}: ${text.slice(0, 300)}` };
      let remoteId: string | undefined;
      try {
        const parsed = JSON.parse(text) as { executionId?: string };
        remoteId = parsed.executionId;
      } catch {
        /* webhook returned plain text */
      }
      return { ok: true, remoteId, remoteUrl: url };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async onClipReady(payload: Record<string, unknown>): Promise<void> {
    if (!config.n8n.webhookUrl) return;
    log.debug('notifying n8n workflow');
    // The flat fields stay for custom workflows, but the clip is also nested
    // the way `publish()` nests it, so the shipped workflows can read
    // `$json.clip.title` no matter which path fired the webhook.
    const clip =
      (payload.clip as Record<string, unknown> | undefined) ??
      ({
        id: payload.clipId,
        title: payload.title,
        caption: payload.caption,
        fileUrl: payload.fileUrl,
        kind: payload.kind,
      } as Record<string, unknown>);
    await fetch(config.n8n.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'clipforge.clip.ready', ...payload, clip }),
      signal: AbortSignal.timeout(config.n8n.timeoutMs),
    });
  }
}
