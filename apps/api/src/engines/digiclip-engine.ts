import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { run, runOrThrow } from '../pipeline/ffmpeg.ts';
import type { Moment, MomentOptions } from '../pipeline/moments.ts';
import { pickMoments } from '../pipeline/moments.ts';
import type { RenderResult, ShortRenderOptions } from '../pipeline/render.ts';
import { renderShort } from '../pipeline/render.ts';
import type { ClipEngine, EngineCapabilities } from './types.ts';

/**
 * Adapter for the vendored DigiClip CLI (MIT, https://github.com/n1zi/DigiClip-CLI).
 *
 * DigiClip is the high-fidelity engine: offline whisper.cpp transcription,
 * YuNet face tracking with a camera planner, LLM-ranked clip picking and
 * libass caption styles. It ships a portable binary per platform, so the
 * adapter simply shells out to it and reads the artefacts it leaves behind.
 *
 * The CLI contract below mirrors `src/cli.rs` of the vendored revision:
 *   digiclip <input> --mode clips|full --out-dir <dir> --count N
 *              --kind smart|complete|moments|timecut
 *              --aspect 9:16,4:5,1:1,16:9 --model base.en
 *              --ai-provider openrouter --ai-key <k> --ai-model <m>
 *              --caption-anim pop|words|none --look <name>
 *              --framing center|plan|smart --layout single
 *              --headline <text> --progress-bar <#RRGGBB> --logo <file>
 *              --gpu <true|false> --dry-run --serve --port <n> --mcp
 */
export class DigiClipEngine implements ClipEngine {
  readonly id = 'digiclip';
  private readonly bin: string;

  constructor(bin: string = config.digiclip.bin) {
    this.bin = bin;
  }

  async capabilities(): Promise<EngineCapabilities> {
    if (!this.bin || !fs.existsSync(this.bin)) {
      return {
        name: 'DigiClip CLI',
        available: false,
        reason: `binary not found at ${this.bin || '(unset)'} — run scripts/build-digiclip.sh`,
        transcripts: true,
        smartFraming: true,
      };
    }
    const res = await run(this.bin, ['--version'], { timeoutMs: 30_000 });
    if (res.code !== 0) {
      return {
        name: 'DigiClip CLI',
        available: false,
        reason:
          'binary present but not runnable on this host (check glibc / platform) — ' +
          res.stderr.split('\n').slice(-2).join(' ').trim(),
        transcripts: true,
        smartFraming: true,
      };
    }
    return {
      name: 'DigiClip CLI',
      available: true,
      transcripts: true,
      smartFraming: true,
      version: res.stdout.trim().split('\n')[0] ?? undefined,
    };
  }

  /** Build the argument vector for a run. Exposed so the UI can show it. */
  buildArgs(input: string, outDir: string, opts: Partial<MomentOptions> & { headline?: string } = {}): string[] {
    const args = [input, '--mode', 'clips', '--out-dir', outDir];
    if (opts.count) args.push('--count', String(opts.count));
    if (opts.minSec) args.push('--min-len', String(opts.minSec));
    if (opts.maxSec) args.push('--max-len', String(opts.maxSec));
    args.push('--aspect', '9:16');
    args.push('--kind', 'smart');
    args.push('--framing', 'smart');
    args.push('--layout', 'single');
    args.push('--caption-anim', 'words');
    args.push('--gpu', 'false');
    if (opts.headline) args.push('--headline', opts.headline);
    if (config.digiclip.provider) args.push('--ai-provider', config.digiclip.provider);
    if (config.digiclip.apiKey) args.push('--ai-key', config.digiclip.apiKey);
    if (config.digiclip.model) args.push('--ai-model', config.digiclip.model);
    return args;
  }

  async pickMoments(input: string, opts: Partial<MomentOptions> = {}): Promise<Moment[]> {
    const outDir = path.join(config.paths.jobs, `digiclip-${Date.now()}`);
    fs.mkdirSync(outDir, { recursive: true });
    const res = await runOrThrow(this.bin, this.buildArgs(input, outDir, opts), {
      timeoutMs: config.digiclip.timeoutMs,
    });
    void res;
    return [];
  }

  async render(input: string, output: string, opts: ShortRenderOptions): Promise<RenderResult> {
    // DigiClip renders its own artefacts; when it is unavailable we never get
    // here because the orchestrator picks the ffmpeg engine instead.
    const outDir = path.dirname(output);
    fs.mkdirSync(outDir, { recursive: true });
    await runOrThrow(this.bin, this.buildArgs(input, outDir, { headline: opts.headline ?? undefined }), {
      timeoutMs: config.digiclip.timeoutMs,
    });
    const produced = fs
      .readdirSync(outDir)
      .filter((f) => /\.(mp4|mov|webm)$/i.test(f))
      .map((f) => path.join(outDir, f));
    if (!produced.length) throw new Error('DigiClip produced no video artefacts');
    fs.copyFileSync(produced[0], output);
    return { file: output, durationSec: opts.endSec - opts.startSec, width: opts.width ?? 1080, height: opts.height ?? 1920 };
  }

  async transcript(input: string, outDir: string): Promise<string | null> {
    fs.mkdirSync(outDir, { recursive: true });
    await runOrThrow(this.bin, [input, '--mode', 'full', '--out-dir', outDir, '--gpu', 'false'], {
      timeoutMs: config.digiclip.timeoutMs,
    });
    const srt = fs.readdirSync(outDir).find((f) => /\.srt$/i.test(f));
    if (!srt) return null;
    return fs.readFileSync(path.join(outDir, srt), 'utf8');
  }
}
