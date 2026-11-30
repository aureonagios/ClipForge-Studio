import type { Moment, MomentOptions } from '../pipeline/moments.ts';
import type { RenderResult, ShortRenderOptions } from '../pipeline/render.ts';

export interface EngineCapabilities {
  name: string;
  /** Can this engine run right now? */
  available: boolean;
  /** Why it is unavailable, for the dashboard. */
  reason?: string;
  /** Does it produce a transcript we can burn in? */
  transcripts: boolean;
  /** Does it do face tracking / smart reframing? */
  smartFraming: boolean;
  version?: string;
}

export interface ClipEngine {
  readonly id: string;
  capabilities(): Promise<EngineCapabilities>;
  pickMoments(input: string, opts: Partial<MomentOptions>): Promise<Moment[]>;
  render(input: string, output: string, opts: ShortRenderOptions): Promise<RenderResult>;
  /** Optional transcript output produced by the engine (SRT or VTT text). */
  transcript?(input: string, outDir: string): Promise<string | null>;
}

export interface EngineSelection {
  engine: ClipEngine;
  reason: string;
}
