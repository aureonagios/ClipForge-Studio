import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import type { SystemReport } from '../types.ts';
import { IconAlert, IconPlug, IconRefresh } from './Icons.tsx';

/**
 * The whole system, in one view.
 *
 * Every piece ClipForge is made of — the database, the render engines, the
 * workflow engine, Postiz, the publish scheduler and the agent — and whether
 * it is healthy right now.
 */
export function SystemPanel() {
  const [report, setReport] = useState<SystemReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      setReport(await api.system());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, []);

  if (!report) {
    return (
      <div className="panel">
        <div className="panel-body">
          <p className="muted">{error ?? 'Reading the system…'}</p>
        </div>
      </div>
    );
  }

  const jobs = report.database.jobs.map((j) => j.status + ' ' + j.n).join(' · ') || 'none';

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <h2>Every part, right now</h2>
          <button className="btn btn-sm" onClick={() => void load()}>
            <IconRefresh size={14} /> Refresh
          </button>
        </div>
        <div className="panel-body">
          {error ? (
            <div className="banner">
              <IconAlert size={16} />
              <p>{error}</p>
            </div>
          ) : null}
          <div className="grid-3">
            <Part
              name="The API"
              ok={report.ok}
              detail={'up ' + Math.round(report.uptimeSec) + 's · queue ' + report.queue.running + '/' + report.queue.limit}
            />
            <Part
              name="The database"
              ok
              detail={
                report.database.clips +
                ' clips · ' +
                report.database.sources +
                ' sources · ' +
                jobs
              }
            />
            <Part
              name="Render engines"
              ok={report.engines.some((e) => e.available)}
              detail={report.engines.map((e) => e.id + (e.available ? ' ✓' : ' ✗')).join(' · ')}
            />
            <Part
              name="Workflow engine"
              ok={report.workflowEngine.status === 'ok'}
              detail={
                report.workflowEngine.workflows +
                ' workflow(s) · ' +
                (report.workflowEngine.status ?? 'unknown')
              }
            />
            <Part
              name="Postiz"
              ok={report.postiz.status === 'ok'}
              detail={report.postiz.status ?? 'unknown'}
            />
            <Part
              name="Publish scheduler"
              ok={report.scheduler.enabled}
              detail={
                report.scheduler.enabled
                  ? 'every ' +
                    Math.round(report.scheduler.intervalMs / 1000) +
                    's · ' +
                    report.scheduler.queue.map((q) => q.status + ' ' + q.n).join(' · ')
                  : 'off'
              }
            />
            <Part
              name="The agent"
              ok={report.agent.llm.configured}
              detail={
                report.agent.llm.configured
                  ? report.agent.llm.model + ' · ' + report.agent.tools + ' tools'
                  : 'no model configured'
              }
            />
            <Part
              name="The lock"
              ok
              detail={
                report.security.keyRequired
                  ? 'a key is required · ' + report.security.rateLimitPerMinute + ' req/min'
                  : 'open (no key set)'
              }
            />
            <Part
              name="Remote sources"
              ok={!report.security.privateSourcesAllowed}
              detail={
                report.security.privateSourcesAllowed
                  ? 'private addresses allowed'
                  : 'private addresses blocked'
              }
            />
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h2>Devices</h2>
          <span className="panel-note">{report.database.devices} registered</span>
        </div>
        <div className="panel-body">
          <p className="muted">
            The desktop shell and the Android app register here so the studio knows what is around.
          </p>
        </div>
      </div>
    </div>
  );
}

/** One row of the system report. */
function Part({ name, ok, detail }: { name: string; ok: boolean; detail: string }) {
  return (
    <div className={'part ' + (ok ? 'ok' : 'bad')}>
      <div className="row-between">
        <strong>{name}</strong>
        <span className="dot" />
      </div>
      <div className="muted tiny">{detail}</div>
    </div>
  );
}
