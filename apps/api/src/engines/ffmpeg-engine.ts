import type { Moment, MomentOptions } from '../pipeline/moments.ts';
import { pickMoments } from '../pipeline/moments.ts';
import type { RenderResult, ShortRenderOptions } from '../pipeline/render.ts';
import { renderShort } from '../pipeline/render.ts';
import type { ClipEngine, EngineCapabilities } from './types.ts';

/**
 * The built-in engine. Always available, no model files, no API keys.
 *
 * It relies purely on ffmpeg/ffprobe plus a signal-processing pass over the
 * decoded audio, which is enough to find the strong moments of a talk or a
 * stream and to cut them cleanly.
 */
export class FfmpegEngine implements ClipEngine {
  readonly id = 'ffmpeg';

  async capabilities(): Promise<EngineCapabilities> {
    return {
      name: 'Built-in ffmpeg engine',
      available: true,
      transcripts: false,
      smartFraming: false,
      version: 'always-on',
    };
  }

  async pickMoments(input: string, opts: Partial<MomentOptions> = {}): Promise<Moment[]> {
    return pickMoments(input, opts);
  }

  async render(input: string, output: string, opts: ShortRenderOptions): Promise<RenderResult> {
    return renderShort(input, output, opts);
  }
}
