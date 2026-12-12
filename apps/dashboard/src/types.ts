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

// ── the agent ───────────────────────────────────────────────────────────────

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface AgentStep {
  tool: string;
  args: Record<string, unknown>;
  result: string;
}

export interface ChatAnswer {
  reply: string;
  steps: AgentStep[];
  toolCalls: Array<{ tool: string; args: Record<string, unknown> }>;
}

export interface AgentTask {
  id: string;
  title: string;
  prompt: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  schedule: string | null;
  parent_id: string | null;
  result: string | null;
  error: string | null;
  attempts: number;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

/** The whole system in one view — the API, the engine, Postiz, the agent. */
export interface SystemReport {
  ok: boolean;
  service: string;
  version: string;
  uptimeSec: number;
  database: {
    clips: number;
    sources: number;
    devices: number;
    jobs: Array<{ status: string; n: number }>;
  };
  queue: { pending: number; running: number; limit: number };
  engines: EngineInfo[];
  workflowEngine: { status: string | null; detail: string | null; workflows: number };
  postiz: { status: string | null; detail: string | null };
  scheduler: {
    enabled: boolean;
    intervalMs: number;
    maxAttempts: number;
    queue: Array<{ status: string; n: number }>;
  };
  agent: {
    llm: { configured: boolean; model: string; baseUrl: string; local: boolean };
    tasks: Record<string, number>;
    tools: number;
  };
  security: {
    keyRequired: boolean;
    rateLimitPerMinute: number;
    privateSourcesAllowed: boolean;
  };
}

// ── accounts ────────────────────────────────────────────────────────────────

/** The person behind the studio. */
export interface AuthUser {
  id: string;
  email: string;
  name: string;
  via: string;
}

/** What the studio knows about signing in. */
export interface AuthStatus {
  ok: boolean;
  /** `open` — nobody has to sign in. `users` — everybody must. */
  mode: 'open' | 'users';
  required: boolean;
  keyRequired: boolean;
  signedIn: boolean;
  user: AuthUser | null;
  providers: Array<{ id: string; name: string; enabled: boolean }>;
  allowSignup: boolean;
  usersExist: boolean;
}

/** A network ClipForge can publish to. */
export interface SocialProvider {
  id: string;
  name: string;
  category: 'social' | 'email' | 'chat';
  accountType: 'profile' | 'channel' | 'page' | 'group' | 'community' | 'blog' | 'album' | 'board' | 'number' | 'server' | 'mailbox' | 'workspace';
  multiple: boolean;
  needsPermission: boolean;
  connected: number;
  status: 'not-connected' | 'connected' | 'needs-reconnect';
  connectUrl: string;
  accounts: SocialAccount[];
}

/** One account of one person — a page, a profile, a mailbox. */
export interface SocialAccount {
  id: string;
  owner_id: string;
  provider: string;
  external_id: string | null;
  label: string;
  account_type: 'channel' | 'mailbox';
  email: string | null;
  username: string | null;
  status: 'connected' | 'pending' | 'needs-reconnect' | 'expired' | 'error';
  connect_url: string | null;
  created_at: string;
  updated_at: string;
  synced_at: string | null;
}

/** Where a publish goes when nobody says otherwise. */
export interface SocialDefaults {
  provider: string | null;
  account: string | null;
  integrationId: string | null;
  email: string | null;
}

/** What one sync found. */
export interface SocialSyncResult {
  ok: boolean;
  owner: string;
  found: number;
  errors: string[];
  syncedAt: string;
}
