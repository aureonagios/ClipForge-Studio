import { useState } from 'react';
import { api, setApiKey } from '../api/client.ts';
import type { AuthStatus } from '../types.ts';
import { IconAlert, IconCheck, IconSpark } from './Icons.tsx';

type Tab = 'signin' | 'signup' | 'key';

/**
 * The door.
 *
 * Every person who opens the studio meets this page first — there is no way
 * into the control room without an account, except the studio key that the
 * owner (and the desktop shell) holds.
 *
 * Three ways in:
 *
 *   • an email and a password — sign in, or create an account;
 *   • Google, when the studio has been given Google's credentials;
 *   • the studio key, which is the owner's own way in.
 *
 * A studio that nobody has signed up for yet is still open, so it offers a
 * way straight through — the first account to be created closes it.
 */
export function AuthScreen({
  status,
  onSignedIn,
  onSkip,
}: {
  status: AuthStatus;
  onSignedIn: () => void;
  onSkip?: () => void;
}) {
  const [tab, setTab] = useState<Tab>(
    status.keyRequired ? 'key' : status.usersExist ? 'signin' : 'signup',
  );
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const google = status.providers.find((p) => p.id === 'google' && p.enabled);
  const canRegister = status.allowSignup;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      onSignedIn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function signIn() {
    return run(() => api.signin({ email: email.trim(), password }));
  }

  function signUp() {
    return run(() =>
      api.register({ email: email.trim(), password, name: name.trim() || undefined }),
    );
  }

  function unlock() {
    return run(async () => {
      setApiKey(key);
      await api.login(key);
    });
  }

  function submit() {
    if (tab === 'signin') return signIn();
    if (tab === 'signup') return signUp();
    return unlock();
  }

  return (
    <div className="auth">
      <div className="auth-poster">
        <div className="auth-brand">
          <IconSpark size={30} />
          <div>
            <div className="brand-name">ClipForge</div>
            <div className="brand-sub">studio</div>
          </div>
        </div>
        <h1 className="auth-headline">
          One long video in.{'\n'}A week of shorts out.
        </h1>
        <p className="auth-lede">
          Cut the strong moments, publish them to your own channels, and let the
          studio do the rest. Your account, your pages, your mailboxes — set once,
          set everywhere.
        </p>
        <ul className="auth-points">
          <li>
            <IconCheck size={15} /> Every clip is yours — nobody else sees them
          </li>
          <li>
            <IconCheck size={15} /> Instagram, YouTube, TikTok, LinkedIn and more
          </li>
          <li>
            <IconCheck size={15} /> Several mailboxes under one account
          </li>
        </ul>
      </div>

      <div className="auth-panel">
        <div className="auth-card">
          <h2 className="auth-title">
            {status.usersExist ? 'Sign in to the studio' : 'Create your account'}
          </h2>
          <p className="auth-note">
            {status.usersExist
              ? 'Your clips, your channels and your queue are waiting.'
              : 'This studio has nobody in it yet. The first account takes the keys.'}
          </p>

          {status.keyRequired ? null : (
            <div className="auth-tabs" role="tablist">
              <button
                role="tab"
                aria-selected={tab === 'signin'}
                className={tab === 'signin' ? 'auth-tab on' : 'auth-tab'}
                onClick={() => setTab('signin')}
              >
                Sign in
              </button>
              <button
                role="tab"
                aria-selected={tab === 'signup'}
                className={tab === 'signup' ? 'auth-tab on' : 'auth-tab'}
                onClick={() => setTab('signup')}
                disabled={!canRegister}
                title={canRegister ? '' : 'this studio is not taking new accounts'}
              >
                Create account
              </button>
            </div>
          )}

          {error ? (
            <div className="banner">
              <IconAlert size={17} />
              <p>{error}</p>
            </div>
          ) : null}

          {tab === 'key' ? (
            <div className="field">
              <label htmlFor="auth-key">Studio key</label>
              <input
                id="auth-key"
                type="password"
                autoFocus
                value={key}
                placeholder="the key from CLIPFORGE_API_KEY"
                onChange={(e) => setKey(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submit();
                }}
              />
              <p className="tiny muted">
                The owner's key — it opens the whole studio, on every device.
              </p>
            </div>
          ) : (
            <>
              {tab === 'signup' ? (
                <div className="field">
                  <label htmlFor="auth-name">Your name</label>
                  <input
                    id="auth-name"
                    type="text"
                    value={name}
                    placeholder="Alice"
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
              ) : null}
              <div className="field">
                <label htmlFor="auth-email">Email</label>
                <input
                  id="auth-email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  placeholder="you@example.com"
                  onChange={(e) => setEmail(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void submit();
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor="auth-password">Password</label>
                <input
                  id="auth-password"
                  type="password"
                  autoComplete={tab === 'signup' ? 'new-password' : 'current-password'}
                  value={password}
                  placeholder="at least 8 characters"
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void submit();
                  }}
                />
              </div>
            </>
          )}

          <button
            className="btn btn-primary btn-block"
            onClick={() => void submit()}
            disabled={
              busy ||
              (tab === 'key'
                ? !key.trim()
                : !email.trim() || password.length < 8)
            }
          >
            {busy
              ? 'Just a moment…'
              : tab === 'signin'
                ? 'Sign in'
                : tab === 'signup'
                  ? 'Create account'
                  : 'Unlock the studio'}
          </button>

          {google ? (
            <>
              <div className="auth-or">
                <span />or<span />
              </div>
              <button
                className="btn btn-block btn-google"
                onClick={() => {
                  window.location.href = api.googleStartUrl();
                }}
              >
                <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M45.1 24.5c0-1.6-.1-2.7-.4-3.9H24v7.1h12c-.2 1.9-1.6 4.8-4.6 6.7l6.6 5.1c3.9-3.6 6.1-8.9 6.1-15z"
                  />
                  <path
                    fill="#34A853"
                    d="M24 46c5.9 0 10.8-1.9 14.4-5.3l-6.9-5.4c-1.9 1.3-4.4 2.2-7.5 2.2-5.8 0-10.7-3.8-12.4-9.1l-7.1 5.5C8.1 41.3 15.4 46 24 46z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M11.6 28.4c-.4-1.3-.7-2.7-.7-4.4s.3-3.1.7-4.4l-7.2-5.5C2.9 17.2 2 20.4 2 24s.9 6.8 2.4 9.9l7.2-5.5z"
                  />
                  <path
                    fill="#EA4335"
                    d="M24 10.8c3.2 0 5.4 1.1 6.7 2.1l6.2-6C33.1 3.2 28.6 1.5 24 1.5 15.4 1.5 8.1 6.2 4.4 13.9l7.2 5.5c1.7-5.2 6.6-8.6 12.4-8.6z"
                  />
                </svg>
                Continue with Google
              </button>
            </>
          ) : null}

          {status.keyRequired ? null : (
            <button
              className="auth-link"
              onClick={() => setTab(tab === 'key' ? 'signin' : 'key')}
            >
              {tab === 'key' ? 'Use my email instead' : 'I have a studio key'}
            </button>
          )}

          {onSkip ? (
            <button className="auth-link" onClick={onSkip}>
              Continue without an account
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}