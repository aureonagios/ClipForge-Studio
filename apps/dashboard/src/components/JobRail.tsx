import type { Job } from '../types.ts';
import { IconAlert, IconCheck, IconClock, IconScissors } from './Icons.tsx';

function chipFor(job: Job): { cls: string; label: string } {
  switch (job.status) {
    case 'done':
      return { cls: 'ok', label: 'done' };
    case 'running':
      return { cls: 'live', label: job.stage || 'running' };
    case 'failed':
      return { cls: 'bad', label: 'failed' };
    case 'queued':
      return { cls: 'warn', label: 'queued' };
    default:
      return { cls: '', label: job.status };
  }
}

export function JobRail({ jobs, onCancel }: { jobs: Job[]; onCancel: (id: string) => void }) {
  if (!jobs.length) {
    return (
      <div className="empty">
        <strong>No render jobs yet</strong>
        Add a source and press “Forge clips” to start.
      </div>
    );
  }

  return (
    <div className="jobs">
      {jobs.map((job) => {
        const chip = chipFor(job);
        return (
          <div key={job.id} className={`job ${job.status}`}>
            <div className="job-top">
              <span className="job-stage">{job.mode === 'both' ? 'Shorts + long-form' : job.mode}</span>
              <span className={`chip ${chip.cls}`}>
                <span className="dot" />
                {chip.label}
              </span>
            </div>
            <div className="forge">
              <div className="forge-fill" style={{ width: `${Math.round(job.progress * 100)}%` }} />
            </div>
            <div className="job-top" style={{ marginTop: 8 }}>
              <span className="job-id">
                {job.id} · {Math.round(job.progress * 100)}%
              </span>
              {job.status === 'running' || job.status === 'queued' ? (
                <button className="btn btn-sm btn-ghost" onClick={() => onCancel(job.id)}>
                  Cancel
                </button>
              ) : job.status === 'done' ? (
                <span className="job-id">
                  <IconCheck size={12} /> {job.clips?.length ?? 0} clips
                </span>
              ) : null}
            </div>
            {job.error ? (
              <div className="job-err">
                <IconAlert size={12} /> {job.error}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function JobEmptyIcon() {
  return <IconScissors size={16} />;
}

export function JobClock() {
  return <IconClock size={12} />;
}
