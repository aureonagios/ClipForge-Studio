//! Ingest — a faithful port of `apps/api/src/pipeline/ingest.ts`.

use std::path::{Path, PathBuf};

use crate::api::config::config;
use crate::api::ffmpeg::{run, run_or_throw, RunOptions};

#[derive(Debug, Clone)]
pub struct IngestResult {
    pub file: String,
    pub title: String,
    pub platform: Option<String>,
    pub bytes: u64,
}

const PLATFORM_PATTERNS: &[(&str, &str)] = &[
    ("youtube.com", "youtube"),
    ("youtu.be", "youtube"),
    ("vimeo.com", "vimeo"),
    ("twitch.tv", "twitch"),
    ("kick.com", "kick"),
    ("tiktok.com", "tiktok"),
    ("instagram.com", "instagram"),
    ("instagrame.com", "instagram"),
    ("facebook.com", "facebook"),
    ("fb.watch", "facebook"),
    ("twitter.com", "x"),
    ("x.com", "x"),
    ("reddit.com", "reddit"),
];

pub fn detect_platform(url: &str) -> Option<String> {
    let lower = url.to_lowercase();
    for (needle, name) in PLATFORM_PATTERNS {
        if lower.contains(needle) {
            return Some((*name).to_string());
        }
    }
    None
}

fn safe_stem(url: &str) -> String {
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .trim_end_matches('/');
    let base = path.rsplit('/').next().unwrap_or("source");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed: String = cleaned.chars().take(60).collect();
    if trimmed.is_empty() {
        "source".to_string()
    } else {
        trimmed
    }
}

/// Fetch a remote video.
pub async fn ingest_url(url: &str, dest_dir: &Path) -> Result<IngestResult, String> {
    std::fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
    let cfg = config();
    let platform = detect_platform(url);

    let yt_dlp_available = matches!(
        run("which", &[&cfg.media.yt_dlp], &RunOptions::default()).await,
        Ok(r) if r.code == 0
    );

    if let Some(platform) = platform.as_ref() {
        if yt_dlp_available {
            let out_tpl = dest_dir.join("%(id)s.%(ext)s");
            let out_tpl = out_tpl.to_string_lossy().to_string();
            run_or_throw(
                &cfg.media.yt_dlp,
                &[
                    "--no-playlist",
                    "--no-progress",
                    "--restrict-filenames",
                    "-f",
                    "bv*[height<=1080]+ba/b[height<=1080]/b",
                    "--merge-output-format",
                    "mp4",
                    "-o",
                    &out_tpl,
                    url,
                ],
                &RunOptions {
                    timeout_ms: 3 * 60 * 60 * 1000,
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| e.message)?;

            let produced = media_files(dest_dir);
            if produced.is_empty() {
                return Err("yt-dlp produced no media file".to_string());
            }
            let file = produced[0].clone();
            return Ok(IngestResult {
                title: file_stem(&file),
                platform: Some(platform.clone()),
                bytes: file_size(&file),
                file,
            });
        }
    }

    // Direct download.
    let ext = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .rsplit('.')
        .next()
        .filter(|e| {
            let lower = e.to_lowercase();
            ["mp4", "mkv", "webm", "mov", "m4v"].contains(&lower.as_str())
        })
        .map(|e| e.to_lowercase())
        .unwrap_or_else(|| "mp4".to_string());
    let file = dest_dir.join(format!("{}.{ext}", safe_stem(url)));
    let file_arg = file.to_string_lossy().to_string();

    let res = run(
        "curl",
        &[
            "-sSL",
            "--fail",
            "--max-time",
            "7200",
            "-o",
            &file_arg,
            url,
        ],
        &RunOptions {
            timeout_ms: 2 * 60 * 60 * 1000 + 60_000,
            ..Default::default()
        },
    )
    .await;

    let code = match res {
        Ok(r) => r.code,
        Err(e) => return Err(e.message),
    };
    if code != 0 {
        return Err(match platform.as_ref() {
            Some(p) => format!(
                "could not fetch {p} URL — install yt-dlp (pip install yt-dlp) so the platform extractor can run"
            ),
            None => "download failed".to_string(),
        });
    }

    Ok(IngestResult {
        title: file_stem(&file_arg),
        platform,
        bytes: file_size(&file_arg),
        file: file_arg,
    })
}

/// Copy an uploaded file into the media store.
pub fn ingest_upload(
    src_path: &str,
    dest_dir: &Path,
    original_name: Option<&str>,
) -> Result<IngestResult, String> {
    std::fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
    let source = PathBuf::from(original_name.unwrap_or(src_path));
    let ext = source
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_else(|| ".mp4".to_string());
    let stem_raw = source
        .file_stem()
        .map(|e| e.to_string_lossy().to_string())
        .unwrap_or_else(|| "upload".to_string());
    let stem: String = stem_raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let file = dest_dir.join(format!("{stem}{ext}"));
    std::fs::copy(src_path, &file).map_err(|e| e.to_string())?;
    Ok(IngestResult {
        title: stem,
        platform: None,
        bytes: file_size(&file.to_string_lossy()),
        file: file.to_string_lossy().to_string(),
    })
}

fn media_files(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<String> = entries
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().to_lowercase();
            [".mp4", ".mkv", ".webm", ".mov"]
                .iter()
                .any(|ext| name.ends_with(ext))
        })
        .map(|e| e.path().to_string_lossy().to_string())
        .collect();
    out.sort();
    out
}

fn file_stem(path: &str) -> String {
    Path::new(path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "source".to_string())
}

fn file_size(path: &str) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}
