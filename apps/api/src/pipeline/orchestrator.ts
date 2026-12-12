import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { all, get, parseJson, run as dbRun } from '../db/index.ts';
import { newId, nowIso } from '../lib/ids.ts';
import { createLogger } from '../lib/logger.ts';
import { selectEngine } from '../engines/index.ts';
import { probe } from './ffmpeg.ts';
import type { Moment } from './moments.ts';
import { DEFAULT_MOMENT_OPTIONS } from './moments.ts';
import { transcribe, writeCaptionFiles } from './captions.ts';
import { renderLong, renderShort, renderThumbnail } from './render.ts';
import { N8nIntegration } from '../integrations/n8n.ts';
import { clipforgeUrl } from '../integrations/types.ts';

const log = createLogger('orchestrator');

export interface JobRow {
  id: string;
  source_id: string;
  status: string;
  mode: string;
  params: string;
  progress: number;
  stage: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface SourceRow {
  id: string;
  title: string;
  file_path: string | null;
  duration_sec: number | null;
  platform: string | null;
}

export interface JobParams {
  count?: number;
  targetSec?: number;
  minSec?: number;
  maxSec?: number;
  aspect?: string;
  engine?: 'ffmpeg' | 'digiclip' | 'auto';
  headline?: string;
  progressBar?: boolean;
  fit?: 'blur' | 'crop';
  subtitleFile?: string | null;
  generateLong?: boolean;
  publishTargets?: Array<{ provider: string; integrationId: string; account?: string }>;
}

function setJob(jobId: string, patch: Partial<JobRow>): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    sets.push(`${k} = ?`);
    vals.push(v);
  }
  sets.push('updated_at = ?');
  vals.push(nowIso());
  dbRun(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`, ...vals, jobId);
}

/** Pull a short title and caption out of the moment using its own signals. */
function buildCopy(moment: Moment, sourceTitle: string, index: number): { title: string; caption: string; hashtags: string[] } {
  const base = sourceTitle.trim() || 'Untitled';
  const mm = Math.floor(moment.startSec / 60);
  const ss = Math.floor(moment.startSec % 60);
  const stamp = `${mm}:${String(ss).padStart(2, '0')}`;
  const angle = moment.reasons[0] ?? 'highlight';
  const title = `${base} — ${angle} @ ${stamp}`;
  const caption = [
    angle,
    `Moment ${index + 1} from ${base}.`,
    `Watch the full video for the whole story.`,
  ].join('\n\n');
  const hashtags = ['shorts', 'clips', 'viral', 'creator'];
  return { title, caption, hashtags };
}

/**
 * Run one job end to end.
 *
 * The job is deliberately restartable: every artefact is written under
 * `data/media/<jobId>/` and every clip row is inserted as soon as it renders,
 * so a crash halfway through leaves finished clips in place.
 */
export async function runJob(jobId: string): Promise<void> {
  const job = get<JobRow>('SELECT * FROM jobs WHERE id = ?', jobId);
  if (!job) throw new Error(`job ${jobId} not found`);

  const source = get<SourceRow>('SELECT * FROM sources WHERE id = ?', job.source_id);
  if (!source) throw new Error(`source ${job.source_id} not found`);
  if (!source.file_path || !fs.existsSync(source.file_path)) {
    throw new Error('source media file is missing on disk');
  }

  const params = parseJson<JobParams>(job.params, {});
  const outDir = path.join(config.paths.media, jobId);
  fs.mkdirSync(outDir, { recursive: true });

  try {
    setJob(jobId, { status: 'running', stage: 'probing', progress: 0.05, error: null });

    const info = await probe(source.file_path);
    setJob(jobId, {
      stage: 'selecting moments',
      progress: 0.15,
    });

    const selection = await selectEngine(params.engine ?? 'auto');
    log.info(`job ${jobId} using ${selection.engine.id} — ${selection.reason}`);

    const momentOpts = {
      count: params.count ?? DEFAULT_MOMENT_OPTIONS.count,
      targetSec: params.targetSec ?? DEFAULT_MOMENT_OPTIONS.targetSec,
      minSec: params.minSec ?? DEFAULT_MOMENT_OPTIONS.minSec,
      maxSec: params.maxSec ?? DEFAULT_MOMENT_OPTIONS.maxSec,
    };

    const moments = await selection.engine.pickMoments(source.file_path, momentOpts);
    if (!moments.length) throw new Error('no moments found in the source video');
    setJob(jobId, { stage: 'rendering', progress: 0.3 });

    // Transcript — optional, degrades to "no burned captions".
    let cues = null;
    if (params.subtitleFile) {
      cues = await transcribe(source.file_path, { subtitleFile: params.subtitleFile });
    }
    if (!cues && selection.engine.transcript) {
      try {
        const txt = await selection.engine.transcript(source.file_path, outDir);
        if (txt) cues = await transcribe(source.file_path, { engineTranscript: txt });
      } catch (err) {
        log.warn(`engine transcript unavailable: ${(err as Error).message}`);
      }
    }

    const wantLong = params.generateLong ?? (job.mode === 'long' || job.mode === 'both');
    const totalUnits = moments.length + (wantLong ? 1 : 0);
    let done = 0;

    for (const [i, moment] of moments.entries()) {
      const base = `clip_${String(i + 1).padStart(2, '0')}`;
      const outFile = path.join(outDir, `${base}.mp4`);
      const thumb = path.join(outDir, `${base}.jpg`);

      await selection.engine.render(source.file_path, outFile, {
        startSec: moment.startSec,
        endSec: moment.endSec,
        subtitleFile: null,
        headline: params.headline ?? null,
        progressBar: params.progressBar ?? true,
        width: config.media.defaultWidth,
        height: config.media.defaultHeight,
        fit: params.fit ?? 'blur',
      });

      // Captions are burned in as a second pass when a transcript exists, so
      // a failed subtitle render never loses the video.
      let srtPath: string | null = null;
      if (cues) {
        const clipCues = cues
          .filter((c) => c.end > moment.startSec && c.start < moment.endSec)
          .map((c) => ({
            ...c,
            start: Math.max(0, c.start - moment.startSec),
            end: Math.max(0.1, c.end - moment.startSec),
          }));
        if (clipCues.length) {
          const files = writeCaptionFiles(outDir, base, clipCues);
          srtPath = files.srt;
          await renderShort(source.file_path, outFile, {
            startSec: moment.startSec,
            endSec: moment.endSec,
            subtitleFile: files.ass,
            headline: params.headline ?? null,
            progressBar: params.progressBar ?? true,
            width: config.media.defaultWidth,
            height: config.media.defaultHeight,
            fit: params.fit ?? 'blur',
          });
        }
      }

      await renderThumbnail(source.file_path, thumb, moment.startSec + 1).catch(() => null);

      const copy = buildCopy(moment, source.title, i);
      const clipId = newId('clip');
      dbRun(
        `INSERT INTO clips (id, job_id, source_id, kind, aspect, start_sec, end_sec, duration_sec,
           score, hook, title, caption, hashtags, file_path, thumb_path, srt_path, engine, meta, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        clipId,
        jobId,
        source.id,
        'short',
        params.aspect ?? '9:16',
        moment.startSec,
        moment.endSec,
        Math.round((moment.endSec - moment.startSec) * 100) / 100,
        moment.score,
        moment.reasons.join(', '),
        copy.title,
        copy.caption,
        JSON.stringify(copy.hashtags),
        path.relative(config.paths.media, outFile),
        path.relative(config.paths.media, thumb),
        srtPath ? path.relative(config.paths.media, srtPath) : null,
        selection.engine.id,
        JSON.stringify({ reasons: moment.reasons, captions: srtPath ? 'burned' : 'none' }),
        nowIso(),
      );

      done++;
      setJob(jobId, { progress: 0.3 + 0.6 * (done / Math.max(1, totalUnits)) });
    }

    if (wantLong) {
      const outFile = path.join(outDir, 'longform.mp4');
      await renderLong(source.file_path, outFile, {
        chapters: moments.map((m, i) => ({ startSec: m.startSec, label: `Moment ${i + 1}` })),
      });
      const copy = buildCopy(moments[0], source.title, 0);
      dbRun(
        `INSERT INTO clips (id, job_id, source_id, kind, aspect, start_sec, end_sec, duration_sec,
           score, hook, title, caption, hashtags, file_path, engine, meta, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        newId('clip'),
        jobId,
        source.id,
        'long',
        '16:9',
        0,
        info.durationSec,
        info.durationSec,
        1,
        'full video',
        `${source.title} — full cut`,
        copy.caption,
        JSON.stringify(copy.hashtags),
        path.relative(config.paths.media, outFile),
        selection.engine.id,
        JSON.stringify({ captions: 'none' }),
        nowIso(),
      );
      done++;
      setJob(jobId, { progress: 0.3 + 0.6 * (done / Math.max(1, totalUnits)) });
    }

    setJob(jobId, { status: 'done', stage: 'complete', progress: 1 });

    // Hand the finished clips to n8n so a workflow can drive the publishing.
    const clips = all<{ id: string; file_path: string; title: string; caption: string; kind: string }>(
      'SELECT id, file_path, title, caption, kind FROM clips WHERE job_id = ?',
      jobId,
    );
    const n8n = new N8nIntegration();
    for (const c of clips) {
      const abs = path.join(config.paths.media, c.file_path);
      try {
        await n8n.onClipReady({
          clipId: c.id,
          title: c.title,
          caption: c.caption,
          fileUrl: `${clipforgeUrl()}/media/${c.file_path}`,
          // The workflow branches on the clip's kind.
          kind: c.kind,
          jobId,
        });
      } catch (err) {
        log.warn(`n8n notification failed: ${(err as Error).message}`);
      }
      void abs;
    }
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    log.error(`job ${jobId} failed: ${message}`);
    setJob(jobId, { status: 'failed', stage: 'failed', error: message });
    throw err;
  }
}
