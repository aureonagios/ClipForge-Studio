import type {
  AgentTask,
  AuthStatus,
  AuthUser,
  ChatAnswer,
  ChatMessage,
  Clip,
  IntegrationStatus,
  Job,
  PublishEntry,
  SocialAccount,
  SocialDefaults,
  SocialProvider,
  SocialSyncResult,
  Source,
  StatusResponse,
  SystemReport,
} from '../types.ts';

/**
 * Where the API lives.
 *
 * The build-time value (`VITE_API_URL`) is the default. A deployed build
 * can also be pointed at an API at runtime — `?api=https://…` in the address
 * bar, remembered for next time — so the same static bundle works against a
 * local box, a staging server or a production one.
 */
function resolveBase(): string {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('api');
    if (fromUrl) {
      window.localStorage.setItem('clipforge.api', fromUrl);
      return fromUrl.replace(/\/$/, '');
    }
    const saved = window.localStorage.getItem('clipforge.api');
    if (saved) return saved.replace(/\/$/, '');
  } catch {
    /* no window, or storage is blocked — fall through */
  }
  return (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') ?? '';
}

const BASE = resolveBase();

/** The API key, when the server wants one. */
const KEY_STORE = 'clipforge.key';
let API_KEY = readKey();

function readKey(): string {
  try {
    return window.localStorage.getItem(KEY_STORE) || '';
  } catch {
    return '';
  }
}

/** Remember (or forget) the API key. */
export function setApiKey(key: string): void {
  API_KEY = key.trim();
  try {
    if (API_KEY) window.localStorage.setItem(KEY_STORE, API_KEY);
    else window.localStorage.removeItem(KEY_STORE);
  } catch {
    /* storage is blocked — the session cookie still carries the key */
  }
}

export function hasApiKey(): boolean {
  return API_KEY.length > 0;
}

/** The key itself, for the studio that wants to sign in with it. */
export function getApiKey(): string {
  return API_KEY;
}

/** An error that knows its HTTP status — 401 means "ask for the key". */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    ...((init?.headers as Record<string, string>) ?? {}),
  };
  if (API_KEY) headers['X-Clipforge-Key'] = API_KEY;
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers,
    // The session lives in a cookie, so the browser has to be told to carry
    // it — even when the dashboard and the API sit on different origins.
    credentials: 'include',
  });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) detail = body.error;
    } catch {
      /* keep status text */
    }
    // A 401 is either 'the studio wants a key' or 'that password is wrong' —
    // the server says which, so its words are kept.
    if (res.status === 401 && detail.startsWith('4')) {
      detail = 'this API needs a key';
    }
    throw new ApiError(detail, res.status);
  }
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    // A static host answers an unknown path with its HTML page — which means
    // the API is not actually there.
    throw new Error(
      `No ClipForge API at ${BASE || window.location.origin} — it did not answer with JSON.`,
    );
  }
}

export const api = {
  status: () => req<StatusResponse>('/api/status'),
  integrations: () =>
    req<{ integrations: IntegrationStatus[]; engines: EngineStatusEngine[] }>('/api/integrations'),

  sources: () => req<{ items: Source[] }>('/api/sources'),
  addSourceUrl: (url: string, title?: string) =>
    req<Source>('/api/sources', { method: 'POST', body: JSON.stringify({ url, title }) }),

  uploadSource: async (file: File, onProgress?: (pct: number) => void): Promise<Source> => {
    const form = new FormData();
    form.append('file', file, file.name);
    return new Promise<Source>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${BASE}/api/sources/upload?name=${encodeURIComponent(file.name)}`);
      xhr.withCredentials = true;
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText) as Source);
          } catch (err) {
            reject(err);
          }
        } else {
          reject(new Error(`upload failed: ${xhr.status}`));
        }
      };
      xhr.onerror = () => reject(new Error('upload failed: network error'));
      xhr.send(form);
    });
  },

  jobs: () => req<{ items: Job[] }>('/api/jobs'),
  job: (id: string) => req<Job>(`/api/jobs/${id}`),
  createJob: (payload: Record<string, unknown>) =>
    req<Job>('/api/jobs', { method: 'POST', body: JSON.stringify(payload) }),
  cancelJob: (id: string) => req<{ ok: boolean }>(`/api/jobs/${id}/cancel`, { method: 'POST' }),

  clips: (query: { jobId?: string; sourceId?: string; kind?: string } = {}) => {
    const q = new URLSearchParams();
    if (query.jobId) q.set('jobId', query.jobId);
    if (query.sourceId) q.set('sourceId', query.sourceId);
    if (query.kind) q.set('kind', query.kind);
    const s = q.toString();
    return req<{ items: Clip[] }>(`/api/clips${s ? `?${s}` : ''}`);
  },
  updateClip: (id: string, payload: { title?: string; caption?: string; hashtags?: string[] }) =>
    req<Clip>(`/api/clips/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteClip: (id: string) => req<{ ok: boolean }>(`/api/clips/${id}`, { method: 'DELETE' }),

  publishQueue: () => req<{ items: PublishEntry[] }>('/api/publish/queue'),
  queuePublish: (payload: {
    clipId: string;
    provider: string;
    integrationId: string;
    account?: string;
    publishAt?: string;
  }) => req<PublishEntry>('/api/publish/queue', { method: 'POST', body: JSON.stringify(payload) }),
  retryPublish: (id: string) => req<PublishEntry>(`/api/publish/queue/${id}/retry`, { method: 'POST' }),

  // ── the studio key ───────────────────────────────────────────────────────
  login: (key: string) =>
    req<{ ok: boolean; required: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ key }),
    }),
  logout: () => req<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  // ── the agent ───────────────────────────────────────────────────────────
  system: () => req<SystemReport>('/api/system'),
  chat: (messages: ChatMessage[]) =>
    req<ChatAnswer>('/api/chat', { method: 'POST', body: JSON.stringify({ messages }) }),
  agentTasks: () => req<{ items: AgentTask[] }>('/api/agent/tasks'),
  createAgentTask: (payload: { title?: string; prompt: string; schedule?: number }) =>
    req<AgentTask>('/api/agent/tasks', { method: 'POST', body: JSON.stringify(payload) }),
  runAgentTask: (id: string) => req<AgentTask>(`/api/agent/tasks/${id}/run`, { method: 'POST' }),

  // ── the people ───────────────────────────────────────────────────────────
  authStatus: () => req<AuthStatus>('/api/auth/status'),
  authMe: () =>
    req<{ ok: boolean; signedIn: boolean; user: AuthUser | null }>('/api/auth/me'),
  register: (body: { email: string; password: string; name?: string }) =>
    req<{ ok: boolean; user: AuthUser }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  signin: (body: { email: string; password: string }) =>
    req<{ ok: boolean; user: AuthUser }>('/api/auth/signin', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** Where to send the browser for Google's own sign-in screen. */
  googleStartUrl: () => `${BASE}/api/auth/google/start`,

  // ── the channels ─────────────────────────────────────────────────────────
  socialProviders: () => req<{ providers: SocialProvider[] }>('/api/social/providers'),
  socialAccounts: () => req<{ items: SocialAccount[] }>('/api/social/accounts'),
  addSocialAccount: (body: { provider: string; email?: string; username?: string; label?: string }) =>
    req<{ ok: boolean; account: SocialAccount; connectUrl: string }>('/api/social/accounts', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  removeSocialAccount: (id: string) =>
    req<{ ok: boolean }>(`/api/social/accounts/${id}`, { method: 'DELETE' }),
  socialSync: () => req<SocialSyncResult>('/api/social/sync', { method: 'POST' }),
  socialConnect: (provider: string) =>
    req<{ ok: boolean; provider: string; connectUrl: string }>(`/api/social/connect/${provider}`),
  socialReconnect: (provider: string, account: string) =>
    req<{ ok: boolean; provider: string; connectUrl: string }>(
      `/api/social/reconnect/${provider}/${account}`,
    ),
  socialDefaults: () => req<{ defaults: SocialDefaults }>('/api/social/defaults'),
};

interface EngineStatusEngine {
  id: string;
  name: string;
  available: boolean;
  reason?: string;
}
