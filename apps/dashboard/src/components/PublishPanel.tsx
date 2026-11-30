import { api } from '../api/client.ts';
import type { PublishEntry } from '../types.ts';
import { IconRefresh } from './Icons.tsx';

const STATUS_CLASS: Record<string, string> = {
  queued: 'warn',
  sending: 'live',
  published: 'ok',
  failed: 'bad',
};

export function PublishPanel({
  queue,
  onChanged,
}: {
  queue: PublishEntry[];
  onChanged: () => void;
}) {
  async function retry(id: string) {
    await api.retryPublish(id);
    onChanged();
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Publish queue</h2>
        <p className="panel-note">Handed to Postiz, or to an n8n workflow when Postiz is off</p>
      </div>
      <div className="panel-body">
        {queue.length ? (
          queue.map((q) => (
            <div className="pub-row" key={q.id}>
              <span className="pub-provider">{q.provider}</span>
              <div className="pub-main">
                <div className="pub-title">{q.clip_id}</div>
                <div className="pub-sub">
                  {q.integration_id}
                  {q.account ? ` · ${q.account}` : ''}
                  {q.scheduled_at ? ` · scheduled ${q.scheduled_at}` : ''}
                  {q.error ? ` · ${q.error}` : ''}
                </div>
              </div>
              <span className={`chip ${STATUS_CLASS[q.status] ?? ''}`}>
                <span className="dot" />
                {q.status}
              </span>
              {q.status === 'failed' ? (
                <button className="btn btn-sm" onClick={() => void retry(q.id)}>
                  <IconRefresh size={13} /> Retry
                </button>
              ) : null}
            </div>
          ))
        ) : (
          <div className="empty">
            <strong>Nothing queued</strong>
            Hit “Publish” on a clip to push it to your channels.
          </div>
        )}
      </div>
    </div>
  );
}
