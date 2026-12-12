import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import type { AuthStatus } from '../types.ts';

/**
 * Who is in the studio.
 *
 * The answer comes from one call — `/api/auth/status` — which says whether the
 * studio needs accounts, whether anybody is signed in now, and which ways in
 * are open. Everything else on the page waits for this.
 */
export function useAuth() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const s = await api.authStatus();
      setStatus(s);
      setError(null);
      return s;
    } catch (e) {
      setError((e as Error).message);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { status, loading, error, refresh };
}