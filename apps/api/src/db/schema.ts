export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sources (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,              -- url | upload
  url           TEXT,
  title         TEXT NOT NULL DEFAULT '',
  platform      TEXT,
  duration_sec  REAL,
  width         INTEGER,
  height        INTEGER,
  fps           REAL,
  has_audio     INTEGER NOT NULL DEFAULT 0,
  file_path     TEXT,
  poster_path   TEXT,
  status        TEXT NOT NULL DEFAULT 'ready',
  error         TEXT,
  meta          TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id            TEXT PRIMARY KEY,
  source_id     TEXT REFERENCES sources(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | failed | cancelled
  mode          TEXT NOT NULL DEFAULT 'clips',  -- clips | long | both
  params        TEXT NOT NULL DEFAULT '{}',
  progress      REAL NOT NULL DEFAULT 0,
  stage         TEXT NOT NULL DEFAULT '',
  error         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_source ON jobs(source_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_sources_created ON sources(created_at DESC, id);

CREATE TABLE IF NOT EXISTS clips (
  id            TEXT PRIMARY KEY,
  job_id        TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  source_id     TEXT REFERENCES sources(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL DEFAULT 'short', -- short | long
  aspect        TEXT NOT NULL DEFAULT '9:16',
  start_sec     REAL NOT NULL DEFAULT 0,
  end_sec       REAL NOT NULL DEFAULT 0,
  duration_sec  REAL NOT NULL DEFAULT 0,
  score         REAL NOT NULL DEFAULT 0,
  hook          TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL DEFAULT '',
  caption       TEXT NOT NULL DEFAULT '',
  hashtags      TEXT NOT NULL DEFAULT '[]',
  file_path     TEXT,
  thumb_path    TEXT,
  srt_path      TEXT,
  engine        TEXT NOT NULL DEFAULT 'ffmpeg',
  published     INTEGER NOT NULL DEFAULT 0,
  meta          TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clips_job ON clips(job_id);
CREATE INDEX IF NOT EXISTS idx_clips_source ON clips(source_id);
CREATE INDEX IF NOT EXISTS idx_clips_created ON clips(created_at DESC, id);

CREATE TABLE IF NOT EXISTS publish_queue (
  id              TEXT PRIMARY KEY,
  clip_id         TEXT REFERENCES clips(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL,              -- tiktok | youtube | instagram | ...
  integration_id  TEXT,
  account         TEXT,
  status          TEXT NOT NULL DEFAULT 'queued', -- queued | sending | published | failed
  scheduled_at    TEXT,
  published_at    TEXT,
  remote_id       TEXT,
  remote_url      TEXT,
  error           TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pq_status ON publish_queue(status);
CREATE INDEX IF NOT EXISTS idx_pq_created ON publish_queue(created_at DESC, id);

CREATE TABLE IF NOT EXISTS integrations (
  name          TEXT PRIMARY KEY,             -- postiz | n8n | digiclip
  enabled       INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'unknown',
  config        TEXT NOT NULL DEFAULT '{}',
  last_checked  TEXT,
  last_error    TEXT
);

CREATE TABLE IF NOT EXISTS devices (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  platform      TEXT NOT NULL,                -- windows | android | web
  token         TEXT NOT NULL,
  last_seen     TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
`;
