import { useState } from 'react';
import { api } from '../api/client.ts';
import type { Clip } from '../types.ts';
import { IconDownload, IconSend, IconTrash } from './Icons.tsx';

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function ClipGrid({
  clips,
  onChanged,
}: {
  clips: Clip[];
  onChanged: () => void;
}) {
  const [publishing, setPublishing] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function quickPublish(clip: Clip) {
    setErr(null);
    setPublishing(clip.id);
    try {
      await api.queuePublish({
        clipId: clip.id,
        provider: 'postiz',
        integrationId: 'default',
      });
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setPublishing(null);
    }
  }

  async function remove(clip: Clip) {
    await api.deleteClip(clip.id);
    onChanged();
  }

  if (!clips.length) {
    return (
      <div className="empty">
        <strong>No clips yet</strong>
        Finished clips land here as 9:16 shorts and 16:9 long cuts.
      </div>
    );
  }

  return (
    <>
      {err ? <div className="banner"><p>{err}</p></div> : null}
      <div className="clips">
        {clips.map((clip) => {
          const wide = clip.kind === 'long';
          return (
            <article className="clip" key={clip.id}>
              <div className={`clip-frame${wide ? ' wide' : ''}`}>
                <span className="clip-badge">{clip.kind === 'long' ? 'LONG' : clip.aspect}</span>
                {clip.thumbnailUrl ? (
                  <img src={clip.thumbnailUrl} alt={clip.title} loading="lazy" />
                ) : (
                  <span className="ph">no preview</span>
                )}
                {clip.kind === 'short' ? (
                  <span className="clip-score">{(clip.score * 100).toFixed(0)}</span>
                ) : null}
              </div>
              <div className="clip-body">
                <div className="clip-title">{clip.title}</div>
                <div className="clip-meta">
                  <span>{fmtTime(clip.start_sec)} → {fmtTime(clip.end_sec)}</span>
                  <span>{clip.duration_sec.toFixed(1)}s</span>
                  <span>{clip.engine}</span>
                  {clip.published ? <span style={{ color: 'var(--forge)' }}>published</span> : null}
                </div>
                {clip.hook ? (
                  <div className="clip-tags">
                    {clip.hook.split(',').slice(0, 3).map((r) => (
                      <span className="tag" key={r}>
                        {r.trim()}
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="clip-actions">
                  {clip.url ? (
                    <a className="btn btn-sm" href={clip.url} download>
                      <IconDownload size={13} /> MP4
                    </a>
                  ) : null}
                  {clip.subtitleUrl ? (
                    <a className="btn btn-sm" href={clip.subtitleUrl} download>
                      SRT
                    </a>
                  ) : null}
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => void quickPublish(clip)}
                    disabled={publishing === clip.id}
                  >
                    <IconSend size={13} /> Publish
                  </button>
                  <button className="btn btn-sm btn-ghost" onClick={() => void remove(clip)}>
                    <IconTrash size={13} />
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
