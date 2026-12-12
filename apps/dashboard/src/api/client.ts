import type {
  Clip,
  IntegrationStatus,
  Job,
  PublishEntry,
  Source,
  StatusResponse,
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

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) detail = body.error;
    } catch {
      /* keep status text */
    }
    throw new Error(detail);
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
};

interface EngineStatusEngine {
  id: string;
  name: string;
  available: boolean;
  reason?: string;
}
