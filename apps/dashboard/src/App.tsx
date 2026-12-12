import { useEffect, useMemo, useState } from 'react';
import { api, hasApiKey } from './api/client.ts';
import { ChatPanel } from './components/ChatPanel.tsx';
import { ClipGrid } from './components/ClipGrid.tsx';
import { IntegrationsPanel } from './components/IntegrationsPanel.tsx';
import { JobRail } from './components/JobRail.tsx';
import { LockScreen } from './components/LockScreen.tsx';
import { PublishPanel } from './components/PublishPanel.tsx';
import { SourcePanel } from './components/SourcePanel.tsx';
import { SystemPanel } from './components/SystemPanel.tsx';
import {
  IconAlert,
  IconChat,
  IconFilm,
  IconLink,
  IconPlug,
  IconPulse,
  IconRefresh,
  IconScissors,
  IconSend,
  IconSpark,
} from './components/Icons.tsx';
import { useStudio } from './state/useStudio.ts';

type View = 'studio' | 'sources' | 'publish' | 'chat' | 'system' | 'integrations';

const VIEWS: Array<{ id: View; label: string; icon: typeof IconScissors }> = [
  { id: 'studio', label: 'Studio', icon: IconScissors },
  { id: 'sources', label: 'Sources', icon: IconLink },
  { id: 'publish', label: 'Publish', icon: IconSend },
  { id: 'chat', label: 'Chat', icon: IconChat },
  { id: 'system', label: 'System', icon: IconPulse },
  { id: 'integrations', label: 'Integrations', icon: IconPlug },
];

export function App() {
  const studio = useStudio();
  const [view, setView] = useState<View>('studio');
  const [sourceId, setSourceId] = useState('');
  const [count, setCount] = useState(3);
  const [targetSec, setTargetSec] = useState(30);
  const [mode, setMode] = useState<'clips' | 'both'>('clips');
  const [headline, setHeadline] = useState('');
  const [engine, setEngine] = useState<'auto' | 'ffmpeg' | 'digiclip'>('auto');
  const [forgeError, setForgeError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);

  // Does this API want a key? If it does and we have not got one, the
  // studio stays behind the lock.
  useEffect(() => {
    void api
      .authStatus()
      .then((s) => setLocked(s.required && !hasApiKey()))
      .catch(() => setLocked(false));
  }, []);

  const unauthorized = studio.errorStatus === 401;

  const readySources = useMemo(
    () => studio.sources.filter((s) => s.status === 'ready'),
    [studio.sources],
  );
  const activeSource = sourceId || readySources[0]?.id || '';

  const counts: Record<View, number> = {
    studio: studio.clips.length,
    sources: studio.sources.length,
    publish: studio.queue.filter((q) => q.status !== 'published').length,
    chat: 0,
    system: 0,
    integrations: studio.integrations.length,
  };

  async function forge() {
    if (!activeSource) return;
    setForgeError(null);
    studio.setBusy('forge');
    try {
      await api.createJob({
        sourceId: activeSource,
        mode,
        count,
        targetSec,
        minSec: Math.max(8, Math.round(targetSec * 0.5)),
        maxSec: Math.round(targetSec * 1.8),
        engine,
        headline: headline.trim() || undefined,
        progressBar: true,
        fit: 'blur',
      });
      await studio.refresh();
    } catch (e) {
      setForgeError((e as Error).message);
    } finally {
      studio.setBusy(null);
    }
  }

  async function cancel(id: string) {
    await api.cancelJob(id);
    await studio.refresh();
  }

  if (locked || unauthorized) {
    return (
      <LockScreen
        onUnlock={() => {
          setLocked(false);
          void studio.refresh();
        }}
      />
    );
  }

  return (
    <div className="shell">
      <aside className="rail">
        <div className="brand">
          <IconSpark size={26} />
          <div>
            <div className="brand-name">ClipForge</div>
            <div className="brand-sub">studio</div>
          </div>
        </div>

        <nav className="rail-nav">
          {VIEWS.map((v) => {
            const Icon = v.icon;
            return (
              <button
                key={v.id}
                className="rail-btn"
                aria-current={view === v.id}
                onClick={() => setView(v.id)}
              >
                <Icon size={16} />
                {v.label}
                {counts[v.id] ? <span className="rail-count">{counts[v.id]}</span> : null}
              </button>
            );
          })}
        </nav>

        <div className="rail-foot">
          <div>
            queue <b>{studio.status?.queue.running ?? 0}</b> running /{' '}
            <b>{studio.status?.queue.pending ?? 0}</b> pending
          </div>
          <div>
            clips <b>{studio.clips.length}</b>
          </div>
          <div style={{ marginTop: 6, opacity: 0.75 }}>
            ClipForge Studio · v1.0.0
          </div>
        </div>
      </aside>

      <main className="main">
        {studio.error ? (
          <div className="banner">
            <IconAlert size={17} />
            <p>
              <strong>API unreachable.</strong> {studio.error}
            </p>
          </div>
        ) : null}

        {view === 'studio' ? (
          <>
            <header className="topbar">
              <div>
                <h1 className="page-title">Turn one long video into a week of content</h1>
                <p className="page-sub">
                  ClipForge finds the strongest moments, cuts them to 9:16 with the audio
                  normalised for feeds, and hands them to Postiz or n8n for publishing — all from
                  this one screen.
                </p>
              </div>
              <div className="topbar-right">
                <button className="btn" onClick={() => void studio.refresh()}>
                  <IconRefresh size={15} /> Refresh
                </button>
              </div>
            </header>

            <div className="stats" style={{ marginBottom: 20 }}>
              <div className="stat">
                <div className="stat-k">Clips</div>
                <div className="stat-v">{studio.clips.length}</div>
                <div className="stat-sub">ready to publish</div>
              </div>
              <div className="stat">
                <div className="stat-k">Jobs</div>
                <div className="stat-v">{studio.jobs.length}</div>
                <div className="stat-sub">
                  {studio.status?.jobs.running ?? 0} running
                </div>
              </div>
              <div className="stat">
                <div className="stat-k">Sources</div>
                <div className="stat-v">{studio.sources.length}</div>
                <div className="stat-sub">{readySources.length} ready</div>
              </div>
              <div className="stat">
                <div className="stat-k">Engine</div>
                <div className="stat-v" style={{ fontSize: 19 }}>
                  {studio.status?.engines.find((e) => e.available && e.id === 'digiclip')
                    ? 'DigiClip'
                    : 'ffmpeg'}
                </div>
                <div className="stat-sub">renderer in use</div>
              </div>
            </div>

            <div className="grid-2">
              <div>
                <div className="panel">
                  <div className="panel-head">
                    <h2>Forge clips</h2>
                    <p className="panel-note">Pick a source, set the shape of the cut</p>
                  </div>
                  <div className="panel-body">
                    <div className="field">
                      <label htmlFor="forge-src">Source</label>
                      <select
                        id="forge-src"
                        value={activeSource}
                        onChange={(e) => setSourceId(e.target.value)}
                      >
                        {readySources.length === 0 ? (
                          <option value="">— no ready source —</option>
                        ) : null}
                        {readySources.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.title} ({Math.round(s.duration_sec ?? 0)}s)
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="field-row">
                      <div className="field">
                        <label htmlFor="forge-count">Clips</label>
                        <input
                          id="forge-count"
                          type="number"
                          min={1}
                          max={10}
                          value={count}
                          onChange={(e) => setCount(Number(e.target.value))}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="forge-len">Target length (s)</label>
                        <input
                          id="forge-len"
                          type="number"
                          min={10}
                          max={120}
                          value={targetSec}
                          onChange={(e) => setTargetSec(Number(e.target.value))}
                        />
                      </div>
                    </div>

                    <div className="field-row-3">
                      <div className="field">
                        <label htmlFor="forge-mode">Output</label>
                        <select
                          id="forge-mode"
                          value={mode}
                          onChange={(e) => setMode(e.target.value as 'clips' | 'both')}
                        >
                          <option value="clips">Shorts only</option>
                          <option value="both">Shorts + long cut</option>
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor="forge-engine">Engine</label>
                        <select
                          id="forge-engine"
                          value={engine}
                          onChange={(e) => setEngine(e.target.value as typeof engine)}
                        >
                          <option value="auto">Auto</option>
                          <option value="ffmpeg">Built-in ffmpeg</option>
                          <option value="digiclip">DigiClip CLI</option>
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor="forge-fit">Fit</label>
                        <select id="forge-fit" defaultValue="blur" disabled>
                          <option value="blur">Blurred pad</option>
                        </select>
                      </div>
                    </div>

                    <div className="field">
                      <label htmlFor="forge-headline">Headline overlay (optional)</label>
                      <input
                        id="forge-headline"
                        type="text"
                        maxLength={120}
                        placeholder="THE MOMENT THAT CHANGED EVERYTHING"
                        value={headline}
                        onChange={(e) => setHeadline(e.target.value)}
                      />
                    </div>

                    {forgeError ? <div className="banner"><p>{forgeError}</p></div> : null}

                    <button
                      className="btn btn-primary btn-block"
                      onClick={() => void forge()}
                      disabled={!activeSource || studio.busy === 'forge'}
                    >
                      <IconScissors size={15} /> Forge clips
                    </button>
                  </div>
                </div>

                <div className="panel">
                  <div className="panel-head">
                    <h2>Render queue</h2>
                    <p className="panel-note">Live progress of every job</p>
                  </div>
                  <div className="panel-body">
                    <JobRail jobs={studio.jobs} onCancel={(id) => void cancel(id)} />
                  </div>
                </div>
              </div>

              <div>
                <div className="panel">
                  <div className="panel-head">
                    <h2>Clips</h2>
                    <p className="panel-note">
                      <IconFilm size={12} /> {studio.clips.length} rendered
                    </p>
                  </div>
                  <div className="panel-body">
                    <ClipGrid clips={studio.clips} onChanged={() => void studio.refresh()} />
                  </div>
                </div>
              </div>
            </div>
          </>
        ) : null}

        {view === 'sources' ? (
          <>
            <header className="topbar">
              <div>
                <h1 className="page-title">Sources</h1>
                <p className="page-sub">
                  Every video you have pulled in. The first step is always getting the long cut in
                  here.
                </p>
              </div>
            </header>
            <SourcePanel
              sources={studio.sources}
              onCreated={() => void studio.refresh()}
              busy={studio.busy}
            />
          </>
        ) : null}

        {view === 'publish' ? (
          <>
            <header className="topbar">
              <div>
                <h1 className="page-title">Publish</h1>
                <p className="page-sub">
                  Clips leave the studio here and reach your channels through Postiz, or through
                  an n8n workflow when you want the approval step in between.
                </p>
              </div>
            </header>
            <PublishPanel queue={studio.queue} onChanged={() => void studio.refresh()} />
          </>
        ) : null}

        {view === 'chat' ? (
          <>
            <header className="topbar">
              <div>
                <h1 className="page-title">Chat</h1>
                <p className="page-sub">
                  The studio agent can see everything and act on it — it cuts, it queues, it
                  retries. Give it a job, or let it run one on its own.
                </p>
              </div>
            </header>
            <ChatPanel onChanged={() => void studio.refresh()} />
          </>
        ) : null}

        {view === 'system' ? (
          <>
            <header className="topbar">
              <div>
                <h1 className="page-title">System</h1>
                <p className="page-sub">
                  Every part of ClipForge — the database, the render engines, the workflow engine,
                  Postiz, the publish scheduler and the agent — and whether it is healthy right
                  now.
                </p>
              </div>
            </header>
            <SystemPanel />
          </>
        ) : null}

        {view === 'integrations' ? (
          <>
            <header className="topbar">
              <div>
                <h1 className="page-title">Integrations</h1>
                <p className="page-sub">
                  What ClipForge is wired to, and what it can reach right now.
                </p>
              </div>
            </header>
            <IntegrationsPanel
              integrations={studio.integrations}
              engines={studio.status?.engines ?? []}
            />
          </>
        ) : null}
      </main>
    </div>
  );
}
