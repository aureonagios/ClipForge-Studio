import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { run, runOrThrow } from './ffmpeg.ts';

export interface IngestResult {
  file: string;
  title: string;
  platform: string | null;
  bytes: number;
}

const PLATFORM_PATTERNS: Array<[RegExp, string]> = [
  [/(?:youtube\.com|youtu\.be)/i, 'youtube'],
  [/(?:vimeo\.com)/i, 'vimeo'],
  [/(?:twitch\.tv)/i, 'twitch'],
  [/(?:kick\.com)/i, 'kick'],
  [/(?:tiktok\.com)/i, 'tiktok'],
  [/(?:instagram\.com|instagrame\.com)/i, 'instagram'],
  [/(?:facebook\.com|fb\.watch)/i, 'facebook'],
  [/(?:twitter\.com|x\.com)/i, 'x'],
  [/(?:reddit\.com)/i, 'reddit'],
];

export function detectPlatform(url: string): string | null {
  for (const [re, name] of PLATFORM_PATTERNS) if (re.test(url)) return name;
  return null;
}

function safeStem(url: string): string {
  const base = path.basename(new URL(url).pathname) || 'source';
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60) || 'source';
}

/**
 * Fetch a remote video.
 *
 * For platform URLs we shell out to yt-dlp, which handles the signed stream
 * URLs and the platform-specific extractors. For direct media URLs we stream
 * the file ourselves.
 */
export async function ingestUrl(url: string, destDir: string): Promise<IngestResult> {
  fs.mkdirSync(destDir, { recursive: true });
  const platform = detectPlatform(url);

  const ytDlpAvailable = (await run('which', [config.media.ytDlp])).code === 0;

  if (platform && ytDlpAvailable) {
    const outTpl = path.join(destDir, '%(id)s.%(ext)s');
    const res = await runOrThrow(
      config.media.ytDlp,
      [
        '--no-playlist',
        '--no-progress',
        '--restrict-filenames',
        '-f', 'bv*[height<=1080]+ba/b[height<=1080]/b',
        '--merge-output-format', 'mp4',
        '-o', outTpl,
        url,
      ],
      { timeoutMs: 3 * 60 * 60 * 1000 },
    );
    void res;
    const produced = fs
      .readdirSync(destDir)
      .filter((f) => /\.(mp4|mkv|webm|mov)$/i.test(f))
      .map((f) => path.join(destDir, f));
    if (!produced.length) throw new Error('yt-dlp produced no media file');
    const file = produced[0];
    return {
      file,
      title: path.basename(file, path.extname(file)),
      platform,
      bytes: fs.statSync(file).size,
    };
  }

  // Direct download.
  const ext = (new URL(url).pathname.match(/\.(mp4|mkv|webm|mov|m4v)$/i)?.[1] ?? 'mp4');
  const file = path.join(destDir, `${safeStem(url)}.${ext}`);
  const res = await run(
    'curl',
    ['-sSL', '--fail', '--max-time', '7200', '-o', file, url],
    { timeoutMs: 2 * 60 * 60 * 1000 + 60_000 },
  );
  if (res.code !== 0) {
    throw new Error(
      platform
        ? `could not fetch ${platform} URL — install yt-dlp (pip install yt-dlp) so the platform extractor can run`
        : `download failed: ${res.stderr.slice(-400)}`,
    );
  }
  return { file, title: path.basename(file, path.extname(file)), platform, bytes: fs.statSync(file).size };
}

/** Copy an uploaded file into the media store. */
export async function ingestUpload(srcPath: string, destDir: string, originalName?: string): Promise<IngestResult> {
  fs.mkdirSync(destDir, { recursive: true });
  const ext = path.extname(originalName ?? srcPath) || '.mp4';
  const stem = path.basename(originalName ?? srcPath, path.extname(originalName ?? srcPath)).replace(/[^a-zA-Z0-9._-]/g, '_');
  const file = path.join(destDir, `${stem}${ext}`);
  fs.copyFileSync(srcPath, file);
  return { file, title: stem, platform: null, bytes: fs.statSync(file).size };
}
