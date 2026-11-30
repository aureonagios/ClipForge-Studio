import fs from 'node:fs';
import { config } from '../config.ts';
import { run, runOrThrow } from './ffmpeg.ts';

export interface Word {
  start: number;
  end: number;
  word: string;
}

export interface CaptionCue {
  start: number;
  end: number;
  text: string;
  words?: Word[];
}

export interface CaptionStyle {
  /** `karaoke` highlights word by word; `block` shows one phrase at a time. */
  mode: 'karaoke' | 'block';
  fontName: string;
  fontSize: number;
  primary: string;
  highlight: string;
  outline: number;
  shadow: number;
  marginV: number;
}

export const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  mode: 'karaoke',
  fontName: 'DejaVu Sans',
  fontSize: 64,
  primary: '#FFFFFF',
  highlight: '#FFD400',
  outline: 4,
  shadow: 1,
  marginV: 260,
};

function srtTime(t: number): string {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(milli, 3)}`;
}

function assTime(t: number): string {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

export function toSrt(cues: CaptionCue[]): string {
  return (
    cues
      .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text.trim()}\n`)
      .join('\n') + '\n'
  );
}

/** Group words into readable caption lines of at most `maxChars` per line. */
function groupWords(words: Word[], maxChars = 42, maxLines = 2): CaptionCue[] {
  const cues: CaptionCue[] = [];
  let cur: Word[] = [];

  const flush = () => {
    if (!cur.length) return;
    const lines: string[] = [];
    let line = '';
    for (const w of cur) {
      const candidate = line ? `${line} ${w.word}` : w.word;
      if (candidate.length > maxChars && line) {
        lines.push(line);
        line = w.word;
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);
    const text = lines.slice(0, maxLines).join('\n');
    cues.push({ start: cur[0].start, end: cur[cur.length - 1].end, text, words: [...cur] });
    cur = [];
  };

  for (const w of words) {
    cur.push(w);
    const len = cur.reduce((n, x) => n + x.word.length + 1, 0);
    const dur = w.end - w.start;
    if ((len > maxChars * maxLines || dur > 3.5) && cur.length > 1) flush();
  }
  flush();
  return cues;
}

/** Build an ASS subtitle file with word-level karaoke highlighting. */
export function toAss(cues: CaptionCue[], style: CaptionStyle = DEFAULT_CAPTION_STYLE): string {
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    'PlayResX: 1080',
    'PlayResY: 1920',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Main,${style.fontName},${style.fontSize},${style.primary},${style.highlight},&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,${style.outline},${style.shadow},2,80,80,${style.marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = cues.map((c) => {
    const text = renderCueText(c, style);
    return `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Main,,0,0,0,,${text}`;
  });

  return [...header, ...events, ''].join('\n');
}

function renderCueText(cue: CaptionCue, style: CaptionStyle): string {
  const safe = (s: string) => s.replace(/\n/g, '\\N');
  if (style.mode !== 'karaoke' || !cue.words?.length) {
    return `{\\c${style.primary}}${safe(cue.text)}`;
  }
  let out = '';
  for (const w of cue.words) {
    const durCs = Math.max(1, Math.round((w.end - w.start) * 100));
    out += `{\\c${style.highlight}\\k${durCs}}${safe(w.word)} `;
  }
  out += `{\\c${style.primary}}`;
  return out.trim();
}

/** Parse an SRT or WebVTT file into cues. */
export function parseSubtitleFile(text: string): CaptionCue[] {
  const cues: CaptionCue[] = [];
  const normalised = text.replace(/^WEBVTT.*$/m, '').replace(/\r/g, '');
  const blocks = normalised.split(/\n\s*\n/);
  const timeRe = /(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})/;

  const toSec = (s: string): number => {
    const m = s.replace(',', '.').match(/(\d+):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/);
    if (!m) return 0;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4] ?? 0) / 1000;
  };

  for (const block of blocks) {
    const m = block.match(timeRe);
    if (!m) continue;
    const body = block.slice((block.indexOf(m[0]) + m[0].length)).trim();
    if (!body) continue;
    cues.push({ start: toSec(m[1]), end: toSec(m[2]), text: body.replace(/\n/g, ' ') });
  }
  return cues;
}

/**
 * Transcribe a media file.
 *
 * Providers are tried in order of fidelity and each one degrades cleanly:
 *   1. a subtitle file the user uploaded alongside the video
 *   2. the DigiClip engine (offline whisper.cpp) when it is installed
 *   3. a local `whisper` CLI
 *   4. an OpenAI-compatible transcription endpoint
 *
 * When none of them are available the clip still renders — it just ships
 * without burned-in subtitles, and the clip row records `captions: "none"`.
 */
export async function transcribe(
  file: string,
  opts: { subtitleFile?: string | null; engineTranscript?: string | null } = {},
): Promise<CaptionCue[] | null> {
  if (opts.subtitleFile && fs.existsSync(opts.subtitleFile)) {
    const cues = parseSubtitleFile(fs.readFileSync(opts.subtitleFile, 'utf8'));
    if (cues.length) return cues;
  }
  if (opts.engineTranscript) {
    const cues = parseSubtitleFile(opts.engineTranscript);
    if (cues.length) return cues;
  }

  // Local whisper CLI (openai-whisper or whisper.cpp's `whisper-cli`).
  for (const bin of ['whisper', 'whisper-cli', 'whisper-cpp']) {
    const probeRes = await run('which', [bin]);
    if (probeRes.code !== 0) continue;
    try {
      const out = `${file}.${bin}.srt`;
      const res = await runOrThrow(bin, ['-f', file, '-osrt', '-of', `${file}.${bin}`, '-l', 'auto'], {
        timeoutMs: 60 * 60 * 1000,
      });
      void res;
      if (fs.existsSync(out)) {
        const cues = parseSubtitleFile(fs.readFileSync(out, 'utf8'));
        if (cues.length) return cues;
      }
    } catch {
      // try the next provider
    }
  }

  // OpenAI-compatible transcription endpoint.
  if (config.llm.apiKey) {
    try {
      const res = await run('curl', [
        '-sS', '-X', 'POST',
        `${config.llm.baseUrl}/audio/transcriptions`,
        '-H', `Authorization: Bearer ${config.llm.apiKey}`,
        '-H', 'Content-Type: multipart/form-data',
        '-F', `file=@${file}`,
        '-F', 'model=whisper-1',
        '-F', 'response_format=vtt',
      ], { timeoutMs: 30 * 60 * 1000 });
      if (res.code === 0 && res.stdout.trim()) {
        const cues = parseSubtitleFile(res.stdout);
        if (cues.length) return cues;
      }
    } catch {
      // fall through
    }
  }

  return null;
}

/** Write an SRT and an ASS file next to the clip. */
export function writeCaptionFiles(
  outDir: string,
  baseName: string,
  cues: CaptionCue[],
  style: CaptionStyle = DEFAULT_CAPTION_STYLE,
): { srt: string; ass: string } {
  const srt = `${outDir}/${baseName}.srt`;
  const ass = `${outDir}/${baseName}.ass`;
  fs.writeFileSync(srt, toSrt(cues), 'utf8');
  fs.writeFileSync(ass, toAss(cues, style), 'utf8');
  return { srt, ass };
}
