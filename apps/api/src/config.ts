import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repo root — apps/api/src -> apps/api -> apps -> <root> */
export const REPO_ROOT = path.resolve(here, '../../..');

function envStr(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}
function envNum(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? v : fallback;
}
function envList(name: string): string[] {
  return envStr(name, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const DATA_DIR = path.resolve(envStr('CLIPFORGE_DATA_DIR', path.join(REPO_ROOT, 'data')));

export const config = {
  env: envStr('NODE_ENV', 'development'),
  host: envStr('CLIPFORGE_HOST', '0.0.0.0'),
  port: envNum('CLIPFORGE_PORT', 4318),

  paths: {
    repoRoot: REPO_ROOT,
    data: DATA_DIR,
    media: path.join(DATA_DIR, 'media'),
    jobs: path.join(DATA_DIR, 'jobs'),
    uploads: path.join(DATA_DIR, 'uploads'),
    db: path.join(DATA_DIR, 'clipforge.db'),
  },

  http: {
    corsOrigins: envList('CLIPFORGE_CORS_ORIGINS').length
      ? envList('CLIPFORGE_CORS_ORIGINS')
      : ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:4173'],
    bodyLimit: envStr('CLIPFORGE_BODY_LIMIT', '512mb'),
  },

  /** Concurrent render jobs. The reference box is 2 vCPU, so keep this low. */
  concurrency: envNum('CLIPFORGE_CONCURRENCY', 2),

  media: {
    ffmpeg: envStr('CLIPFORGE_FFMPEG', 'ffmpeg'),
    ffprobe: envStr('CLIPFORGE_FFPROBE', 'ffprobe'),
    ytDlp: envStr('CLIPFORGE_YTDLP', 'yt-dlp'),
    /** Loudness target for social delivery. */
    loudnessLufs: envNum('CLIPFORGE_LOUDNESS_LUFS', -14),
    /** Hard ceiling for true peak. */
    loudnessTp: envNum('CLIPFORGE_LOUDNESS_TP', -1.5),
    defaultWidth: envNum('CLIPFORGE_WIDTH', 1080),
    defaultHeight: envNum('CLIPFORGE_HEIGHT', 1920),
  },

  /**
   * Optional high-fidelity engine. When the DigiClip CLI binary is present and
   * runnable we hand clip selection off to it; otherwise the built-in ffmpeg
   * engine handles the whole pipeline. See docs/UPSTREAMS.md.
   */
  digiclip: {
    bin: envStr('CLIPFORGE_DIGICLIP_BIN', path.join(REPO_ROOT, 'vendor/digiclip-cli/bin/digiclip')),
    timeoutMs: envNum('CLIPFORGE_DIGICLIP_TIMEOUT_MS', 30 * 60 * 1000),
    provider: envStr('CLIPFORGE_DIGICLIP_PROVIDER', 'openrouter'),
    apiKey: envStr('CLIPFORGE_DIGICLIP_API_KEY', ''),
    model: envStr('CLIPFORGE_DIGICLIP_MODEL', ''),
  },

  postiz: {
    url: envStr('POSTIZ_URL', 'http://localhost:3000'),
    /** Public-agent key. Maps to Postiz' AGENT_API_KEY. */
    agentApiKey: envStr('POSTIZ_AGENT_API_KEY', ''),
    /** Session/JWT bearer for the authenticated /api/posts route. */
    apiKey: envStr('POSTIZ_API_KEY', ''),
    timeoutMs: envNum('POSTIZ_TIMEOUT_MS', 30_000),
  },

  n8n: {
    url: envStr('N8N_URL', 'http://localhost:5678'),
    apiKey: envStr('N8N_API_KEY', ''),
    /** Production webhook that ClipForge calls once a clip is ready. */
    webhookUrl: envStr('N8N_WEBHOOK_URL', ''),
    timeoutMs: envNum('N8N_TIMEOUT_MS', 20_000),
  },

  /** Optional scoring model for hook/payoff ranking (OpenAI-compatible). */
  llm: {
    baseUrl: envStr('CLIPFORGE_LLM_BASE_URL', 'https://api.openai.com/v1'),
    apiKey: envStr('CLIPFORGE_LLM_API_KEY', ''),
    model: envStr('CLIPFORGE_LLM_MODEL', 'gpt-4o-mini'),
  },
} as const;

export type Config = typeof config;
