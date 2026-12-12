//! The ClipForge API configuration — a faithful port of `apps/api/src/config.ts`.
//!
//! Every variable name, default and fallback matches the TypeScript config,
//! so the dashboard, the desktop shell and the docker-compose file keep
//! working against either runtime.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;

/// The repository root — `apps/rust` → `apps` → the root.
fn repo_root() -> PathBuf {
    let raw = match std::env::var("CLIPFORGE_REPO_ROOT") {
        Ok(root) => PathBuf::from(root),
        Err(_) => PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.."),
    };
    // Resolve `..` so the paths the API reports match the Node ones exactly.
    std::fs::canonicalize(&raw).unwrap_or(raw)
}

fn env_str(name: &str, fallback: &str) -> String {
    match std::env::var(name) {
        Ok(v) if !v.is_empty() => v,
        _ => fallback.to_string(),
    }
}

fn env_num(name: &str, fallback: f64) -> f64 {
    match std::env::var(name) {
        Ok(v) => match v.parse::<f64>() {
            Ok(n) if n.is_finite() => n,
            _ => fallback,
        },
        Err(_) => fallback,
    }
}

fn env_list(name: &str) -> Vec<String> {
    env_str(name, "")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

#[derive(Debug, Clone)]
pub struct Paths {
    pub repo_root: PathBuf,
    pub data: PathBuf,
    pub media: PathBuf,
    pub jobs: PathBuf,
    pub uploads: PathBuf,
    pub db: PathBuf,
}

#[derive(Debug, Clone)]
pub struct HttpConfig {
    pub cors_origins: Vec<String>,
    pub body_limit: String,
}

#[derive(Debug, Clone)]
pub struct MediaConfig {
    pub ffmpeg: String,
    pub ffprobe: String,
    pub yt_dlp: String,
    pub loudness_lufs: f64,
    pub loudness_tp: f64,
    pub default_width: u32,
    pub default_height: u32,
}

#[derive(Debug, Clone)]
pub struct DigiClipConfig {
    pub bin: String,
    pub timeout_ms: u64,
    pub provider: String,
    pub api_key: String,
    pub model: String,
}

#[derive(Debug, Clone)]
pub struct PostizConfig {
    pub url: String,
    pub agent_api_key: String,
    pub api_key: String,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone)]
pub struct N8nConfig {
    pub url: String,
    pub api_key: String,
    pub webhook_url: String,
    pub timeout_ms: u64,
}

/// The publishing scheduler — ClipForge's own backend for scheduled posts.
///
/// These are Rust-only additions; the Node API has no scheduler and does not
/// need one, so the HTTP contract is unchanged.
#[derive(Debug, Clone)]
pub struct SchedulerConfig {
    pub enabled: bool,
    pub interval_ms: u64,
    pub max_attempts: u32,
    pub backoff_base_ms: u64,
    pub backoff_cap_ms: u64,
    pub batch: usize,
}

/// The security settings.
///
/// The API key is optional so the TypeScript API and the Rust API stay
/// interchangeable; the moment it is set, every ~/api~ route needs it.
#[derive(Debug, Clone)]
pub struct SecurityConfig {
    pub api_key: String,
    pub rate_limit_per_minute: u32,
    pub allow_private_sources: bool,
    /// Sent to the workflow engine's webhook, so a public webhook is still
    /// only reachable by ClipForge itself.
    pub webhook_secret: String,
}

/// The account settings.
///
/// `auto` is the default: the studio starts open and switches to `users`
/// the moment the first account is created.
#[derive(Debug, Clone)]
pub struct AuthConfig {
    /// `auto` | `users` | `open`
    pub mode: String,
    /// Whether new accounts can still be created.
    pub allow_signup: bool,
    pub google_client_id: String,
    pub google_client_secret: String,
    pub google_redirect_uri: String,
}

/// The social accounts — the channels ClipForge publishes to.
#[derive(Debug, Clone)]
pub struct SocialConfig {
    /// The path on the Postiz site where a person adds a channel.
    pub connect_path: String,
    /// How often the connected accounts are pulled back in.
    pub sync_interval_ms: u64,
    pub sync_enabled: bool,
}

/// The Conway Automaton -- the third-party agent runtime ClipForge can
/// call. The path is empty until somebody points it at the bridge.
#[derive(Debug, Clone)]
pub struct AutomatonConfig {
    /// The path to `apps/automaton-bridge/src/run.mjs`. Empty means off.
    pub bridge: String,
    /// How long one call may take.
    pub timeout_ms: u64,
}

#[derive(Debug, Clone)]
pub struct LlmConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub env: String,
    pub host: String,
    pub port: u16,
    pub paths: Paths,
    pub http: HttpConfig,
    pub concurrency: usize,
    pub media: MediaConfig,
    pub digiclip: DigiClipConfig,
    pub postiz: PostizConfig,
    pub n8n: N8nConfig,
    pub llm: LlmConfig,
    pub automaton: AutomatonConfig,
    pub scheduler: SchedulerConfig,
    pub security: SecurityConfig,
    pub auth: AuthConfig,
    pub social: SocialConfig,
}

impl Config {
    fn load() -> Config {
        let root = repo_root();
        let data = PathBuf::from(env_str(
            "CLIPFORGE_DATA_DIR",
            root.join("data").to_string_lossy().as_ref(),
        ));
        let cors_origins = {
            let list = env_list("CLIPFORGE_CORS_ORIGINS");
            if list.is_empty() {
                vec![
                    "http://localhost:5173".into(),
                    "http://127.0.0.1:5173".into(),
                    "http://localhost:4173".into(),
                ]
            } else {
                list
            }
        };

        Config {
            env: env_str("NODE_ENV", "development"),
            host: env_str("CLIPFORGE_HOST", "0.0.0.0"),
            port: env_num("CLIPFORGE_PORT", 4318.0) as u16,
            paths: Paths {
                repo_root: root.clone(),
                media: data.join("media"),
                jobs: data.join("jobs"),
                uploads: data.join("uploads"),
                db: data.join("clipforge.db"),
                data,
            },
            http: HttpConfig {
                cors_origins,
                body_limit: env_str("CLIPFORGE_BODY_LIMIT", "512mb"),
            },
            concurrency: env_num("CLIPFORGE_CONCURRENCY", 2.0).max(1.0) as usize,
            media: MediaConfig {
                ffmpeg: env_str("CLIPFORGE_FFMPEG", "ffmpeg"),
                ffprobe: env_str("CLIPFORGE_FFPROBE", "ffprobe"),
                yt_dlp: env_str("CLIPFORGE_YTDLP", "yt-dlp"),
                loudness_lufs: env_num("CLIPFORGE_LOUDNESS_LUFS", -14.0),
                loudness_tp: env_num("CLIPFORGE_LOUDNESS_TP", -1.5),
                default_width: env_num("CLIPFORGE_WIDTH", 1080.0) as u32,
                default_height: env_num("CLIPFORGE_HEIGHT", 1920.0) as u32,
            },
            digiclip: DigiClipConfig {
                bin: env_str(
                    "CLIPFORGE_DIGICLIP_BIN",
                    root.join("vendor/digiclip-cli/bin/digiclip").to_string_lossy().as_ref(),
                ),
                timeout_ms: env_num("CLIPFORGE_DIGICLIP_TIMEOUT_MS", 30.0 * 60.0 * 1000.0) as u64,
                provider: env_str("CLIPFORGE_DIGICLIP_PROVIDER", "openrouter"),
                api_key: env_str("CLIPFORGE_DIGICLIP_API_KEY", ""),
                model: env_str("CLIPFORGE_DIGICLIP_MODEL", ""),
            },
            postiz: PostizConfig {
                url: env_str("POSTIZ_URL", "http://localhost:3000"),
                agent_api_key: env_str("POSTIZ_AGENT_API_KEY", ""),
                api_key: env_str("POSTIZ_API_KEY", ""),
                timeout_ms: env_num("POSTIZ_TIMEOUT_MS", 30_000.0) as u64,
            },
            n8n: N8nConfig {
                url: env_str("N8N_URL", "http://localhost:5678"),
                api_key: env_str("N8N_API_KEY", ""),
                webhook_url: env_str("N8N_WEBHOOK_URL", ""),
                timeout_ms: env_num("N8N_TIMEOUT_MS", 20_000.0) as u64,
            },
            auth: AuthConfig {
                mode: env_str("CLIPFORGE_AUTH_MODE", "auto"),
                allow_signup: env_str("CLIPFORGE_ALLOW_SIGNUP", "true") != "false",
                google_client_id: env_str("CLIPFORGE_GOOGLE_CLIENT_ID", ""),
                google_client_secret: env_str("CLIPFORGE_GOOGLE_CLIENT_SECRET", ""),
                google_redirect_uri: env_str("CLIPFORGE_GOOGLE_REDIRECT_URI", ""),
            },
            social: SocialConfig {
                connect_path: env_str("CLIPFORGE_POSTIZ_CONNECT_PATH", "/channels"),
                sync_interval_ms: env_num("CLIPFORGE_SOCIAL_SYNC_INTERVAL_MS", 300_000.0).max(30_000.0) as u64,
                sync_enabled: env_str("CLIPFORGE_SOCIAL_SYNC_ENABLED", "true") != "false",
            },
            automaton: AutomatonConfig {
                bridge: env_str("CLIPFORGE_AUTOMATON_BRIDGE", ""),
                timeout_ms: env_num("CLIPFORGE_AUTOMATON_TIMEOUT_MS", 120_000.0) as u64,
            },
            llm: LlmConfig {
                base_url: env_str("CLIPFORGE_LLM_BASE_URL", "https://api.openai.com/v1"),
                api_key: env_str("CLIPFORGE_LLM_API_KEY", ""),
                model: env_str("CLIPFORGE_LLM_MODEL", "gpt-4o-mini"),
            },
            security: SecurityConfig {
                api_key: env_str("CLIPFORGE_API_KEY", ""),
                rate_limit_per_minute: env_num("CLIPFORGE_RATE_LIMIT_PER_MINUTE", 600.0).max(0.0) as u32,
                allow_private_sources: env_str("CLIPFORGE_ALLOW_PRIVATE_SOURCES", "false") == "true",
                webhook_secret: env_str("CLIPFORGE_WEBHOOK_SECRET", ""),
            },
            scheduler: SchedulerConfig {
                enabled: env_str("CLIPFORGE_SCHEDULER_ENABLED", "true") != "false",
                interval_ms: env_num("CLIPFORGE_SCHEDULER_INTERVAL_MS", 30_000.0).max(200.0) as u64,
                max_attempts: env_num("CLIPFORGE_SCHEDULER_MAX_ATTEMPTS", 5.0).max(1.0) as u32,
                backoff_base_ms: env_num("CLIPFORGE_SCHEDULER_BACKOFF_BASE_MS", 60_000.0).max(1000.0) as u64,
                backoff_cap_ms: env_num("CLIPFORGE_SCHEDULER_BACKOFF_CAP_MS", 3_600_000.0).max(1000.0) as u64,
                batch: env_num("CLIPFORGE_SCHEDULER_BATCH", 20.0).max(1.0) as usize,
            },
        }
    }
}

/// The process-wide configuration.
pub fn config() -> &'static Config {
    static CONFIG: OnceLock<Config> = OnceLock::new();
    CONFIG.get_or_init(Config::load)
}

/// The public base URL of this ClipForge instance.
pub fn clipforge_url() -> String {
    let base = std::env::var("CLIPFORGE_PUBLIC_URL")
        .unwrap_or_else(|_| format!("http://localhost:{}", config().port));
    base.trim_end_matches('/').to_string()
}

/// The process environment as a map — the `$env` root of the workflow engine.
pub fn env_map() -> HashMap<String, String> {
    std::env::vars().collect()
}
