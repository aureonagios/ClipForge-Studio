import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import { run, runOrThrow, probe } from './ffmpeg.ts';

export interface MomentOptions {
  /** How many clips to return. */
  count: number;
  /** Target clip length in seconds. */
  targetSec: number;
  /** Minimum clip length. */
  minSec: number;
  /** Maximum clip length. */
  maxSec: number;
  /** Scene-change sensitivity, 0..1. Lower detects more cuts. */
  sceneThreshold: number;
  /** Minimum gap between two selected clips. */
  minGapSec: number;
}

export const DEFAULT_MOMENT_OPTIONS: MomentOptions = {
  count: 3,
  targetSec: 30,
  minSec: 12,
  maxSec: 60,
  sceneThreshold: 0.3,
  minGapSec: 4,
};

export interface Moment {
  startSec: number;
  endSec: number;
  score: number;
  reasons: string[];
}

export interface AudioProfile {
  /** RMS energy per analysis window (100 ms). */
  energy: number[];
  /** True where the window looks like speech. */
  speech: boolean[];
  windowSec: number;
  noiseFloor: number;
  speechFloor: number;
}

/**
 * Decode the audio track to mono 16 kHz PCM and profile it.
 *
 * We deliberately avoid a speech-to-text dependency here: the clip picker has
 * to work on machines with no model files and no API key. Energy + voice
 * activity detection is enough to find where the *loud, alive* parts of a
 * video are, and the optional LLM scorer layers hooks on top of that.
 */
export async function profileAudio(file: string, tmpDir: string): Promise<AudioProfile> {
  const raw = path.join(tmpDir, 'audio.pcm');
  await runOrThrow(config.media.ffmpeg, [
    '-v', 'error',
    '-y',
    '-i', file,
    '-vn',
    '-ac', '1',
    '-ar', '16000',
    '-f', 's16le',
    '-acodec', 'pcm_s16le',
    raw,
  ], { timeoutMs: 20 * 60 * 1000 });

  const buf = fs.readFileSync(raw);
  fs.rmSync(raw, { force: true });

  const windowSec = 0.1;
  const samplesPerWindow = Math.round(16000 * windowSec);
  const total = Math.floor(buf.length / 2);
  const energy: number[] = [];

  for (let i = 0; i + 1 < total; i += samplesPerWindow) {
    let sum = 0;
    const end = Math.min(i + samplesPerWindow, total);
    for (let j = i; j < end; j++) {
      const v = buf.readInt16LE(j * 2) / 32768;
      sum += v * v;
    }
    energy.push(Math.sqrt(sum / Math.max(1, end - i)));
  }

  const sorted = [...energy].sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
  const noiseFloor = pct(0.2);
  const speechFloor = pct(0.7);

  // A window counts as speech when it clears the noise floor by a clear
  // margin and is not near-silent.
  const speech = energy.map((e) => e > Math.max(noiseFloor * 2.2, 0.008) && e > speechFloor * 0.45);

  return { energy, speech, windowSec, noiseFloor, speechFloor };
}

/** Timestamps (seconds) where the picture cuts hard. */
export async function detectSceneCuts(file: string, threshold: number): Promise<number[]> {
  const res = await run(
    config.media.ffmpeg,
    ['-v', 'info', '-i', file, '-filter:v', `select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-'],
    { timeoutMs: 30 * 60 * 1000 },
  );

  const cuts: number[] = [];
  const re = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(res.stderr)) !== null) {
    const t = Number(m[1]);
    if (Number.isFinite(t)) cuts.push(t);
  }
  return cuts.sort((a, b) => a - b);
}

/** Normalise a value into 0..1 against an upper bound. */
function norm(v: number, max: number): number {
  if (max <= 0) return 0;
  return Math.max(0, Math.min(1, v / max));
}

/**
 * Score a candidate window.
 *
 * The weights encode what actually makes a clip travel on a short-video feed:
 * a high density of speech (people watch talking heads), real dynamic range
 * (a flat passage kills retention), a reasonable pace of visual cuts, and a
 * cold open that lands right after a beat of silence.
 */
function scoreWindow(
  start: number,
  end: number,
  audio: AudioProfile,
  cuts: number[],
): { score: number; reasons: string[] } {
  const w0 = Math.floor(start / audio.windowSec);
  const w1 = Math.min(audio.energy.length, Math.ceil(end / audio.windowSec));
  const reasons: string[] = [];

  if (w1 <= w0) return { score: 0, reasons: ['empty window'] };

  let speechCount = 0;
  let sum = 0;
  let sumSq = 0;
  let maxE = 0;
  for (let i = w0; i < w1; i++) {
    const e = audio.energy[i] ?? 0;
    if (audio.speech[i]) speechCount++;
    sum += e;
    sumSq += e * e;
    maxE = Math.max(maxE, e);
  }
  const n = w1 - w0;
  const speechRatio = speechCount / n;
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  const dynamics = norm(Math.sqrt(variance), 0.22);

  const inWindowCuts = cuts.filter((c) => c >= start && c < end).length;
  const cutPerMin = norm(inWindowCuts / ((end - start) / 60), 12);

  // A cold open is better when the clip starts right after a short pause.
  const headroom = Math.min(12, w1 - w0);
  let silenceRun = 0;
  let quietLead = 0;
  for (let i = w0; i < w0 + headroom; i++) {
    if (audio.speech[i]) {
      silenceRun = 0;
      quietLead = i - w0;
      break;
    }
    silenceRun++;
  }
  const coldOpen = silenceRun > 0 ? 1 : norm(quietLead / 12, 1);

  // Sustained energy: clips that are genuinely loud beat clips that whisper.
  const presence = norm(mean, Math.max(0.05, audio.speechFloor));

  const score =
    0.30 * speechRatio +
    0.20 * dynamics +
    0.15 * cutPerMin +
    0.18 * coldOpen +
    0.17 * presence;

  if (speechRatio > 0.55) reasons.push(`dense speech (${Math.round(speechRatio * 100)}%)`);
  if (dynamics > 0.45) reasons.push('high dynamic range');
  if (cutPerMin > 0.35) reasons.push('good visual pace');
  if (coldOpen > 0.6) reasons.push('clean cold open');
  if (presence > 0.5) reasons.push('strong audio presence');

  return { score, reasons };
}

/** Snap a cut point to the quietest 100 ms window within ±`radius` seconds. */
function snapToQuiet(audio: AudioProfile, t: number, radius = 1.5): number {
  const centre = Math.round(t / audio.windowSec);
  const span = Math.round(radius / audio.windowSec);
  let best = centre;
  let bestE = Infinity;
  for (let i = Math.max(0, centre - span); i <= Math.min(audio.energy.length - 1, centre + span); i++) {
    const e = audio.energy[i] ?? 0;
    if (e < bestE) {
      bestE = e;
      best = i;
    }
  }
  return best * audio.windowSec;
}

/**
 * Pick the strongest moments out of a source video.
 *
 * Strategy: walk candidate windows across the whole video, score each one on
 * speech density / dynamics / visual pace / cold open, then greedily keep the
 * best non-overlapping set.
 */
export async function pickMoments(file: string, opts: Partial<MomentOptions> = {}): Promise<Moment[]> {
  const o: MomentOptions = { ...DEFAULT_MOMENT_OPTIONS, ...opts };
  const info = await probe(file);
  const duration = info.durationSec;
  if (!duration || duration <= 0) return [];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-moments-'));
  try {
    const [audio, cuts] = await Promise.all([
      info.hasAudio ? profileAudio(file, tmpDir) : Promise.resolve(null),
      detectSceneCuts(file, o.sceneThreshold),
    ]);

    if (!audio) {
      // Silent source: fall back to evenly spaced windows over the video.
      const moments: Moment[] = [];
      const span = Math.min(o.maxSec, duration);
      const step = duration / (o.count + 1);
      for (let i = 1; i <= o.count; i++) {
        const s = Math.min(duration - span, step * i - span / 2);
        moments.push({ startSec: Math.max(0, s), endSec: Math.max(0, s) + span, score: 0.5, reasons: ['no audio track — evenly spaced'] });
      }
      return moments;
    }

    const stepSec = Math.max(2, o.targetSec / 6);
    const lenSec = o.targetSec;
    const candidates: Array<{ start: number; end: number; score: number; reasons: string[] }> = [];

    for (let s = 0; s + o.minSec <= duration; s += stepSec) {
      const e = Math.min(duration, s + lenSec);
      if (e - s < o.minSec) break;
      const { score, reasons } = scoreWindow(s, e, audio, cuts);
      candidates.push({ start: s, end: e, score, reasons });
    }

    candidates.sort((a, b) => b.score - a.score);

    const chosen: Moment[] = [];
    for (const c of candidates) {
      if (chosen.length >= o.count) break;
      const clash = chosen.some(
        (m) => c.start < m.endSec + o.minGapSec && c.end > m.startSec - o.minGapSec,
      );
      if (clash) continue;

      let start = snapToQuiet(audio, c.start);
      let end = snapToQuiet(audio, c.end);
      if (end - start < o.minSec) {
        start = c.start;
        end = Math.min(duration, c.start + o.minSec);
      }
      if (end - start > o.maxSec) end = start + o.maxSec;
      if (end <= start) continue;

      chosen.push({
        startSec: Math.round(start * 100) / 100,
        endSec: Math.round(end * 100) / 100,
        score: Math.round(c.score * 1000) / 1000,
        reasons: c.reasons,
      });
    }

    return chosen.sort((a, b) => a.startSec - b.startSec);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Estimate how long each clip is, for UI display. */
export function momentDuration(m: Moment): number {
  return Math.round((m.endSec - m.startSec) * 10) / 10;
}
