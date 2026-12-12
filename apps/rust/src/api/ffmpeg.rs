//! Process spawning and media probing — a port of
//! `apps/api/src/pipeline/ffmpeg.ts`.

use serde_json::Value;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::config::config;

#[derive(Debug, Clone)]
pub struct RunResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub struct ProcessError {
    pub message: String,
    pub result: RunResult,
}

impl std::fmt::Display for ProcessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for ProcessError {}

pub struct RunOptions {
    pub cwd: Option<String>,
    pub timeout_ms: u64,
    /// Tail of stderr to keep (bytes). ffmpeg is chatty.
    pub stderr_tail: usize,
}

impl Default for RunOptions {
    fn default() -> Self {
        RunOptions {
            cwd: None,
            timeout_ms: 15 * 60 * 1000,
            stderr_tail: 20_000,
        }
    }
}

/// Spawn a process, collect the output, never panic.
pub async fn run(cmd: &str, args: &[&str], opts: &RunOptions) -> Result<RunResult, ProcessError> {
    let mut command = Command::new(cmd);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = &opts.cwd {
        command.current_dir(cwd);
    }

    let mut child = command.spawn().map_err(|e| ProcessError {
        message: format!("could not start {cmd}: {e}"),
        result: RunResult {
            code: -1,
            stdout: String::new(),
            stderr: String::new(),
        },
    })?;

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let stdout_task = async {
        if let Some(pipe) = stdout_pipe.as_mut() {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf).await;
            buf
        } else {
            Vec::new()
        }
    };
    let stderr_task = async {
        if let Some(pipe) = stderr_pipe.as_mut() {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf).await;
            buf
        } else {
            Vec::new()
        }
    };

    let (stdout_bytes, stderr_bytes, status) = tokio::join!(
        stdout_task,
        stderr_task,
        async {
            tokio::time::timeout(Duration::from_millis(opts.timeout_ms), child.wait()).await
        }
    );

    let status = match status {
        Ok(Ok(status)) => status,
        Ok(Err(err)) => {
            return Err(ProcessError {
                message: format!("{cmd} failed: {err}"),
                result: RunResult {
                    code: -1,
                    stdout: String::from_utf8_lossy(&stdout_bytes).to_string(),
                    stderr: String::from_utf8_lossy(&stderr_bytes).to_string(),
                },
            })
        }
        Err(_) => {
            // The timeout fired — kill the child and report it.
            let _ = child.kill().await;
            return Err(ProcessError {
                message: format!("{cmd} timed out after {}ms", opts.timeout_ms),
                result: RunResult {
                    code: -1,
                    stdout: String::from_utf8_lossy(&stdout_bytes).to_string(),
                    stderr: String::from_utf8_lossy(&stderr_bytes).to_string(),
                },
            });
        }
    };

    let stdout_buf = String::from_utf8_lossy(&stdout_bytes).to_string();
    let mut stderr_buf = String::from_utf8_lossy(&stderr_bytes).to_string();
    if stderr_buf.len() > opts.stderr_tail * 2 {
        let start = stderr_buf.len() - opts.stderr_tail;
        stderr_buf = stderr_buf[start..].to_string();
    }

    Ok(RunResult {
        code: status.code().unwrap_or(-1),
        stdout: stdout_buf,
        stderr: stderr_buf,
    })
}

/// Run a command and fail when the exit code is non-zero.
pub async fn run_or_throw(
    cmd: &str,
    args: &[&str],
    opts: &RunOptions,
) -> Result<RunResult, ProcessError> {
    let res = run(cmd, args, opts).await?;
    if res.code != 0 {
        let tail: String = res.stderr.chars().rev().take(4000).collect::<String>().chars().rev().collect();
        return Err(ProcessError {
            message: format!("{cmd} exited with {}: {tail}", res.code),
            result: res,
        });
    }
    Ok(res)
}

#[derive(Debug, Clone, Default)]
pub struct ProbeResult {
    pub duration_sec: f64,
    pub width: i64,
    pub height: i64,
    pub fps: f64,
    pub has_audio: bool,
    pub has_video: bool,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub bitrate: Option<f64>,
    pub size_bytes: Option<f64>,
}

/// ffprobe reports most numeric fields as strings. JavaScript's Number()
/// coerces them, so the same conversion happens here.
fn number_of(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn field<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for key in path {
        current = current.get(key)?;
    }
    Some(current)
}

/// Inspect a media file with ffprobe.
pub async fn probe(file: &str) -> Result<ProbeResult, ProcessError> {
    let ffprobe = config().media.ffprobe.clone();
    let res = run_or_throw(
        &ffprobe,
        &[
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            file,
        ],
        &RunOptions::default(),
    )
    .await?;

    let json: Value = serde_json::from_str(&res.stdout).unwrap_or(Value::Null);
    let streams = json
        .get("streams")
        .and_then(|s| s.as_array())
        .cloned()
        .unwrap_or_default();
    let video = streams
        .iter()
        .find(|s| s.get("codec_type").and_then(|v| v.as_str()) == Some("video"));
    let audio = streams
        .iter()
        .find(|s| s.get("codec_type").and_then(|v| v.as_str()) == Some("audio"));

    let mut fps = 0.0f64;
    if let Some(rate) = video
        .and_then(|v| v.get("r_frame_rate"))
        .and_then(|v| v.as_str())
    {
        let mut parts = rate.split('/');
        let n: f64 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0.0);
        let d: f64 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0.0);
        fps = if d != 0.0 { n / d } else { n };
    }

    let duration = number_of(field(&json, &["format", "duration"]))
        .or_else(|| video.and_then(|v| number_of(v.get("duration"))))
        .or_else(|| audio.and_then(|v| number_of(v.get("duration"))))
        .unwrap_or(0.0);

    Ok(ProbeResult {
        duration_sec: if duration.is_finite() { duration } else { 0.0 },
        width: video.and_then(|v| v.get("width")).and_then(|v| v.as_i64()).unwrap_or(0),
        height: video.and_then(|v| v.get("height")).and_then(|v| v.as_i64()).unwrap_or(0),
        fps: if fps.is_finite() {
            (fps * 1000.0).round() / 1000.0
        } else {
            0.0
        },
        has_audio: audio.is_some(),
        has_video: video.is_some(),
        video_codec: video
            .and_then(|v| v.get("codec_name"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        audio_codec: audio
            .and_then(|v| v.get("codec_name"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        bitrate: number_of(field(&json, &["format", "bit_rate"])),
        size_bytes: number_of(field(&json, &["format", "size"])),
    })
}

/// Escape a filesystem path for use inside an ffmpeg filter argument.
pub fn escape_filter_path(p: &str) -> String {
    p.replace('\\', "\\\\")
        .replace(':', "\\:")
        .replace('\'', "\\'")
        .replace('[', "\\[")
        .replace(']', "\\]")
}

/// Cheap check for an audio stream — avoids a full ffprobe round trip.
pub async fn has_audio_stream(input: &str) -> bool {
    let ffprobe = config().media.ffprobe.clone();
    match run_or_throw(
        &ffprobe,
        &[
            "-v",
            "error",
            "-select_streams",
            "a",
            "-show_entries",
            "stream=index",
            "-of",
            "csv=p=0",
            input,
        ],
        &RunOptions {
            timeout_ms: 60_000,
            ..Default::default()
        },
    )
    .await
    {
        Ok(res) => !res.stdout.trim().is_empty(),
        Err(_) => false,
    }
}
