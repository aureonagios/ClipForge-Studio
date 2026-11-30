export interface Source {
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
  status: string;
  error: string | null;
  created_at: string;
}

export interface Job {
  id: string;
  source_id: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  mode: string;
  params: string;
  progress: number;
  stage: string;
  error: string | null;
  created_at: string;
  updated_at: string;
  clips?: Clip[];
}

export interface Clip {
  id: string;
  job_id: string;
  source_id: string;
  kind: 'short' | 'long';
  aspect: string;
  start_sec: number;
  end_sec: number;
  duration_sec: number;
  score: number;
  hook: string;
  title: string;
  caption: string;
  hashtags: string[];
  engine: string;
  published: number;
  meta: Record<string, unknown>;
  created_at: string;
  url: string | null;
  thumbnailUrl: string | null;
  subtitleUrl: string | null;
}

export interface PublishEntry {
  id: string;
  clip_id: string;
  provider: string;
  integration_id: string;
  account: string | null;
  status: string;
  scheduled_at: string | null;
  published_at: string | null;
  remote_url: string | null;
  error: string | null;
  created_at: string;
}

export interface IntegrationStatus {
  name: string;
  enabled: boolean;
  status: 'ok' | 'unreachable' | 'unconfigured' | 'error' | 'unknown';
  detail?: string;
  checkedAt: string;
  configured?: boolean;
  url?: string;
  hasWebhook?: boolean;
}

export interface EngineInfo {
  id: string;
  name: string;
  available: boolean;
  reason?: string;
  transcripts: boolean;
  smartFraming: boolean;
  version?: string;
}

export interface StatusResponse {
  ok: boolean;
  engines: EngineInfo[];
  queue: { pending: number; running: number; limit: number };
  jobs: Record<string, number>;
  mediaDir: string;
  db: number;
}
