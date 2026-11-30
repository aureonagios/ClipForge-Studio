import { spawn } from 'node:child_process';
import { config } from '../config.ts';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Tail of stderr to keep (bytes). ffmpeg is chatty. */
  stderrTail?: number;
  onStdout?: (chunk: string) => void;
}

export class ProcessError extends Error {
  result: RunResult;
  cmd: string;

  constructor(message: string, result: RunResult, cmd: string) {
    super(message);
    this.name = 'ProcessError';
    this.result = result;
    this.cmd = cmd;
  }
}

/** Spawn a process, collect output, never throw unless `throwOnError`. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const { cwd, timeoutMs = 15 * 60 * 1000, stderrTail = 20_000, onStdout } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: process.env });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new ProcessError(`${cmd} timed out after ${timeoutMs}ms`, { code: -1, stdout, stderr }, cmd));
    }, timeoutMs);

    child.stdout.on('data', (d: Buffer) => {
      const s = d.toString();
      stdout += s;
      onStdout?.(s);
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > stderrTail * 2) stderr = stderr.slice(-stderrTail);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** Run and throw a ProcessError when the exit code is non-zero. */
export async function runOrThrow(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const res = await run(cmd, args, opts);
  if (res.code !== 0) {
    const tail = res.stderr.slice(-4000);
    throw new ProcessError(`${cmd} exited with ${res.code}: ${tail}`, res, cmd);
  }
  return res;
}

export interface ProbeResult {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  hasVideo: boolean;
  videoCodec?: string;
  audioCodec?: string;
  bitrate?: number;
  sizeBytes?: number;
}

/** Inspect a media file with ffprobe. */
export async function probe(file: string): Promise<ProbeResult> {
  const res = await runOrThrow(config.media.ffprobe, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    file,
  ]);

  const json = JSON.parse(res.stdout) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };

  const streams = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');

  let fps = 0;
  if (video?.r_frame_rate && typeof video.r_frame_rate === 'string') {
    const [n, d] = video.r_frame_rate.split('/').map(Number);
    fps = d ? n / d : n;
  }

  const duration = Number(json.format?.duration ?? video?.duration ?? audio?.duration ?? 0);

  return {
    durationSec: Number.isFinite(duration) ? duration : 0,
    width: Number(video?.width ?? 0),
    height: Number(video?.height ?? 0),
    fps: Number.isFinite(fps) ? Math.round(fps * 1000) / 1000 : 0,
    hasAudio: Boolean(audio),
    hasVideo: Boolean(video),
    videoCodec: typeof video?.codec_name === 'string' ? video.codec_name : undefined,
    audioCodec: typeof audio?.codec_name === 'string' ? audio.codec_name : undefined,
    bitrate: json.format?.bit_rate ? Number(json.format.bit_rate) : undefined,
    sizeBytes: json.format?.size ? Number(json.format.size) : undefined,
  };
}

/**
 * Escape a filesystem path for use inside an ffmpeg filter argument
 * (e.g. the `subtitles=` or `ass=` filter).
 */
export function escapeFilterPath(p: string): string {
  return p
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}
