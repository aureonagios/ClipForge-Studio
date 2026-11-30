import type { EngineInfo, IntegrationStatus } from '../types.ts';
import { IconCheck, IconPlug, IconX } from './Icons.tsx';

export function IntegrationsPanel({
  integrations,
  engines,
}: {
  integrations: IntegrationStatus[];
  engines: EngineInfo[];
}) {
  return (
    <div className="grid-2">
      <div className="panel">
        <div className="panel-head">
          <h2>Connected services</h2>
          <p className="panel-note">Checked live against the API</p>
        </div>
        <div className="panel-body">
          <div className="integrations">
            {integrations.map((i) => (
              <div className="int-card" key={i.name}>
                <div className="int-head">
                  <span className="int-name">{i.name}</span>
                  <span className={`chip ${i.status === 'ok' ? 'ok' : i.status === 'unconfigured' ? 'warn' : 'bad'}`}>
                    <span className="dot" />
                    {i.status}
                  </span>
                </div>
                <p className="int-detail">{i.detail ?? 'No detail available.'}</p>
                {i.url ? <p className="int-url">{i.url}</p> : null}
                {i.name === 'n8n' && i.hasWebhook ? (
                  <p className="int-url">webhook: configured</p>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h2>Engines</h2>
          <p className="panel-note">Which renderer is available on this machine</p>
        </div>
        <div className="panel-body">
          <div className="integrations">
            {engines.map((e) => (
              <div className="int-card" key={e.id}>
                <div className="int-head">
                  <span className="int-name">{e.name}</span>
                  {e.available ? (
                    <span className="chip ok">
                      <IconCheck size={12} /> ready
                    </span>
                  ) : (
                    <span className="chip warn">
                      <IconX size={12} /> offline
                    </span>
                  )}
                </div>
                <p className="int-detail">
                  {e.reason ?? (e.version ? `version ${e.version}` : 'Available.')}
                </p>
                <p className="int-url">
                  transcripts: {e.transcripts ? 'yes' : 'no'} · smart framing: {e.smartFraming ? 'yes' : 'no'}
                </p>
              </div>
            ))}
          </div>

          <div className="int-card" style={{ marginTop: 16, display: 'flex', gap: 11 }}>
            <span style={{ color: 'var(--signal)' }}>
              <IconPlug size={17} />
            </span>
            <p className="int-detail">
              ClipForge never talks to a social network directly. Postiz owns the accounts and the
              schedule; n8n runs the workflows around it. If Postiz is not configured, a clip is
              handed to the n8n webhook instead.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
