//! The clip engines — a port of `apps/api/src/engines/*`.
//!
//! DigiClip is preferred when its binary is present and runnable; otherwise
//! the built-in ffmpeg engine takes over.

use serde_json::{json, Value};
use std::path::Path;

use super::config::config;
use super::ffmpeg::{run, RunOptions};

#[derive(Debug, Clone)]
pub struct EngineCapabilities {
    pub name: String,
    pub available: bool,
    pub reason: Option<String>,
    pub transcripts: bool,
    pub smart_framing: bool,
    pub version: Option<String>,
}

impl EngineCapabilities {
    /// The JSON shape the dashboard expects — `undefined` fields are omitted.
    pub fn to_json(&self, id: &str) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("id".into(), json!(id));
        map.insert("name".into(), json!(self.name));
        map.insert("available".into(), json!(self.available));
        if let Some(reason) = self.reason.as_ref() {
            map.insert("reason".into(), json!(reason));
        }
        map.insert("transcripts".into(), json!(self.transcripts));
        map.insert("smartFraming".into(), json!(self.smart_framing));
        if let Some(version) = self.version.as_ref() {
            map.insert("version".into(), json!(version));
        }
        Value::Object(map)
    }
}

/// The built-in engine. Always available, no model files, no API keys.
pub async fn ffmpeg_capabilities() -> EngineCapabilities {
    EngineCapabilities {
        name: "Built-in ffmpeg engine".into(),
        available: true,
        reason: None,
        transcripts: false,
        smart_framing: false,
        version: Some("always-on".into()),
    }
}

/// The adapter for the vendored DigiClip CLI.
pub async fn digiclip_capabilities() -> EngineCapabilities {
    let bin = config().digiclip.bin.clone();
    if bin.is_empty() || !Path::new(&bin).exists() {
        return EngineCapabilities {
            name: "DigiClip CLI".into(),
            available: false,
            reason: Some(format!(
                "binary not found at {} — run scripts/build-digiclip.sh",
                if bin.is_empty() { "(unset)" } else { &bin }
            )),
            transcripts: true,
            smart_framing: true,
            version: None,
        };
    }
    let res = run(&bin, &["--version"], &RunOptions { timeout_ms: 30_000, ..Default::default() }).await;
    match res {
        Ok(r) if r.code == 0 => EngineCapabilities {
            name: "DigiClip CLI".into(),
            available: true,
            reason: None,
            transcripts: true,
            smart_framing: true,
            version: r.stdout.trim().lines().next().map(|s| s.to_string()),
        },
        Ok(r) => {
            let tail = r.stderr.lines().rev().take(2).collect::<Vec<_>>().join(" ");
            EngineCapabilities {
                name: "DigiClip CLI".into(),
                available: false,
                reason: Some(format!(
                    "binary present but not runnable on this host (check glibc / platform) — {tail}"
                )),
                transcripts: true,
                smart_framing: true,
                version: None,
            }
        }
        Err(e) => EngineCapabilities {
            name: "DigiClip CLI".into(),
            available: false,
            reason: Some(format!("binary present but not runnable on this host — {}", e.message)),
            transcripts: true,
            smart_framing: true,
            version: None,
        },
    }
}

/// Every engine the dashboard can pick from.
pub async fn list_engines() -> Vec<Value> {
    let (a, b) = tokio::join!(ffmpeg_capabilities(), digiclip_capabilities());
    vec![a.to_json("ffmpeg"), b.to_json("digiclip")]
}

/// Choose the engine for a job.
pub async fn select_engine(preferred: Option<&str>) -> (String, String) {
    let preferred = preferred.unwrap_or("auto");
    if preferred == "ffmpeg" {
        return ("ffmpeg".into(), "engine explicitly pinned to ffmpeg".into());
    }
    if preferred == "digiclip" {
        let caps = digiclip_capabilities().await;
        if caps.available {
            return ("digiclip".into(), format!("DigiClip {}", caps.version.unwrap_or_default()).trim().into());
        }
        return (
            "ffmpeg".into(),
            format!("DigiClip unavailable — {}", caps.reason.unwrap_or_default()),
        );
    }
    let caps = digiclip_capabilities().await;
    if caps.available {
        return ("digiclip".into(), format!("DigiClip {}", caps.version.unwrap_or_default()).trim().into());
    }
    (
        "ffmpeg".into(),
        format!(
            "built-in engine — {}",
            caps.reason.unwrap_or_else(|| "DigiClip not available".into())
        ),
    )
}

/// The argument vector the DigiClip CLI expects.
pub fn digiclip_args(input: &str, out_dir: &str, count: Option<u32>, min_sec: Option<f64>, max_sec: Option<f64>, headline: Option<&str>) -> Vec<String> {
    let cfg = config();
    let mut args = vec![
        input.to_string(),
        "--mode".into(),
        "clips".into(),
        "--out-dir".into(),
        out_dir.to_string(),
    ];
    if let Some(count) = count {
        args.push("--count".into());
        args.push(count.to_string());
    }
    if let Some(min) = min_sec {
        args.push("--min-len".into());
        args.push(js_number(min));
    }
    if let Some(max) = max_sec {
        args.push("--max-len".into());
        args.push(js_number(max));
    }
    args.push("--aspect".into());
    args.push("9:16".into());
    args.push("--kind".into());
    args.push("smart".into());
    args.push("--framing".into());
    args.push("smart".into());
    args.push("--layout".into());
    args.push("single".into());
    args.push("--caption-anim".into());
    args.push("words".into());
    args.push("--gpu".into());
    args.push("false".into());
    if let Some(headline) = headline {
        args.push("--headline".into());
        args.push(headline.to_string());
    }
    if !cfg.digiclip.provider.is_empty() {
        args.push("--ai-provider".into());
        args.push(cfg.digiclip.provider.clone());
    }
    if !cfg.digiclip.api_key.is_empty() {
        args.push("--ai-key".into());
        args.push(cfg.digiclip.api_key.clone());
    }
    if !cfg.digiclip.model.is_empty() {
        args.push("--ai-model".into());
        args.push(cfg.digiclip.model.clone());
    }
    args
}

/// Format a number the way JavaScript's `String(number)` does.
pub fn js_number(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e21 {
        format!("{}", v as i64)
    } else {
        let s = format!("{v}");
        s
    }
}
