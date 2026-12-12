import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from '../api/client.ts';
import type { Clip, IntegrationStatus, Job, PublishEntry, Source, StatusResponse } from '../types.ts';

export interface StudioState {
  status: StatusResponse | null;
  sources: Source[];
  jobs: Job[];
  clips: Clip[];
  queue: PublishEntry[];
  integrations: IntegrationStatus[];
  error: string | null;
  /** HTTP status of the last error, so the shell can send the user to the lock. */
  errorStatus: number | null;
  loading: boolean;
  refresh: () => Promise<void>;
  busy: string | null;
  setBusy: (v: string | null) => void;
}

/**
 * A tiny polling store. The dashboard polls the API on a short interval so a
 * render that is running on a phone or a mini-PC shows the same state as the
 * web UI without needing a websocket layer.
 */
export function useStudio(pollMs = 2000, enabled = true): StudioState {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [clips, setClips] = useState<Clip[]>([]);
  const [queue, setQueue] = useState<PublishEntry[]>([]);
  const [integrations, setIntegrations] = useState<IntegrationStatus[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const [st, so, jo, cl, qu, it] = await Promise.all([
        api.status(),
        api.sources(),
        api.jobs(),
        api.clips(),
        api.publishQueue(),
        api.integrations(),
      ]);
      if (!alive.current) return;
      setStatus(st);
      setSources(so.items);
      setJobs(jo.items);
      setClips(cl.items);
      setQueue(qu.items);
      setIntegrations(it.integrations);
      setError(null);
      setErrorStatus(null);
    } catch (err) {
      if (!alive.current) return;
      setError((err as Error).message);
      setErrorStatus(err instanceof ApiError ? err.status : null);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    // Nobody is in yet — do not knock on the door every two seconds.
    if (!enabled) {
      setLoading(false);
      return () => {
        alive.current = false;
      };
    }
    void refresh();
    const t = setInterval(() => void refresh(), pollMs);
    return () => {
      alive.current = false;
      clearInterval(t);
    };
  }, [refresh, pollMs, enabled]);

  return {
    status,
    sources,
    jobs,
    clips,
    queue,
    integrations,
    error,
    errorStatus,
    loading,
    refresh,
    busy,
    setBusy,
  };
}
