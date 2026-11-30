import { useState } from 'react';
import { api } from '../api/client.ts';
import type { Source } from '../types.ts';
import { IconLink, IconUpload } from './Icons.tsx';

export function SourcePanel({
  sources,
  onCreated,
  busy,
}: {
  sources: Source[];
  onCreated: () => void;
  busy: string | null;
}) {
  const [url, setUrl] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [pct, setPct] = useState<number | null>(null);

  async function addByUrl() {
    if (!url.trim()) return;
    setErr(null);
    try {
      await api.addSourceUrl(url.trim());
      setUrl('');
      onCreated();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function onFile(file: File) {
    setErr(null);
    setPct(0);
    try {
      await api.uploadSource(file, setPct);
      onCreated();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setPct(null);
    }
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Sources</h2>
        <p className="panel-note">A long video becomes shorts and a long cut</p>
      </div>
      <div className="panel-body">
        <div className="field">
          <label htmlFor="src-url">Video URL</label>
          <div className="row">
            <input
              id="src-url"
              type="url"
              placeholder="https://www.youtube.com/watch?v=…"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addByUrl();
              }}
            />
            <button
              className="btn btn-dark"
              onClick={() => void addByUrl()}
              disabled={!url.trim() || busy === 'source-url'}
            >
              <IconLink size={15} /> Fetch
            </button>
          </div>
        </div>

        <div className="field">
          <label htmlFor="src-file">Or upload a file</label>
          <input
            id="src-file"
            type="file"
            accept="video/*"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onFile(f);
              e.target.value = '';
            }}
          />
          {pct !== null ? (
            <p className="tiny muted mono">Uploading… {pct}%</p>
          ) : null}
        </div>

        {err ? <div className="banner"><p>{err}</p></div> : null}

        {sources.length ? (
          <table className="table" style={{ marginTop: 8 }}>
            <thead>
              <tr>
                <th>Title</th>
                <th>Duration</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {sources.map((s) => (
                <tr key={s.id}>
                  <td>
                    <div style={{ fontWeight: 500 }}>{s.title}</div>
                    <div className="tiny muted mono">
                      {s.width}×{s.height} · {s.fps}fps · {s.has_audio ? 'audio' : 'silent'}
                    </div>
                  </td>
                  <td className="num">{Math.round(s.duration_sec ?? 0)}s</td>
                  <td>
                    <span className="chip">
                      <span className="dot" />
                      {s.platform ?? s.kind}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="empty" style={{ marginTop: 8 }}>
            <strong>No sources yet</strong>
            Paste a YouTube / Twitch link or upload a video to begin.
          </div>
        )}
      </div>
    </div>
  );
}

export function UploadIcon() {
  return <IconUpload size={15} />;
}
