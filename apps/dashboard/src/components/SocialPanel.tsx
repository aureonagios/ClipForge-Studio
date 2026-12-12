import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import type { SocialAccount, SocialDefaults, SocialProvider, SocialSyncResult } from '../types.ts';
import { IconAlert, IconCheck, IconLink, IconPlus, IconRefresh, IconTrash } from './Icons.tsx';

/**
 * The channels a person publishes to.
 *
 * Every network wants the account owner to say yes at least once, so ClipForge
 * cannot connect anything on their behalf — it hands them the link, and it
 * checks afterwards whether it worked. Several accounts per network are
 * allowed: three Instagram profiles, two Gmail mailboxes, an Outlook one.
 */
export function SocialPanel({ onChanged }: { onChanged?: () => void }) {
  const [providers, setProviders] = useState<SocialProvider[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [defaults, setDefaults] = useState<SocialDefaults | null>(null);
  const [sync, setSync] = useState<SocialSyncResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [addProvider, setAddProvider] = useState('gmail');
  const [addUsername, setAddUsername] = useState('');
  const [addEmail, setAddEmail] = useState('');
  const [addLabel, setAddLabel] = useState('');

  const load = useCallback(async () => {
    try {
      const [p, a, d] = await Promise.all([
        api.socialProviders(),
        api.socialAccounts(),
        api.socialDefaults(),
      ]);
      setProviders(p.providers || []);
      setAccounts(a.items || []);
      setDefaults(d.defaults);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openLink(url: string) {
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function connect(provider: SocialProvider) {
    setBusy(provider.id);
    setError(null);
    try {
      const link = await api.socialConnect(provider.id);
      openLink(link.connectUrl || provider.connectUrl);
      setNote(
        'Opened ' +
          provider.name +
          ' — say yes there, then press Sync so the studio can see it.',
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function reconnect(account: SocialAccount) {
    setBusy(account.id);
    setError(null);
    try {
      const link = await api.socialReconnect(account.provider, account.id);
      openLink(link.connectUrl);
      setNote('Reconnect link opened for ' + (account.label || account.provider) + '.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function remove(account: SocialAccount) {
    setBusy(account.id);
    setError(null);
    try {
      await api.removeSocialAccount(account.id);
      await load();
      onChanged?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function runSync() {
    setBusy('sync');
    setError(null);
    setNote(null);
    try {
      const result = await api.socialSync();
      setSync(result);
      await load();
      onChanged?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function addAccount() {
    // A mailbox is an address; a channel is a handle.
    if (!addEmail.trim() && !addUsername.trim()) {
      setError('Tell the studio which account this is — a handle or an address.');
      return;
    }
    setBusy('add');
    setError(null);
    try {
      const result = await api.addSocialAccount({
        provider: addProvider,
        username: addUsername.trim() || undefined,
        email: addEmail.trim() || undefined,
        label: addLabel.trim() || undefined,
      });
      setAddUsername('');
      setAddEmail('');
      setAddLabel('');
      setNote('Added. Open the link to let the network know.');
      openLink(result.connectUrl);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const mailboxes = accounts.filter((a) => a.account_type === 'mailbox');
  const channels = accounts.filter((a) => a.account_type !== 'mailbox');

  function statusChip(status: string) {
    if (status === 'connected') return <span className="chip ok"><span className="dot" />connected</span>;
    if (status === 'needs-reconnect') {
      return <span className="chip warn"><span className="dot" />needs reconnect</span>;
    }
    if (status === 'pending') return <span className="chip"><span className="dot" />waiting for approval</span>;
    return <span className="chip bad"><span className="dot" />{status}</span>;
  }

  return (
    <div className="grid-2">
      <div>
        <div className="panel">
          <div className="panel-head">
            <h2>Your channels</h2>
            <div className="row">
              {defaults && defaults.provider ? (
                <span className="chip live">
                  <span className="dot" />
                  publishes to {defaults.provider}
                </span>
              ) : null}
              <button className="btn btn-sm" onClick={() => void runSync()} disabled={busy === 'sync'}>
                <IconRefresh size={14} /> Sync now
              </button>
            </div>
          </div>
          <div className="panel-body">
            {error ? (
              <div className="banner">
                <IconAlert size={17} />
                <p>{error}</p>
              </div>
            ) : null}
            {note ? (
              <div className="banner banner-ok">
                <IconCheck size={17} />
                <p>{note}</p>
              </div>
            ) : null}
            {sync ? (
              <p className="tiny muted" style={{ marginBottom: 12 }}>
                Sync found <b>{sync.found}</b> account(s) at {sync.syncedAt}
                {sync.errors && sync.errors.length ? ' — ' + sync.errors.join('; ') : ''}
              </p>
            ) : null}

            {accounts.length === 0 ? (
              <div className="empty">
                <strong>Nothing connected yet</strong>
                <p>
                  Pick a network on the right and say yes there. The studio pulls
                  your channels in and keeps them in step.
                </p>
              </div>
            ) : null}

            {channels.map((a) => (
              <div className="acct" key={a.id}>
                <div className="acct-main">
                  <div className="acct-name">
                    {a.label || a.username || a.provider}
                    <span className="acct-provider">{a.provider}</span>
                  </div>
                  <div className="acct-sub">
                    {a.username ? '@' + a.username : a.email || a.external_id || ''}
                  </div>
                </div>
                <div className="acct-side">
                  {statusChip(a.status)}
                  {a.status === 'needs-reconnect' ? (
                    <button
                      className="btn btn-sm"
                      onClick={() => void reconnect(a)}
                      disabled={busy === a.id}
                    >
                      <IconLink size={13} /> Reconnect
                    </button>
                  ) : null}
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => void remove(a)}
                    disabled={busy === a.id}
                    aria-label={'remove ' + (a.label || a.provider)}
                  >
                    <IconTrash size={13} />
                  </button>
                </div>
              </div>
            ))}

            {mailboxes.length ? (
              <div className="acct-group">Mailboxes</div>
            ) : null}
            {mailboxes.map((a) => (
              <div className="acct" key={a.id}>
                <div className="acct-main">
                  <div className="acct-name">
                    {a.email || a.label}
                    <span className="acct-provider">{a.provider}</span>
                  </div>
                  <div className="acct-sub">{a.label || a.email}</div>
                </div>
                <div className="acct-side">
                  {statusChip(a.status)}
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => void remove(a)}
                    disabled={busy === a.id}
                    aria-label={'remove ' + (a.email || a.provider)}
                  >
                    <IconTrash size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <h2>Add an account</h2>
            <p className="panel-note">A second Gmail, an Outlook mailbox, another page</p>
          </div>
          <div className="panel-body">
            <div className="field-row">
              <div className="field">
                <label htmlFor="add-provider">Network</label>
                <select
                  id="add-provider"
                  value={addProvider}
                  onChange={(e) => setAddProvider(e.target.value)}
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="add-username">Handle on that network</label>
                <input
                  id="add-username"
                  type="text"
                  value={addUsername}
                  placeholder="your.studio"
                  onChange={(e) => setAddUsername(e.target.value)}
                />
              </div>
            </div>
            <div className="field-row">
              <div className="field">
                <label htmlFor="add-email">Email address (for a mailbox)</label>
                <input
                  id="add-email"
                  type="email"
                  value={addEmail}
                  placeholder="me@gmail.com"
                  onChange={(e) => setAddEmail(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="add-label">Name for it (optional)</label>
                <input
                  id="add-label"
                  type="text"
                  value={addLabel}
                  placeholder="Work mail"
                  onChange={(e) => setAddLabel(e.target.value)}
                />
              </div>
            </div>
            <button
              className="btn btn-primary"
              onClick={() => void addAccount()}
              disabled={busy === 'add'}
            >
              <IconPlus size={15} /> Add and connect
            </button>
            <p className="tiny muted" style={{ marginTop: 10 }}>
              ClipForge never holds your passwords. The network asks you itself, and
              ClipForge only keeps the list of what you connected. Name the account
              and the studio matches it to the channel Postiz knows about — one
              person's pages never land in another person's list.
            </p>
          </div>
        </div>
      </div>

      <div>
        <div className="panel">
          <div className="panel-head">
            <h2>Connect a network</h2>
            <p className="panel-note">One click, then say yes on the network</p>
          </div>
          <div className="panel-body">
            <div className="prov-grid">
              {providers.map((p) => (
                <div className="prov" key={p.id}>
                  <div className="prov-top">
                    <div className="prov-name">{p.name}</div>
                    {p.connected > 0 ? (
                      <span className="chip ok">
                        <span className="dot" />
                        {p.connected}
                      </span>
                    ) : (
                      <span className="prov-state">not linked</span>
                    )}
                  </div>
                  <div className="prov-sub">
                    {p.category === 'email' ? 'mailbox' : p.accountType}
                  </div>
                  <button
                    className="btn btn-sm"
                    onClick={() => void connect(p)}
                    disabled={busy === p.id}
                  >
                    <IconLink size={13} /> Connect
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}