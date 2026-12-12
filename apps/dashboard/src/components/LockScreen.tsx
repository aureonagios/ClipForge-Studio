import { useState } from 'react';
import { api, setApiKey } from '../api/client.ts';
import { IconSpark } from './Icons.tsx';

/**
 * The lock.
 *
 * When the API has a key set, nobody gets in without it. The key is kept in
 * this browser and exchanged for a session cookie, so the video tags — which
 * cannot carry a header — still work.
 */
export function LockScreen({ onUnlock }: { onUnlock: () => void }) {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function unlock() {
    if (!key.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setApiKey(key);
      await api.login(key);
      onUnlock();
    } catch (e) {
      setApiKey('');
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="lock">
      <div className="lock-card">
        <div className="lock-mark">
          <IconSpark size={26} />
        </div>
        <h1>ClipForge Studio</h1>
        <p>This studio is locked. Enter the API key to open it.</p>
        <div className="field">
          <label htmlFor="lock-key">API key</label>
          <input
            id="lock-key"
            type="password"
            autoFocus
            value={key}
            placeholder="the key from CLIPFORGE_API_KEY"
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void unlock();
            }}
          />
        </div>
        {error ? (
          <div className="banner">
            <p>{error}</p>
          </div>
        ) : null}
        <button className="btn btn-primary btn-block" onClick={() => void unlock()} disabled={busy || !key.trim()}>
          {busy ? 'Checking…' : 'Unlock'}
        </button>
      </div>
    </div>
  );
}
