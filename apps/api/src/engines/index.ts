import { createLogger } from '../lib/logger.ts';
import { DigiClipEngine } from './digiclip-engine.ts';
import { FfmpegEngine } from './ffmpeg-engine.ts';
import type { ClipEngine, EngineSelection } from './types.ts';

const log = createLogger('engines');

const ffmpeg = new FfmpegEngine();
const digiclip = new DigiClipEngine();

/**
 * Choose the engine for a job.
 *
 * DigiClip is preferred when its binary is present and runnable on this host,
 * because it brings offline transcription, face tracking and LLM-ranked clip
 * picking. Otherwise the built-in ffmpeg engine takes over — the platform
 * never refuses to work because an optional engine is missing.
 */
export async function selectEngine(preferred?: string): Promise<EngineSelection> {
  if (preferred === 'ffmpeg') {
    return { engine: ffmpeg, reason: 'engine explicitly pinned to ffmpeg' };
  }
  if (preferred === 'digiclip') {
    const caps = await digiclip.capabilities();
    if (caps.available) return { engine: digiclip, reason: `DigiClip ${caps.version ?? ''}`.trim() };
    return { engine: ffmpeg, reason: `DigiClip unavailable — ${caps.reason}` };
  }

  const caps = await digiclip.capabilities();
  if (caps.available) {
    return { engine: digiclip, reason: `DigiClip ${caps.version ?? ''}`.trim() };
  }
  log.info(`falling back to built-in engine: ${caps.reason ?? 'unknown'}`);
  return { engine: ffmpeg, reason: `built-in engine — ${caps.reason ?? 'DigiClip not available'}` };
}

export async function listEngines(): Promise<Array<Awaited<ReturnType<ClipEngine['capabilities']>> & { id: string }>> {
  const [a, b] = await Promise.all([ffmpeg.capabilities(), digiclip.capabilities()]);
  return [
    { id: 'ffmpeg', ...a },
    { id: 'digiclip', ...b },
  ];
}

export { ffmpeg, digiclip };
export type { ClipEngine, EngineSelection };
