import { config } from '../config.ts';

export interface IntegrationStatus {
  name: string;
  enabled: boolean;
  status: 'ok' | 'unreachable' | 'unconfigured' | 'error';
  detail?: string;
  checkedAt: string;
}

export interface PublishTarget {
  provider: string;
  integrationId: string;
  account?: string;
}

export interface PublishRequest {
  clipId: string;
  fileUrl: string;
  title: string;
  caption: string;
  hashtags: string[];
  target: PublishTarget;
  publishAt?: string | null;
}

export interface PublishResult {
  ok: boolean;
  remoteId?: string;
  remoteUrl?: string;
  error?: string;
}

export interface Integration {
  readonly name: string;
  check(): Promise<IntegrationStatus>;
  publish(req: PublishRequest): Promise<PublishResult>;
  /** Called when a clip finishes rendering, so the workflow can pick it up. */
  onClipReady?(payload: Record<string, unknown>): Promise<void>;
}

export function buildHashtags(tags: string[]): string {
  const clean = tags
    .map((t) => t.replace(/^#/, '').replace(/[^\w\s-]/g, '').trim())
    .filter(Boolean)
    .map((t) => `#${t.replace(/\s+/g, '')}`);
  return clean.join(' ');
}

export function clipforgeUrl(): string {
  const base = process.env.CLIPFORGE_PUBLIC_URL ?? `http://localhost:${config.port}`;
  return base.replace(/\/$/, '');
}
